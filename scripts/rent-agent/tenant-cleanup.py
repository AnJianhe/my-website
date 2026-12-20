#!/usr/bin/env python3
"""租客 HOME 的“保护清单之外清理”原型（默认 dry-run，--apply 才删除）。

定位与边界：
- 只处理当前租客账户 HOME 内可枚举的用户级数据；绝不触碰 /Applications、/Library、
  /System、/usr/local、其他用户 HOME、/Users/Shared。不是全盘擦除，不保证不可恢复。
- 先做技能/插件基线对账（extension-baseline.py reconcile）：通过后，把基线目录作为
  受保护树；对账失败则不开始清理。基线内被改内容由对账恢复/删除新增。
- 清理策略是白名单保护 + 受保护容器内 fail-closed：HOME 根默认删除未受保护项；
  受保护工具/macOS Library 容器内，只有策略明确列出的“租客数据/凭据/会话”才删除；
  未分类项进入 manualReview（不删除，且 passed=false）。
- 默认 dry-run 输出完整动作与未分类清单；只有 --apply 才删除。POSIX 用 fd +
  O_NOFOLLOW 递归删除，不跟随符号链接；删除后逐项验证，并核对受保护项仍存在。
- 生产模式仅限 macOS、非 root、账户名/HOME 与账户记录一致、策略文件 root 拥有且
  组/其他不可写；--test-fixture 仅用于隔离临时目录测试。
- 本原型未在真实 Mac 验收；默认不接入 rent-agent 交付闸门（见 CLEANUP-AND-BASELINE.md）。
"""
from __future__ import annotations

import argparse
import errno
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import time

VERSION = "tenant-cleanup-0.1-prototype"
O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
O_CLOEXEC = getattr(os, "O_CLOEXEC", 0)
POSIX_FD = os.name == "posix" and bool(O_NOFOLLOW) and bool(O_DIRECTORY)
IO_REPARSE_TAG_MOUNT_POINT = getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", 0xA0000003)
IO_REPARSE_TAG_SYMLINK = getattr(stat, "IO_REPARSE_TAG_SYMLINK", 0xA000000C)
OUT_OF_SCOPE = [
    "/Applications 与系统级 .app（由安装器/管理员维护）",
    "/Library、/System、/usr/local 等系统级数据与 CLI",
    "其他本地账户的 HOME（/Users/<other>）",
    "/Users/Shared（不属于租客 HOME；现有 reset 规则单独处理）",
    "recovery 分区、SMC/NVRAM 与整盘擦除；不保证已删除数据不可恢复",
]
SELF_HEALING_PREFIXES = ("Library/Keychains/", "Library/Containers/com.apple.Safari")


def here():
    return Path(__file__).resolve().parent


def load_baseline_module():
    path = here() / "extension-baseline.py"
    spec = importlib.util.spec_from_file_location("rent_extension_baseline", str(path))
    if spec is None or spec.loader is None:
        raise RuntimeError("cannot load extension-baseline.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


EB = load_baseline_module()


def die(text):
    print(json.dumps({"ok": False, "error": text}, ensure_ascii=False), file=sys.stderr)
    raise SystemExit(2)


def path_kind(path):
    try:
        st = os.lstat(str(path))
    except FileNotFoundError:
        return None
    reparse = getattr(st, "st_reparse_tag", 0)
    if stat.S_ISLNK(st.st_mode) or (reparse and reparse in (IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK)):
        return "link"
    if stat.S_ISDIR(st.st_mode):
        return "dir"
    if stat.S_ISREG(st.st_mode):
        return "file"
    return "other"


def within(path, base):
    return path == base or path.startswith(base + "/")


def is_self_healing(rel):
    return rel.startswith("Library/Keychains/") or within(rel, "Library/Containers/com.apple.Safari")


def parse_rules(items, what, allow_empty=True):
    if not isinstance(items, list):
        raise EB.ValidationError(what + " must be a list")
    rules = []
    seen = set()
    for item in items:
        if not isinstance(item, dict):
            raise EB.ValidationError(what + " contains a non-object")
        rel = item.get("path")
        kind = item.get("kind")
        reason = item.get("reason")
        if not EB.safe_rel_ok(rel):
            raise EB.ValidationError(what + " contains unsafe path: " + repr(rel))
        if kind not in ("tree", "file"):
            raise EB.ValidationError(what + " kind must be tree or file")
        if not isinstance(reason, str) or not reason.strip():
            raise EB.ValidationError(what + " needs a non-empty reason")
        if rel in seen:
            raise EB.ValidationError(what + " has duplicate path: " + rel)
        seen.add(rel)
        rules.append({"path": rel, "kind": kind, "reason": reason.strip()})
    return rules


def load_policy(path, allow_user_owned):
    file_path = Path(path)
    parent = file_path.parent
    try:
        EB.check_trusted_file(file_path, allow_user_owned, "policy")
        EB.check_trusted_dir(parent, allow_user_owned, "policy parent")
    except EB.ValidationError as exc:
        raise EB.ValidationError(str(exc).replace("manifest", "policy"))
    try:
        data = json.loads(file_path.read_text(encoding="utf-8"))
    except Exception:
        raise EB.ValidationError("policy is not valid JSON")
    if not isinstance(data, dict) or data.get("schemaVersion") != 1 or data.get("kind") != "rent-agent-tenant-cleanup-policy":
        raise EB.ValidationError("unsupported cleanup policy schema")
    protected = parse_rules(data.get("protected"), "policy.protected")
    raw_containers = data.get("containers")
    if not isinstance(raw_containers, list):
        raise EB.ValidationError("policy.containers must be a list")
    containers = {}
    deletes = [{"path": r["path"], "kind": r["kind"], "reason": r["reason"], "source": "policy.protected"} for r in protected]
    for raw in raw_containers:
        if not isinstance(raw, dict):
            raise EB.ValidationError("container must be an object")
        rel = raw.get("path")
        default = raw.get("default")
        reason = raw.get("reason")
        if not EB.safe_rel_ok(rel):
            raise EB.ValidationError("unsafe container path: " + repr(rel))
        if rel in containers:
            raise EB.ValidationError("duplicate container: " + rel)
        if default not in ("manual", "delete", "protect"):
            raise EB.ValidationError("container default must be manual/delete/protect: " + rel)
        if not isinstance(reason, str) or not reason.strip():
            raise EB.ValidationError("container needs reason: " + rel)
        protect_rules = parse_rules(raw.get("protect", []), "container.protect")
        delete_rules = parse_rules(raw.get("delete", []), "container.delete")
        full_protect = []
        for rule in protect_rules:
            full = rel + "/" + rule["path"]
            full_protect.append({"path": full, "kind": rule["kind"], "reason": rule["reason"]})
        full_delete = []
        for rule in delete_rules:
            full = rel + "/" + rule["path"]
            full_delete.append({"path": full, "kind": rule["kind"], "reason": rule["reason"]})
        containers[rel] = {
            "path": rel, "default": default, "reason": reason.strip(),
            "protect": full_protect, "delete": full_delete,
        }
    all_protected = list(protected)
    all_deletes = []
    for rel, container in containers.items():
        all_protected.extend(container["protect"])
        all_deletes.extend(container["delete"])
    return {"protected": all_protected, "containers": containers, "deletes": all_deletes}


def validate_effective_rules(policy, baseline_roots, script_rel):
    protect_rules = list(policy["protected"])
    baseline_set = set(baseline_roots)
    for rel in baseline_roots:
        protect_rules.append({"path": rel, "kind": "tree", "reason": "安装时技能/插件基线目录（对账通过后保留未改动项）"})
    if script_rel:
        protect_rules.append({"path": script_rel, "kind": "tree", "reason": "正在运行的清理脚本自身目录，避免删掉自己"})
    delete_rules = list(policy["deletes"])
    containers = policy["containers"]

    # 去重：完全相同的保护规则合并。
    protect_map = {}
    for rule in protect_rules:
        if rule["path"] in protect_map and protect_map[rule["path"]]["kind"] != rule["kind"]:
            raise EB.ValidationError("conflicting protect rules for " + rule["path"])
        protect_map[rule["path"]] = rule
    delete_map = {}
    for rule in delete_rules:
        if rule["path"] in delete_map:
            raise EB.ValidationError("duplicate delete rule for " + rule["path"])
        delete_map[rule["path"]] = rule
    protect_rules = list(protect_map.values())
    delete_rules = list(delete_map.values())

    for d, dr in delete_map.items():
        for p, pr in protect_map.items():
            if d == p:
                raise EB.ValidationError("protect/delete conflict for " + d)
            if pr["kind"] == "tree" and d.startswith(p + "/"):
                raise EB.ValidationError("delete rule is inside protected tree %s: %s" % (p, d))
            if dr["kind"] == "tree" and p.startswith(d + "/"):
                raise EB.ValidationError("protected path is inside delete tree %s: %s" % (d, p))
    for c in containers:
        for d, dr in delete_map.items():
            if dr["kind"] == "tree" and (c == d or c.startswith(d + "/")):
                raise EB.ValidationError("container is inside delete tree %s: %s" % (d, c))
        for p, pr in protect_map.items():
            if pr["kind"] == "tree" and (c == p or c.startswith(p + "/")):
                raise EB.ValidationError("container is inside protected tree %s: %s" % (p, c))
    return protect_rules, delete_rules, containers


def has_rule_below(child, protect_map, delete_map, containers):
    prefix = child + "/"
    for p in protect_map:
        if p.startswith(prefix):
            return True
    for p, rule in delete_map.items():
        if p.startswith(prefix):
            return True
    for p in containers:
        if p.startswith(prefix):
            return True
    return False


def plan_cleanup(home, policy, baseline_roots, script_rel):
    protect_rules, delete_rules, containers = validate_effective_rules(policy, baseline_roots, script_rel)
    protect_map = {r["path"]: r for r in protect_rules}
    delete_map = {r["path"]: r for r in delete_rules}
    result = {
        "actions": [], "deletes": [], "protected": [], "manualReview": [], "failures": [],
    }
    handled_delete = set()
    handled_manual = set()
    handled_protect = set()

    def add_delete(rel, kind, reason):
        if rel in handled_delete:
            return
        handled_delete.add(rel)
        result["deletes"].append(rel)
        result["actions"].append({"action": "delete", "path": rel, "kind": "tree" if kind == "dir" else kind, "reason": reason})

    def add_manual(rel, kind, reason):
        if rel in handled_manual:
            return
        handled_manual.add(rel)
        result["manualReview"].append({"path": rel, "kind": kind or "missing", "reason": reason})
        result["actions"].append({"action": "manual-review", "path": rel, "kind": kind or "missing", "reason": reason})

    def add_protect(rel, rule, actual_kind):
        if rel in handled_protect:
            return
        handled_protect.add(rel)
        result["protected"].append({"path": rel, "kind": actual_kind or rule["kind"], "reason": rule["reason"]})
        result["actions"].append({"action": "protect", "path": rel, "kind": actual_kind or rule["kind"], "reason": rule["reason"]})

    def classify(child, kind, container):
        # 1) 保护优先
        for p, rule in protect_map.items():
            if child == p:
                return "protect", rule
            if rule["kind"] == "tree" and child.startswith(p + "/"):
                return "protect", rule
        # 2) 明确删除项
        for p, rule in delete_map.items():
            if child == p:
                if rule["kind"] == "tree":
                    return "delete", rule
                if kind == "dir":
                    return "manual", {"path": child, "kind": kind, "reason": "策略要求删除文件但实际是目录：" + rule["reason"]}
                return "delete", rule
            if rule["kind"] == "tree" and child.startswith(p + "/"):
                return "delete", rule
        # 3) 容器本身由专门规则处理
        if child in containers:
            return "container", containers[child]
        # 4) 下方还有规则：目录则下钻，非目录则 fail-closed 交人工
        if has_rule_below(child, protect_map, delete_map, containers):
            if kind == "dir":
                return "descend", None
            return "manual", {"path": child, "kind": kind, "reason": "下方存在保护或清理规则，但该路径不是真实目录；不跟随、不删除"}
        # 5) 当前容器默认动作
        default = container["default"] if container is not None else "delete"
        if default == "delete":
            reason = ("保护清单之外的用户数据（根默认删除）" if container is None
                      else "受保护容器 %s 的默认清理规则：%s" % (container["path"], container["reason"]))
            return "delete", {"path": child, "kind": "tree" if kind == "dir" else kind, "reason": reason}
        if default == "protect":
            return "protect", {"path": child, "kind": "tree" if kind == "dir" else kind, "reason": container["reason"]}
        return "manual", {
            "path": child, "kind": kind,
            "reason": "受保护容器 %s 内未分类项；策略未明确允许删除：%s" % (container["path"] if container else ".", container["reason"] if container else "tool/system container"),
        }

    def walk(dir_rel, container):
        abs_dir = home / Path(*dir_rel.split("/")) if dir_rel else home
        try:
            names = sorted(os.listdir(str(abs_dir)))
        except OSError as exc:
            result["failures"].append("list-dir:%s:%s" % (dir_rel or ".", type(exc).__name__))
            return
        for name in names:
            if not EB.safe_rel_ok(name):
                add_manual((dir_rel + "/" + name) if dir_rel else name, None, "包含不安全文件名，交人工")
                continue
            rel = (dir_rel + "/" + name) if dir_rel else name
            kind = path_kind(home / Path(*rel.split("/")))
            if kind is None:
                continue
            action, payload = classify(rel, kind, container)
            if action == "protect":
                add_protect(rel, payload, kind)
            elif action == "delete":
                add_delete(rel, kind, payload["reason"])
            elif action == "container":
                if kind != "dir":
                    add_manual(rel, kind, "策略容器根不是真实目录（可能是链接/文件）；不跟随、不删除")
                else:
                    walk(rel, payload)
            elif action == "descend":
                walk(rel, container)
            else:
                add_manual(rel, payload["kind"], payload["reason"])

    walk("", None)
    result["deletes"] = sorted(set(result["deletes"]), key=lambda p: (p.count("/"), p))
    return result


def baseline_call(home, manifest, backup, script, apply, allow_user_owned):
    cmd = [
        sys.executable, str(script), "reconcile",
        "--home", str(home), "--manifest", str(manifest), "--backup", str(backup),
    ]
    if apply:
        cmd.append("--apply")
    if allow_user_owned:
        cmd.append("--allow-user-owned-manifest")
    env = dict(os.environ)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    proc = subprocess.run(cmd, text=True, capture_output=True, encoding="utf-8", errors="replace", env=env)
    lines = [line for line in (proc.stdout or "").splitlines() if line.strip()]
    parsed = None
    if lines:
        try:
            parsed = json.loads(lines[-1])
        except Exception:
            parsed = None
    ok = proc.returncode == 0 and isinstance(parsed, dict) and parsed.get("ok") is True
    return ok, parsed, proc.returncode, (proc.stderr or "").strip()


def baseline_summary(parsed, ok, rc):
    if not isinstance(parsed, dict):
        return {"ok": False, "returncode": rc, "error": "baseline reconcile returned no valid JSON"}
    keys = ("ok", "dryRun", "roots", "keep", "remove", "rmdir", "restore", "restore_content", "restore_dirs", "create_root", "blocked", "failures", "action", "error")
    out = {k: parsed[k] for k in keys if k in parsed}
    out["returncode"] = rc
    return out


# ---------------- POSIX fd 删除后端 ----------------

def p_rm_children(dir_fd, rel, failures):
    ok = True
    try:
        names = sorted(os.listdir(dir_fd))
    except OSError as exc:
        failures.append("list-dir:%s:%s" % (rel, type(exc).__name__))
        return False
    for name in names:
        child_rel = rel + "/" + name
        try:
            st = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
        except FileNotFoundError:
            continue
        try:
            if stat.S_ISDIR(st.st_mode):
                try:
                    child_fd = os.open(name, os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, dir_fd=dir_fd)
                except OSError as exc:
                    failures.append("open-dir:%s:%s" % (child_rel, type(exc).__name__))
                    ok = False
                    continue
                try:
                    sub_ok = p_rm_children(child_fd, child_rel, failures)
                finally:
                    os.close(child_fd)
                if sub_ok:
                    try:
                        os.rmdir(name, dir_fd=dir_fd)
                    except OSError as exc:
                        failures.append("rmdir:%s:%s" % (child_rel, type(exc).__name__))
                        ok = False
                else:
                    ok = False
            else:
                # 文件、符号链接、FIFO/socket 都只 unlink 名字本身，不跟随链接。
                os.unlink(name, dir_fd=dir_fd)
        except OSError as exc:
            failures.append("remove:%s:%s" % (child_rel, type(exc).__name__))
            ok = False
    return ok


def p_delete_path(home_fd, rel, failures):
    parts = rel.split("/")
    cur = os.dup(home_fd)
    try:
        for part in parts[:-1]:
            try:
                nxt = os.open(part, os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, dir_fd=cur)
            except FileNotFoundError:
                return True
            except OSError as exc:
                failures.append("open-parent:%s:%s" % (rel, type(exc).__name__))
                return False
            os.close(cur)
            cur = nxt
        leaf = parts[-1]
        try:
            st = os.stat(leaf, dir_fd=cur, follow_symlinks=False)
        except FileNotFoundError:
            return True
        if stat.S_ISDIR(st.st_mode):
            try:
                child_fd = os.open(leaf, os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, dir_fd=cur)
            except OSError as exc:
                failures.append("open-dir:%s:%s" % (rel, type(exc).__name__))
                return False
            try:
                ok = p_rm_children(child_fd, rel, failures)
            finally:
                os.close(child_fd)
            if not ok:
                return False
            try:
                os.rmdir(leaf, dir_fd=cur)
            except OSError as exc:
                failures.append("rmdir:%s:%s" % (rel, type(exc).__name__))
                return False
            return True
        try:
            os.unlink(leaf, dir_fd=cur)
        except OSError as exc:
            failures.append("remove:%s:%s" % (rel, type(exc).__name__))
            return False
        return True
    finally:
        os.close(cur)


def apply_deletions_posix(home, targets, failures):
    deleted = []
    home_fd = None
    try:
        home_fd = os.open(str(home), os.O_RDONLY | O_DIRECTORY | O_CLOEXEC)
        for rel in targets:
            if p_delete_path(home_fd, rel, failures):
                deleted.append(rel)
    except OSError as exc:
        failures.append("apply:%s:%s" % ("posix", type(exc).__name__))
    finally:
        if home_fd is not None:
            os.close(home_fd)
    return deleted


# ---------------- 路径级回退删除后端（Windows 测试；POSIX 不用） ----------------

def w_remove_link(path):
    st = os.lstat(str(path))
    # Windows junction 只能 rmdir 掉链接本身；os.unlink 会失败，绝不能跟随删除目标。
    if (not stat.S_ISLNK(st.st_mode)) and getattr(st, "st_reparse_tag", 0) == IO_REPARSE_TAG_MOUNT_POINT:
        os.rmdir(str(path))
    else:
        os.unlink(str(path))


def w_delete_path(path, rel, failures):
    kind = path_kind(path)
    if kind is None:
        return True
    try:
        if kind == "link":
            w_remove_link(path)
            return True
        if kind != "dir":
            os.unlink(str(path))
            return True
        names = sorted(os.listdir(str(path)))
    except OSError as exc:
        failures.append("remove:%s:%s" % (rel, type(exc).__name__))
        return False
    ok = True
    for name in names:
        if not w_delete_path(path / name, rel + "/" + name, failures):
            ok = False
    if ok:
        try:
            os.rmdir(str(path))
        except OSError as exc:
            failures.append("rmdir:%s:%s" % (rel, type(exc).__name__))
            return False
    return ok


def apply_deletions_windows(home, targets, failures):
    deleted = []
    for rel in targets:
        if w_delete_path(home / Path(*rel.split("/")), rel, failures):
            deleted.append(rel)
    return deleted


def validate_home(args):
    raw = args.home
    try:
        home = Path(raw).resolve(strict=True)
    except Exception:
        raise EB.ValidationError("HOME cannot be resolved")
    if not home.is_dir():
        raise EB.ValidationError("HOME must be a directory")
    if args.test_fixture:
        if home == Path(home.anchor) or len(home.parts) <= 1:
            raise EB.ValidationError("refusing dangerous HOME for fixture")
        return home
    if sys.platform != "darwin":
        raise EB.ValidationError("tenant cleanup only supports macOS (Darwin); no files were deleted")
    if os.name == "posix" and hasattr(os, "geteuid") and os.geteuid() == 0:
        raise EB.ValidationError("refusing to run cleanup as root; run as the tenant account")
    try:
        import pwd
        pw = pwd.getpwuid(os.getuid())
    except Exception:
        raise EB.ValidationError("cannot validate tenant account via pwd")
    if args.account and pw.pw_name != args.account:
        raise EB.ValidationError("current account is not the expected tenant: %s" % args.account)
    expected = Path(pw.pw_dir)
    if not EB.same_path(home, expected.resolve()) and not EB.same_path(Path(raw), expected):
        raise EB.ValidationError("HOME does not match account home directory")
    env_home = os.environ.get("HOME", "")
    if not env_home or not EB.same_path(Path(env_home).resolve(), home):
        raise EB.ValidationError("environment HOME does not match tenant account home")
    return home


def script_rel_for(home, script_dir):
    try:
        script = Path(script_dir).resolve(strict=True)
    except Exception:
        raise EB.ValidationError("script directory cannot be resolved")
    if not script.is_dir():
        raise EB.ValidationError("script directory is not a directory")
    if EB.same_path(script, home):
        raise EB.ValidationError("script directory equals HOME; refusing to protect the whole HOME")
    try:
        rel = script.relative_to(home).as_posix()
    except ValueError:
        return None
    if not EB.safe_rel_ok(rel):
        raise EB.ValidationError("script directory relative path is unsafe")
    return rel


def read_manifest_roots(manifest_path):
    try:
        data = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
        roots = data["roots"]
        out = []
        for item in roots:
            rel = item["path"]
            if not EB.safe_rel_ok(rel):
                raise ValueError("unsafe")
            out.append(rel)
        return out
    except Exception:
        raise EB.ValidationError("cannot read roots from baseline manifest")


def output_result(result, dry_run):
    # 可读计划 + 最后一行单行 JSON（rent-agent 只取最后一行）。
    print("客户隔离清理（保护清单外完整用户级清理原型，非全盘擦除）")
    print("HOME：%s" % result.get("home", "?"))
    print("模式：%s" % ("dry-run（只打印计划，不删除）" if dry_run else "apply（真实删除；本原型未接入交付）"))
    print("删除目标：%d；受保护项：%d；未分类需人工：%d；失败：%d" % (
        len(result.get("deletes", [])), len(result.get("protected", [])),
        len(result.get("manualReview", [])), len(result.get("failures", []))))
    for action in result.get("actions", []):
        if action["action"] == "delete":
            print("  将删除[%s]：%s （%s）" % (action.get("kind"), action["path"], action["reason"]))
        elif action["action"] == "manual-review":
            print("  需人工[%s]：%s （%s）" % (action.get("kind"), action["path"], action["reason"]))
    if result.get("manualReview"):
        print("存在未分类项：不会删除，且不会判定通过；请先核对策略。")
    if result.get("failures"):
        for item in result["failures"]:
            print("  失败：%s" % item)
    print("不在本次范围：" + "；".join(OUT_OF_SCOPE))
    print(json.dumps(result, ensure_ascii=False))


def run(args):
    test = bool(args.test_fixture)
    allow_user_owned = test
    home = validate_home(args)
    script_rel = script_rel_for(home, args.script_dir if args.script_dir else str(here()))
    policy_path = Path(args.policy if args.policy else str(here() / "cleanup-policy.json"))
    policy = load_policy(policy_path, allow_user_owned)
    manifest_path = Path(args.manifest)
    backup_path = Path(args.backup)
    baseline_script = Path(args.baseline_script if args.baseline_script else str(here() / "extension-baseline.py"))
    baseline_roots = read_manifest_roots(manifest_path)

    common = {
        "scriptVersion": VERSION,
        "mode": "apply" if args.apply else "dry-run",
        "dryRun": not args.apply,
        "home": str(home),
        "policy": str(policy_path),
        "account": args.account,
        "outOfScope": OUT_OF_SCOPE,
        "manualReview": [], "failures": [], "recreated": [], "protected": [], "deletes": [], "actions": [],
    }

    # 1) 基线对账：dry-run 只计划；apply 先真实对账，失败即停止，不做任何 HOME 清理。
    b_ok, b_parsed, b_rc, b_err = baseline_call(home, manifest_path, backup_path, baseline_script, args.apply, allow_user_owned)
    if not b_ok:
        common["baseline"] = baseline_summary(b_parsed, b_ok, b_rc)
        common["failures"] = ["baseline:" + (b_err or "reconcile not ok")]
        common["ok"] = False
        common["passed"] = False
        common["wouldPass"] = False
        common["reason"] = "技能/插件基线对账失败，未开始清理"
        output_result(common, not args.apply)
        raise SystemExit(1)
    if args.apply:
        baseline_roots = read_manifest_roots(manifest_path)

    # 2) 清理计划（apply 时在基线对账完成后重新计算，避免使用过期计划）。
    plan = plan_cleanup(home, policy, baseline_roots, script_rel)
    common.update({
        "actions": plan["actions"], "deletes": plan["deletes"],
        "protected": plan["protected"], "manualReview": plan["manualReview"],
        "failures": list(plan["failures"]), "recreated": [],
        "baseline": baseline_summary(b_parsed, b_ok, b_rc),
    })
    plan_fail = bool(plan["failures"])
    manual = plan["manualReview"]
    would_pass = (not plan_fail) and (not manual)

    if not args.apply:
        common["ok"] = not plan_fail
        common["passed"] = False
        common["wouldPass"] = would_pass
        common["reason"] = ("dry-run（未执行；计划无未分类项）" if would_pass
                            else "dry-run（未执行；%d 项未分类需人工确认）" % len(manual))
        output_result(common, True)
        return

    if plan_fail:
        common["ok"] = False
        common["passed"] = False
        common["wouldPass"] = False
        common["reason"] = "清理计划阶段失败，未执行删除"
        output_result(common, False)
        raise SystemExit(1)

    # 3) 执行删除：只删计划列出的目标；POSIX fd 不跟随链接。
    failures = []
    if POSIX_FD:
        deleted_ok = apply_deletions_posix(home, plan["deletes"], failures)
    else:
        deleted_ok = apply_deletions_windows(home, plan["deletes"], failures)
    common["deleted"] = deleted_ok
    deleted_set = set(deleted_ok)

    # 4) 验证：计划删除项必须消失（仅既有 reset 认可的自愈路径允许被系统重建）；
    #    受保护项和 HOME 本身必须仍在。
    for rel in plan["deletes"]:
        target = home / Path(*rel.split("/"))
        if os.path.lexists(str(target)):
            if is_self_healing(rel) and rel in deleted_set:
                common["recreated"].append(rel)
            else:
                failures.append("residual:" + rel)
    if not home.is_dir():
        failures.append("home-missing:" + str(home))
    for rec in plan["protected"]:
        rel = rec["path"]
        target = home / Path(*rel.split("/"))
        now = path_kind(target)
        if now is None:
            failures.append("protected-missing:" + rel)
        elif rec.get("kind") == "dir" and now != "dir":
            failures.append("protected-type-changed:" + rel)
    for item in manual:
        failures.append("manual-review:" + item["path"])

    common["failures"] = failures
    passed = not failures
    common["passed"] = passed
    common["ok"] = passed
    common["wouldPass"] = passed
    if passed:
        common["reason"] = "清理与校验通过；系统级/其他账户/共享目录未处理，详见 outOfScope"
    else:
        common["reason"] = "清理未通过：%d 项失败（含 %d 项未分类需人工）" % (len(failures), len(manual))
    output_result(common, False)
    if not passed:
        raise SystemExit(1)


def main():
    parser = argparse.ArgumentParser(description="保护清单之外租客 HOME 清理原型（默认 dry-run）")
    parser.add_argument("--home", required=True, help="租客 HOME；生产必须是账户记录中的真实主目录")
    parser.add_argument("--manifest", required=True, help="root 拥有的技能/插件基线 manifest")
    parser.add_argument("--backup", required=True, help="root 拥有的基线备份目录")
    parser.add_argument("--policy", default=str(here() / "cleanup-policy.json"))
    parser.add_argument("--script-dir", default=str(here()), help="清理脚本自身目录；若在 HOME 内会自动保护")
    parser.add_argument("--baseline-script", default=str(here() / "extension-baseline.py"))
    parser.add_argument("--account", default="rent", help="期望租客账户名（生产校验）")
    parser.add_argument("--apply", action="store_true", help="真实删除；不传则只 dry-run")
    parser.add_argument("--test-fixture", action="store_true", help="仅隔离临时目录测试：跳过 Darwin/账户/root 属主校验")
    args = parser.parse_args()
    try:
        run(args)
    except EB.ValidationError as exc:
        die(str(exc))
    except SystemExit:
        raise
    except Exception as exc:
        die("unexpected failure: " + type(exc).__name__ + ": " + str(exc))


if __name__ == "__main__":
    main()
