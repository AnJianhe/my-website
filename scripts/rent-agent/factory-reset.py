#!/usr/bin/env python3
"""From zero 编排器（原型，未在真实 Mac 验收；默认 plan，不删任何东西）。

职责：
- 复用 provision-detect.py 的正式检测/provision 日志（schema/版本/哈希/过期/上次失败校验）。
- 完整清理当前租客 HOME：除“运行中的从零助手自身、受保护 state、可信离线包、必要引导文件、
  已核验的安装基线扩展（仅有效 provision 复用分支）”外，全部用户数据都进入 dry-run 删除计划，
  包括 Safari Cookie 区域、整个 ~/.dsh 用户数据、Library 工具配置、Keychain 条目。
- 调用 factory-reinstall.py 做受管软件卸载/重装/验证；调用方不重复实现重装器。
- 凭据不经过本脚本：wipe 后旧 rent-agent.env 已删；configure 阶段等待 GUI 通过
  factory-credentials.py 安全输入并写状态文件；finalize 只校验无秘密状态。
- 阶段状态、审计 JSONL 持久化；失败可 resume，跳过已成功阶段；删除/重装辅助模块需幂等。
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time
import secrets
from datetime import datetime, timezone

HERE = Path(__file__).resolve().parent
SCRIPT_VERSION = "factory-reset-0.1-prototype"
POLICY_KIND = "rent-agent-factory-reset-policy"
STAGE_ORDER = ["detection", "wipe", "uninstall", "reinstall", "verify", "configure", "report"]
SELECT_COMPONENTS = "dsh,codex,claude,antigravity"
DEFAULT_BASELINE_STORE = "/Library/Application Support/RentAgent/factory-baseline"
OSASCRIPT_ADMIN = """on run argv
    set commandText to ""
    repeat with oneArgument in argv
        set commandText to commandText & quoted form of (contents of oneArgument) & " "
    end repeat
    do shell script commandText with administrator privileges
end run
"""


def load_module(name, filename):
    path = HERE / filename
    spec = importlib.util.spec_from_file_location(name, str(path))
    if spec is None or spec.loader is None:
        raise RuntimeError("cannot load " + filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PD = load_module("rent_provision_detect", "provision-detect.py")
TC = load_module("rent_tenant_cleanup_helpers", "tenant-cleanup.py")


def die(text, code=2):
    print(json.dumps({"ok": False, "error": text}, ensure_ascii=False), file=sys.stderr)
    raise SystemExit(code)


def utcnow():
    return datetime.now(timezone.utc).replace(microsecond=0)


def iso(dt=None):
    return PD.iso(dt or utcnow())


def now_iso():
    return iso()


def canonical_hash(obj):
    return hashlib.sha256(PD.canonical_bytes(obj)).hexdigest()


def load_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def path_kind(path):
    return PD.path_kind(path)


def is_within(path, base):
    try:
        Path(path).resolve().relative_to(Path(base).resolve())
        return True
    except Exception:
        return False


def rel_inside(path, home):
    try:
        return Path(path).resolve().relative_to(Path(home).resolve()).as_posix()
    except Exception:
        return None


def safe_rel(rel):
    if not isinstance(rel, str) or not rel or "\\" in rel or "\x00" in rel:
        return False
    return all(part not in ("", ".", "..") for part in rel.split("/"))


def load_policy(path):
    data = load_json(path)
    if not isinstance(data, dict) or data.get("schemaVersion") != 1 or data.get("kind") != POLICY_KIND:
        raise PD.ValidationError("unsupported factory-reset policy schema")
    preserve = data.get("preserve") or {}
    for key in ("assistant_files", "launch_agents"):
        vals = preserve.get(key)
        if not isinstance(vals, list) or any(not safe_rel(v) for v in vals):
            raise PD.ValidationError("invalid policy preserve." + key)
    if not isinstance(data.get("sensitive"), dict):
        raise PD.ValidationError("invalid policy sensitive")
    return data


def append_audit(state_dir, event):
    state_dir = Path(state_dir)
    audit_dir = state_dir / "audit"
    audit_dir.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(str(state_dir), 0o700)
        os.chmod(str(audit_dir), 0o700)
    except OSError:
        pass
    path = audit_dir / "factory-reset.jsonl"
    line = json.dumps(event, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n"
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        os.write(fd, line.encode("utf-8"))
        os.fsync(fd)
    finally:
        os.close(fd)
    try:
        os.chmod(str(path), 0o600)
    except OSError:
        pass


def acquire_lock(state_dir):
    state_dir = Path(state_dir)
    state_dir.mkdir(parents=True, exist_ok=True)
    lock = state_dir / "run.lock"
    for _ in range(2):
        try:
            fd = os.open(str(lock), os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
            os.write(fd, json.dumps({"pid": os.getpid(), "host": socket.gethostname(), "at": now_iso()}).encode("utf-8"))
            os.close(fd)
            return lock
        except FileExistsError:
            try:
                info = json.loads(lock.read_text(encoding="utf-8"))
                pid = int(info.get("pid", -1))
                alive = False
                if pid > 0:
                    try:
                        os.kill(pid, 0)
                        alive = True
                    except OSError:
                        alive = False
                if not alive and info.get("host") == socket.gethostname():
                    lock.unlink()
                    continue
            except Exception:
                pass
            raise PD.ValidationError("another factory-reset operation holds the lock")
    raise PD.ValidationError("cannot acquire factory-reset lock")


def release_lock(lock):
    try:
        if lock and Path(lock).exists():
            Path(lock).unlink()
    except OSError:
        pass


def run_capture(cmd, timeout=1800, stdin_text=None):
    env = dict(os.environ)
    env.pop("RENT_DEVICE_TOKEN", None)
    env.pop("RESET_TARGET_PASSWORD", None)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    try:
        proc = subprocess.run(cmd, text=True, input=stdin_text, capture_output=True, encoding="utf-8",
                              errors="replace", env=env, timeout=timeout)
        return proc.returncode, proc.stdout or "", proc.stderr or ""
    except FileNotFoundError as exc:
        return 127, "", "missing:" + str(exc.filename)
    except subprocess.TimeoutExpired:
        return 124, "", "timeout"


def parse_last_json(stdout):
    lines = [line for line in (stdout or "").splitlines() if line.strip()]
    if not lines:
        return None
    try:
        return json.loads(lines[-1])
    except Exception:
        return None


def blocker_texts(items):
    out = []
    for item in items or []:
        out.append(PD._blocker_text(item))
    return out


def admin_run(argv, input_text=None, timeout=600):
    """生产：用 macOS osascript 管理员授权执行 *具体* 命令；不写密码、不切主脚本为 root。"""
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        # 已处于可信 root executor（daemon/管理员终端）时直接执行固定 argv，不再弹 osascript。
        rc, out, err = run_capture([str(x) for x in argv], timeout=timeout, stdin_text=input_text)
        return rc, out, err
    proc_cmd = ["/usr/bin/osascript", "-"] + [str(x) for x in argv]
    rc, out, err = run_capture(proc_cmd, timeout=timeout, stdin_text=OSASCRIPT_ADMIN)
    return rc, out, err


def admin_check(ctx):
    if ctx["testFixture"]:
        return True, "fixture-skip"
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        return True, "root-executor"
    rc, out, err = admin_run(["/usr/bin/true"], timeout=180)
    return rc == 0, ("ok" if rc == 0 else "admin-authorization-cancelled-or-failed")


def check_trusted_prod_dir(path, what):
    p = Path(path)
    try:
        st = os.lstat(str(p))
    except OSError:
        return what + "-missing"
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        return what + "-not-real-directory"
    if st.st_uid != 0 or (st.st_mode & 0o022):
        return what + "-must-be-root-owned-not-writable"
    return None


def check_trusted_prod_file(path, what):
    try:
        st = os.lstat(str(path))
    except OSError:
        return what + "-missing"
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        return what + "-not-regular-file"
    if st.st_uid != 0 or (st.st_mode & 0o022):
        return what + "-must-be-root-owned-not-writable"
    return None


def trust_blockers(ctx):
    if ctx["testFixture"]:
        return []
    blockers = []
    # 可信执行上下文 / root-owned 策略、脚本、审计：不能把租客可写脚本以 root 运行。
    for what, p in (("policy", ctx["policyPath"]), ("assistant-script", HERE / "factory-reset.py"),
                    ("provision-detect", HERE / "provision-detect.py"),
                    ("extension-baseline", HERE / "extension-baseline.py")):
        err = check_trusted_prod_file(p, what)
        if err:
            blockers.append(err)
    for what, p in (("assistant-dir", ctx["assistantDir"]), ("policy-parent", Path(ctx["policyPath"]).parent)):
        err = check_trusted_prod_dir(p, what)
        if err:
            blockers.append(err)
    for what, p in (("reinstall-helper", ctx["reinstallHelper"]),):
        err = check_trusted_prod_file(p, what)
        if err:
            blockers.append(err)
    cred = Path(ctx["credentialsHelper"])
    if not cred.is_file():
        blockers.append("credentials-helper-missing")
    else:
        err = check_trusted_prod_file(cred, "credentials-helper")
        if err:
            blockers.append(err)
    state = Path(ctx["stateDir"])
    if state.exists() or state.is_symlink():
        try:
            st = os.lstat(str(state))
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or (st.st_mode & 0o077):
                blockers.append("state-audit-dir-must-be-root-0700")
        except OSError:
            blockers.append("state-audit-dir-unreadable")
    else:
        parent = state.parent
        while not parent.exists() and parent != parent.parent:
            parent = parent.parent
        try:
            st = os.lstat(str(parent))
            if st.st_uid != 0 or (st.st_mode & 0o022):
                blockers.append("state-audit-parent-must-be-root-owned-not-writable")
        except OSError:
            blockers.append("state-audit-parent-unreadable")
    b = Path(ctx["bundle"])
    if not b.is_dir() or b.is_symlink():
        blockers.append("bundle-not-directory")
    else:
        for what, p in (("bundle", b), ("bundle/payload", b / "payload"), ("bundle/antigravity", b / "antigravity")):
            err = check_trusted_prod_dir(p, what)
            if err:
                blockers.append(err)
        for rel in ("install-ai-tools.sh", "install-antigravity.command", "payload/manifest.env", "payload/SHA256SUMS"):
            err = check_trusted_prod_file(b / Path(*rel.split("/")), "bundle/" + rel)
            if err:
                blockers.append(err)
    err = check_trusted_prod_file(ctx["layout"], "layout")
    if err:
        blockers.append(err)
    else:
        err = check_trusted_prod_dir(Path(ctx["layout"]).parent, "layout-parent")
        if err:
            blockers.append(err)
    store = Path(ctx["baselineStore"])
    if store.exists() or store.is_symlink():
        err = check_trusted_prod_dir(store, "baseline-store")
        if err:
            blockers.append(err)
    else:
        parent = store.parent
        while not parent.exists() and parent != parent.parent:
            parent = parent.parent
        if not parent.is_dir():
            blockers.append("baseline-store-parent-missing")
        else:
            st = os.lstat(str(parent))
            if st.st_uid != 0 or (st.st_mode & 0o022):
                blockers.append("baseline-store-parent-must-be-root-owned-not-writable")
    return blockers


def build_context(args):
    test = bool(args.test_fixture)
    if test:
        if not args.system_prefix:
            raise PD.ValidationError("--test-fixture requires --system-prefix")
        base = Path(args.system_prefix).resolve(strict=True)
        if not base.is_dir() or base == Path(base.anchor):
            raise PD.ValidationError("unsafe test system prefix")
        home = Path(args.home).resolve(strict=True)
        try:
            home.relative_to(base)
        except Exception:
            raise PD.ValidationError("fixture HOME must be under --system-prefix")
        if home == Path.home().resolve() or home == base:
            raise PD.ValidationError("fixture HOME must not be the real HOME or system prefix itself")
        if not home.is_dir():
            raise PD.ValidationError("fixture HOME must be a directory")
        system_prefix = str(base)
        account = args.account
    else:
        if sys.platform != "darwin":
            raise PD.ValidationError("factory reset only supports macOS (Darwin)")
        if not (hasattr(os, "geteuid") and os.geteuid() == 0):
            raise PD.ValidationError(
                "from-zero requires a trusted root/admin executor (root-owned code+policy+state); "
                "tenant-writable scripts must not self-elevate via osascript. No root helper/IPC is installed yet, so production is blocked."
            )
        try:
            import pwd
            pw = pwd.getpwnam(args.account)
        except Exception:
            raise PD.ValidationError("cannot resolve target tenant account via system account database")
        if pw.pw_uid == 0:
            raise PD.ValidationError("target tenant account must not be root")
        expected_home = Path(pw.pw_dir)
        home = Path(args.home).resolve(strict=True)
        if not PD.same_path(home, expected_home.resolve()) or not PD.same_path(Path(args.home), expected_home):
            raise PD.ValidationError("HOME does not match the target tenant account record")
        try:
            home_st = os.lstat(str(expected_home))
        except OSError:
            raise PD.ValidationError("cannot stat target tenant HOME")
        if stat.S_ISLNK(home_st.st_mode) or not stat.S_ISDIR(home_st.st_mode) or home_st.st_uid != pw.pw_uid:
            raise PD.ValidationError("target HOME is not a real directory owned by target tenant")
        system_prefix = "/"
        account = args.account
    bundle = Path(args.bundle).resolve(strict=True)
    if not bundle.is_dir():
        raise PD.ValidationError("bundle must be a directory")
    if bundle == home or is_within(home, bundle):
        raise PD.ValidationError("bundle must not be HOME or an ancestor of HOME")
    layout = Path(args.layout).resolve(strict=True) if args.layout else (HERE / "extension-layouts.catalog.json").resolve(strict=True)
    if not layout.is_file():
        raise PD.ValidationError("layout file missing")
    baseline_store = args.baseline_store or (str(Path(system_prefix) / "baseline-store") if test else DEFAULT_BASELINE_STORE)
    baseline_store = str(Path(baseline_store).resolve()) if Path(baseline_store).exists() else str(Path(baseline_store).absolute())
    if Path(baseline_store) == home or is_within(home, baseline_store):
        raise PD.ValidationError("baseline store must not be HOME or an ancestor of HOME")
    state_dir = args.state_dir or (str(home / ".rent-agent" / "factory") if test else "/Library/Application Support/RentAgent/factory-state")
    state_dir = str(Path(state_dir).absolute())
    if Path(state_dir) == home:
        raise PD.ValidationError("state dir must not be HOME")
    assistant_dir = args.assistant_dir or str(HERE)
    assistant_dir = str(Path(assistant_dir).resolve(strict=True))
    if not Path(assistant_dir).is_dir() or Path(assistant_dir) == home or is_within(home, assistant_dir):
        raise PD.ValidationError("assistant dir must be a directory and not HOME/ancestor of HOME")
    helper = args.reinstall_helper or str(HERE / "factory-reinstall.py")
    helper = str(Path(helper).resolve()) if Path(helper).exists() else str(Path(helper).absolute())
    cred_helper = args.credentials_helper or str(HERE / "factory-credentials.py")
    cred_helper = str(Path(cred_helper).resolve()) if Path(cred_helper).exists() else str(Path(cred_helper).absolute())
    policy_path = args.policy or str(HERE / "factory-reset-policy.json")
    policy = load_policy(policy_path)
    fixture_probe = getattr(args, "fixture_probe", None)
    if fixture_probe:
        fixture_probe = str(Path(fixture_probe).resolve())
    return {
        "testFixture": test,
        "systemPrefix": system_prefix,
        "home": str(home),
        "account": account,
        "bundle": str(bundle),
        "layout": str(layout),
        "baselineStore": baseline_store,
        "stateDir": state_dir,
        "assistantDir": assistant_dir,
        "reinstallHelper": helper,
        "reinstallAdminHelper": (str(Path(args.reinstall_admin_helper).resolve()) if getattr(args, "reinstall_admin_helper", None) else None),
        "credentialsHelper": cred_helper,
        "credentialStatusFile": args.credential_status or str(Path(state_dir) / "credentials-status.json"),
        "policyPath": str(Path(policy_path).resolve()),
        "policy": policy,
        "policyVersion": str(policy.get("version")),
        "reinstallMode": "always" if (getattr(args, "force_reinstall", False) or getattr(args, "reinstall_mode", "auto") == "always") else "auto",
        "fixtureProbe": fixture_probe,
        "baselineScript": str(HERE / "extension-baseline.py"),
    }


def context_public(ctx):
    return {k: ctx[k] for k in ("home", "account", "bundle", "layout", "baselineStore", "stateDir", "assistantDir",
                                "reinstallHelper", "credentialsHelper", "credentialStatusFile", "policyPath",
                                "reinstallAdminHelper", "policyVersion", "reinstallMode", "testFixture", "systemPrefix")}


def run_detection(ctx, write=True, now=None):
    kwargs = dict(home=ctx["home"], layout_path=ctx["layout"], bundle=ctx["bundle"],
                  baseline_store=ctx["baselineStore"], reinstall_helper=ctx["reinstallHelper"],
                  baseline_script=ctx["baselineScript"], test_fixture=ctx["testFixture"],
                  system_prefix=ctx["systemPrefix"], fixture_probe=ctx["fixtureProbe"],
                  baseline_roots=None, now=now or utcnow(), allow_user_owned_baseline=ctx["testFixture"])
    if write:
        return PD.detect_and_record(ctx["stateDir"], **kwargs)
    expected = PD.build_expected(kwargs["home"], kwargs["layout_path"], kwargs["bundle"], kwargs["baseline_store"],
                                 kwargs["baseline_roots"], kwargs["test_fixture"], kwargs["baseline_script"],
                                 kwargs["allow_user_owned_baseline"])
    fresh = PD.collect_detection(**kwargs)
    return {"record": fresh, "expected": expected, "previousValidation": None}


# ---------------- from-zero wipe plan (HOME only; system paths handled by factory-reinstall) ----------------

def build_wipe_plan(ctx, baseline_roots):
    home = Path(ctx["home"])
    policy = ctx["policy"]
    preserve = policy["preserve"]
    protect = []   # (rel, kind, reason)
    # 1) 安装器/租户基线扩展（只有有效 provision 复用分支才会传入）
    for rel in baseline_roots:
        protect.append((rel, "tree", "已验证的安装时扩展基线（租户新增/改动会先由 reconcile 清除/恢复）"))
    # 2) assistant 自身 bootstrap 文件（只匹配明确列出的文件，不保护 rent-agent.env / 日志 / 缓存）
    assistant_rel = rel_inside(ctx["assistantDir"], home)
    if assistant_rel is not None:
        for f in preserve["assistant_files"]:
            full = (assistant_rel + "/" + f) if assistant_rel else f
            if safe_rel(full):
                protect.append((full, "file", "从零助手 bootstrap 文件"))
    else:
        # assistant 在 HOME 外（如 /Applications 或外部包）时不会进入 HOME 删除；bundle 另有保护。
        pass
    # 3) state dir 与可信 bundle（若在 HOME 内）；baseline store 若在 HOME 内也保护（通常 root-owned 外部路径）
    for key, reason in (("stateDir", "从零状态/检测/审计（受保护）"), ("bundle", "可信离线安装包"), ("baselineStore", "root-owned 扩展基线存储")):
        rel = rel_inside(ctx[key], home)
        if rel is not None:
            protect.append((rel, "tree", reason))
    # 4) LaunchAgent plist（保持助手/离线检查任务可运行；其中的绝对路径/标签不是用户数据）
    for rel in preserve["launch_agents"]:
        protect.append((rel, "file", "从零助手/安装器 LaunchAgent 引导"))
    # 去重（相同路径同 kind；tree 覆盖 file）
    pmap = {}
    for rel, kind, reason in protect:
        if not safe_rel(rel):
            raise PD.ValidationError("unsafe bootstrap path: " + rel)
        if rel in pmap and pmap[rel]["kind"] == "tree":
            continue
        pmap[rel] = {"path": rel, "kind": kind, "reason": reason}
    protected = pmap
    protected_paths = set(protected)

    def has_protected_below(rel):
        prefix = rel + "/"
        return any(p.startswith(prefix) for p in protected_paths)

    def covered_by_protected_tree(rel):
        for p, rule in protected.items():
            if rule["kind"] == "tree" and (rel == p or rel.startswith(p + "/")):
                return rule
        return None

    keychains = preserve.get("keychains_container", "Library/Keychains")
    keep_dirs = set()
    targets = []
    kept = []
    seen_targets = set()
    seen_kept = set()

    def add_target(rel, kind, reason):
        if rel in seen_targets:
            return
        seen_targets.add(rel)
        targets.append({"path": rel, "kind": "tree" if kind == "dir" else (kind or "missing"), "reason": reason})

    def add_keep(rel, kind, reason):
        if rel in seen_kept:
            return
        seen_kept.add(rel)
        kept.append({"path": rel, "kind": kind or "missing", "reason": reason})

    def classify_reason(rel):
        if rel.startswith("Library/Keychains/"):
            return "Keychain 条目（From zero 删除，保留 Keychains 目录本身）"
        if rel.startswith("Library/LaunchAgents/"):
            return "非从零助手 LaunchAgent（由旧租客/其他软件写入的用户级启动项）"
        if rel.startswith("Library/"):
            return "Library 用户数据/工具配置/缓存/浏览器登录态（From zero 全清）"
        if rel.startswith(".dsh"):
            return "DSH 用户数据/配置/会话/插件（From zero 全清，保留的仅限已验证基线根）"
        if rel.startswith(".rent-agent"):
            return "从零助手目录内的旧租户配置/凭据/日志/缓存（不在 bootstrap 保留集）"
        return "当前租户 HOME 用户数据（保护清单之外全删）"

    def walk(rel_dir):
        abs_dir = home / Path(*rel_dir.split("/")) if rel_dir else home
        if path_kind(abs_dir) != "dir":
            return
        try:
            names = sorted(os.listdir(str(abs_dir)))
        except OSError as exc:
            targets.append({"path": rel_dir or ".", "kind": "unreadable", "reason": "无法枚举目录：" + type(exc).__name__, "blocked": True})
            return
        for name in names:
            if not safe_rel(name):
                targets.append({"path": (rel_dir + "/" + name) if rel_dir else name, "kind": "unsafe-name", "reason": "不安全文件名，需人工", "blocked": True})
                continue
            rel = (rel_dir + "/" + name) if rel_dir else name
            abs_path = home / Path(*rel.split("/"))
            kind = path_kind(abs_path)
            if kind is None:
                continue
            if rel in protected:
                rule = protected[rel]
                add_keep(rel, kind, rule["reason"])
                continue
            tree_rule = covered_by_protected_tree(rel)
            if tree_rule is not None:
                # 理论上父级已跳过；保险
                continue
            if kind == "dir" and rel == keychains:
                keep_dirs.add(rel)
                add_keep(rel, "dir", "保留 Keychains 目录本身；其中条目全部删除")
                try:
                    children = sorted(os.listdir(str(abs_path)))
                except OSError as exc:
                    targets.append({"path": rel, "kind": "unreadable", "reason": "无法枚举 Keychains：" + type(exc).__name__, "blocked": True})
                    continue
                for child in children:
                    crel = rel + "/" + child
                    add_target(crel, path_kind(abs_path / child), "Keychain 条目（From zero 删除，保留目录本身）")
                continue
            if kind == "dir" and (rel in set(preserve.get("protected_container_dirs") or []) or has_protected_below(rel)):
                keep_dirs.add(rel)
                # 容器本身保留；只记录有明确原因的 keep 或统计；避免把 Library 当受保护数据误导。
                if rel in protected:
                    add_keep(rel, "dir", protected[rel]["reason"])
                else:
                    add_keep(rel, "dir", "保留容器目录本身；内容按 From zero 规则清空")
                walk(rel)
                continue
            # 非保留项：整个删除（目录树/文件/链接）
            add_target(rel, kind, classify_reason(rel))

    walk("")

    # 事后必须不存在的敏感路径：Cookie 候选、DSH 已知用户子路径（不与其基线保护根冲突时）
    checks = []
    for rel in list(policy["sensitive"].get("safari_cookie_candidates") or []) + list(policy["sensitive"].get("dsh_paths") or []):
        if not safe_rel(rel):
            continue
        tree = covered_by_protected_tree(rel)
        if tree is not None:
            continue
        if any(p.startswith(rel + "/") for p in protected_paths):
            # 该路径是保留子树的祖先（如 .dsh 下还有 .dsh/skills 基线）：不能要求整个祖先消失；
            # 其未受保护的子项由 deleteTargets 覆盖，另由 cookie 扫描/残余校验兜底。
            continue
        if rel not in checks:
            checks.append(rel)

    protected_existing = []
    for item in kept:
        if path_kind(home / Path(*item["path"].split("/"))) is not None:
            protected_existing.append(item)
    targets.sort(key=lambda t: (t["path"].count("/"), t["path"]), reverse=True)
    checks = sorted(set(checks), key=lambda p: (p.count("/"), p))
    return {
        "home": str(home),
        "baselineRootsProtected": list(baseline_roots),
        "deleteTargets": targets,
        "protected": protected_existing,
        "keepDirs": sorted(keep_dirs),
        "keychainsDir": keychains,
        "keychainsExisted": path_kind(home / Path(*keychains.split("/"))) == "dir",
        "sensitiveChecks": checks,
        "cookieFileName": policy["sensitive"].get("cookie_file_name", "Cookies.binarycookies"),
        "counts": {"deleteTargets": len(targets), "protected": len(protected_existing),
                   "sensitiveChecks": len(checks)},
    }


def scan_cookie_files(home, cookie_name):
    found = []
    home = Path(home)
    stack = [home]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(str(cur)) as it:
                for entry in it:
                    try:
                        st = os.lstat(str(entry.path))
                    except OSError:
                        continue
                    if stat.S_ISLNK(st.st_mode):
                        continue
                    if stat.S_ISDIR(st.st_mode):
                        stack.append(Path(entry.path))
                    elif stat.S_ISREG(st.st_mode) and entry.name == cookie_name:
                        found.append(str(Path(entry.path).relative_to(home)))
        except OSError:
            continue
    return sorted(found)


def verify_wipe(home, wipe_plan):
    home = Path(home)
    failures = []
    blockers = []
    for target in wipe_plan["deleteTargets"]:
        p = home / Path(*target["path"].split("/"))
        if os.path.lexists(str(p)):
            failures.append("residual:" + target["path"])
            blockers.append("residual:" + target["path"])
    for keep in wipe_plan["protected"]:
        p = home / Path(*keep["path"].split("/"))
        kind = path_kind(p)
        if kind is None:
            failures.append("protected-missing:" + keep["path"])
            blockers.append("protected-missing:" + keep["path"])
        elif keep.get("kind") == "dir" and kind != "dir":
            failures.append("protected-type-changed:" + keep["path"])
            blockers.append("protected-type-changed:" + keep["path"])
    for rel in wipe_plan["sensitiveChecks"]:
        p = home / Path(*rel.split("/"))
        if os.path.lexists(str(p)):
            failures.append("sensitive-residual:" + rel)
            blockers.append("sensitive-residual:" + rel)
    keychains = wipe_plan["keychainsDir"]
    kc = home / Path(*keychains.split("/"))
    if wipe_plan.get("keychainsExisted"):
        if path_kind(kc) != "dir":
            failures.append("keychains-dir-missing:" + keychains)
            blockers.append("keychains-dir-missing:" + keychains)
        else:
            try:
                left = sorted(os.listdir(str(kc)))
            except OSError as exc:
                left = []
                failures.append("keychains-unreadable:" + type(exc).__name__)
                blockers.append("keychains-unreadable:" + type(exc).__name__)
            for name in left:
                failures.append("keychains-residual:" + keychains + "/" + name)
                blockers.append("keychains-residual:" + keychains + "/" + name)
    for rel in scan_cookie_files(home, wipe_plan["cookieFileName"]):
        failures.append("safari-cookie-residual:" + rel)
        blockers.append("safari-cookie-residual:" + rel)
    if not home.is_dir():
        failures.append("home-missing:" + str(home))
        blockers.append("home-missing:" + str(home))
    return sorted(set(failures)), sorted(set(blockers))


def apply_wipe(ctx, wipe_plan):
    home = Path(ctx["home"])
    failures = []
    if TC.POSIX_FD:
        deleted = TC.apply_deletions_posix(home, [t["path"] for t in wipe_plan["deleteTargets"]], failures)
    else:
        deleted = TC.apply_deletions_windows(home, [t["path"] for t in wipe_plan["deleteTargets"]], failures)
    verify_failures, blockers = verify_wipe(home, wipe_plan)
    return deleted, sorted(set(list(failures) + verify_failures)), blockers


def post_reinstall_verify_plan(wipe_plan, baseline_roots, home):
    """重装/复用后复验：允许重装器在已清空的 HOME 下新建官方基线扩展目录；
    删除目标中属于基线根祖先的项不再要求不存在，但旧敏感路径（如 DSH .env/sessions、Cookie）仍必须不存在。"""
    roots = list(baseline_roots or [])
    def under_any_root(rel):
        return any(rel == r or rel.startswith(r + "/") for r in roots)
    targets = []
    for t in wipe_plan["deleteTargets"]:
        p = t["path"]
        # 被整体删过的祖先目录（如 .dsh/.codex）若在基线根下被重装器新建，则不再要求整个祖先消失；
        # 其内部旧数据已由 wipe 验证过；重装后新建的仅允许基线根。
        if any(r == p or r.startswith(p + "/") for r in roots):
            continue
        if under_any_root(p):
            continue
        targets.append(t)
    protected = list(wipe_plan["protected"])
    have = {x["path"] for x in protected}
    for r in roots:
        if r not in have and path_kind(Path(home) / Path(*r.split("/"))) is not None:
            protected.append({"path": r, "kind": "dir", "reason": "重装/对账后已验证的安装基线根"})
    sensitive = []
    for s in wipe_plan["sensitiveChecks"]:
        if any(r == s or s.startswith(r + "/") or r.startswith(s + "/") for r in roots):
            continue
        sensitive.append(s)
    out = dict(wipe_plan)
    out["deleteTargets"] = targets
    out["protected"] = protected
    out["sensitiveChecks"] = sensitive
    return out


# ---------------- baseline / reinstall helpers ----------------

def baseline_root_args(roots):
    out = []
    for item in roots:
        if isinstance(item, str):
            out.extend(["--root", item])
        else:
            out.extend(["--root", "%s=%s" % (item["tool"], item["path"])])
    return out


def reconcile_baseline(ctx):
    manifest = Path(ctx["baselineStore"]) / "manifest.json"
    backup = Path(ctx["baselineStore"]) / "backup"
    cmd = [sys.executable, ctx["baselineScript"], "reconcile", "--home", ctx["home"],
           "--manifest", str(manifest), "--backup", str(backup), "--apply"]
    if ctx["testFixture"]:
        cmd.append("--allow-user-owned-manifest")
    rc, out, err = run_capture(cmd, timeout=300)
    data = parse_last_json(out)
    return (rc == 0 and isinstance(data, dict) and data.get("ok") is True), data, err


def archive_baseline(ctx, run_id):
    store = Path(ctx["baselineStore"])
    manifest = store / "manifest.json"
    backup = store / "backup"
    if not (manifest.exists() or backup.exists()):
        return True, "none"
    archive = store / "archive" / (run_id + "-" + time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()))
    if ctx["testFixture"]:
        try:
            archive.mkdir(parents=True, exist_ok=False)
            if manifest.exists():
                shutil.move(str(manifest), str(archive / "manifest.json"))
            if backup.exists():
                shutil.move(str(backup), str(archive / "backup"))
            return True, str(archive)
        except OSError as exc:
            return False, "archive-failed:" + type(exc).__name__
    try:
        rc, out, err = admin_run(["/bin/mkdir", "-p", str(archive)], timeout=120)
        if rc != 0:
            return False, "archive-mkdir-failed"
        for src, name in ((manifest, "manifest.json"), (backup, "backup")):
            if src.exists():
                rc, out, err = admin_run(["/bin/mv", str(src), str(archive / name)], timeout=120)
                if rc != 0:
                    return False, "archive-move-failed:" + name
        return True, str(archive)
    except Exception as exc:
        return False, "archive-error:" + type(exc).__name__


def record_baseline(ctx, run_id, roots):
    store = Path(ctx["baselineStore"])
    manifest = store / "manifest.json"
    backup = store / "backup"
    if ctx["testFixture"]:
        try:
            store.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            return False, None, "store-mkdir-failed:" + type(exc).__name__
    args = [sys.executable, ctx["baselineScript"], "record", "--home", ctx["home"],
            "--manifest", str(manifest), "--backup", str(backup), "--layout", ctx["layout"]]
    args += baseline_root_args(roots)
    if ctx["testFixture"]:
        args.append("--allow-user-owned-manifest")
        rc, out, err = run_capture(args, timeout=600)
    else:
        # 生产：root 拥有 store/manifest/backup；备份需对租客只读（0755/0644）供租客侧 reconcile。
        rc, out, err = admin_run(["/bin/mkdir", "-p", str(store)], timeout=120)
        if rc == 0:
            rc, out, err = admin_run(["/bin/chmod", "755", str(store)], timeout=60)
        if rc == 0:
            args.append("--backup-readable")
            rc, out, err = admin_run(args, timeout=900)
    data = parse_last_json(out)
    ok = rc == 0 and isinstance(data, dict) and data.get("ok") is True
    return ok, data, err


def helper_call(ctx, subcommand, extra=None, timeout=3600, stdin_text=None):
    helper = Path(ctx["reinstallHelper"])
    if not helper.is_file():
        return None, 127, "reinstall-helper-missing"
    cmd = [sys.executable, str(helper), subcommand, "--home", ctx["home"], "--bundle", ctx["bundle"],
           "--select", SELECT_COMPONENTS]
    if ctx["testFixture"]:
        cmd.append("--test-fixture")
        if ctx["systemPrefix"]:
            cmd.extend(["--simulate-root", ctx["systemPrefix"]])
        if ctx.get("fixtureProbe"):
            cmd.extend(["--fixture-probe", ctx["fixtureProbe"]])
    if extra:
        cmd.extend(extra)
    if ctx.get("reinstallAdminHelper"):
        cmd.extend(["--admin-helper", ctx["reinstallAdminHelper"]])
    rc, out, err = run_capture(cmd, timeout=timeout, stdin_text=stdin_text)
    return parse_last_json(out), rc, err


def helper_plan(ctx):
    data, rc, err = helper_call(ctx, "plan", timeout=300)
    if not isinstance(data, dict):
        return {"ok": False, "blockers": ["reinstall-plan-unavailable:" + (err or "no-json")], "steps": [], "commands": []}
    out = {"ok": data.get("ok") is True, "status": data.get("status"), "steps": data.get("steps", []),
           "commands": data.get("commands", []), "blockers": blocker_texts(data.get("blockers")),
           "missing": data.get("missing", []), "managedApps": data.get("managedApps", [])}
    if rc != 0 and not out["blockers"]:
        out["blockers"].append("reinstall-plan-failed:rc=%s" % rc)
    out["ok"] = out["ok"] and not out["blockers"] and rc == 0
    return out


def helper_apply(ctx, stage, run_id, timeout=3600):
    data, rc, err = helper_call(ctx, "apply", ["--stage", stage, "--run-id", run_id], timeout=timeout)
    if not isinstance(data, dict):
        return {"ok": False, "status": "failed", "blockers": ["reinstall-apply-unavailable:" + (err or "no-json")],
                "failures": ["reinstall-apply-unavailable"], "removed": [], "installed": [], "commands": []}
    ok = rc == 0 and data.get("ok") is True and data.get("status") in ("success", "noop")
    blockers = blocker_texts(data.get("blockers"))
    failures = blocker_texts(data.get("failures"))
    if not ok and not blockers and not failures:
        failures = ["reinstall-apply-failed:rc=%s" % rc]
    if not ok and blockers and not failures:
        failures = list(blockers)
    return {"ok": ok, "status": data.get("status"), "blockers": blockers, "failures": failures,
            "removed": data.get("removed", []), "installed": data.get("installed", []),
            "commands": data.get("commands", []), "rc": rc, "rawStatus": data.get("status")}


# ---------------- plan / run state ----------------

def initial_stages(full):
    stages = {}
    for name in STAGE_ORDER:
        stages[name] = {"status": "pending", "errorCode": None, "startedAt": None, "finishedAt": None,
                        "counts": {}, "blockers": []}
    stages["detection"]["status"] = "succeeded"
    stages["detection"]["startedAt"] = now_iso()
    stages["detection"]["finishedAt"] = stages["detection"]["startedAt"]
    if not full:
        stages["uninstall"]["status"] = "skipped"
        stages["reinstall"]["status"] = "skipped"
        stages["uninstall"]["errorCode"] = "valid-provision-reuse"
        stages["reinstall"]["errorCode"] = "valid-provision-reuse"
    return stages


def make_plan(ctx, force_full=False, persist=True):
    state_dir = Path(ctx["stateDir"])
    state_dir.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(str(state_dir), 0o700)
    except OSError:
        pass
    direct = {"home": ctx["home"], "layout_path": ctx["layout"], "bundle": ctx["bundle"],
              "baseline_store": ctx["baselineStore"], "reinstall_helper": ctx["reinstallHelper"],
              "baseline_script": ctx["baselineScript"], "test_fixture": ctx["testFixture"],
              "system_prefix": ctx["systemPrefix"], "fixture_probe": ctx["fixtureProbe"],
              "baseline_roots": None, "now": utcnow(), "allow_user_owned_baseline": ctx["testFixture"]}
    det = run_detection(ctx, write=True)
    record = det["record"]
    prev = det["previousValidation"]
    expected = det["expected"]
    blockers = []
    ctx_blockers = trust_blockers(ctx)
    blockers.extend(ctx_blockers)
    if record.get("layout", {}).get("ready") is not True:
        blockers.append("extension-layout-unverified:" + ",".join(record.get("layout", {}).get("missingTools", [])))
    for b in record.get("blockers", []):
        if b not in blockers:
            blockers.append(b)
    # From-zero 按审计要求永不 restore/复用旧 baseline：每次都走完整卸载/重装并在干净状态重新 record。
    # 检测日志仍严格校验（缺失/过期/损坏/上次失败会出现在 previousValidation/whyFull）；有效日志也不能跳过重装。
    full = True
    layout_roots = record.get("layout", {}).get("baselineRoots", [])
    record_root_specs = ["%s=%s" % (r["tool"], r["path"]) for r in layout_roots]
    record_root_paths = [r["path"] for r in layout_roots]
    baseline_roots = [] if full else list(record_root_paths)
    # helper plan 在完整重装分支必须成功；有效日志复用分支只记录 skip。
    managed_plan = None
    if full:
        hp = helper_plan(ctx)
        managed_plan = hp
        for b in hp.get("blockers", []):
            if b not in blockers:
                blockers.append(b)
    wipe = build_wipe_plan(ctx, baseline_roots)
    for t in wipe["deleteTargets"]:
        if t.get("blocked"):
            blockers.append("unsafe-wipe-target:" + t["path"])
    blockers = list(dict.fromkeys(blockers))
    core = {
        "planFormat": 1,
        "scriptVersion": SCRIPT_VERSION,
        "home": ctx["home"],
        "fullReprovision": full,
        "baselineRoots": baseline_roots,
        "deleteTargets": [{"path": t["path"], "kind": t.get("kind")} for t in wipe["deleteTargets"]],
        "protected": [{"path": t["path"], "kind": t.get("kind")} for t in wipe["protected"]],
        "sensitiveChecks": wipe["sensitiveChecks"],
        "bundleFingerprint": record["bundle"]["fingerprint"],
        "layoutSha256": record["layout"]["sha256"],
        "baselineManifestSha256": None if full else record["baseline"].get("manifestSha256"),
        "policyVersion": ctx["policyVersion"],
        "reinstallMode": ctx["reinstallMode"],
        "toolsState": {k: record["tools"].get(k) for k in ("allPresent", "managed", "missing", "blockers")},
    }
    # planId 必须是一次性 nonce，而不是可重放的确定性 hash；apply 校验 core 未变 + nonce 匹配。
    plan_nonce = secrets.token_hex(16)
    core_hash = canonical_hash(core)
    plan_id = canonical_hash({"core": core, "nonce": plan_nonce})
    stages = initial_stages(full)
    if blockers:
        for name in ("wipe", "uninstall", "reinstall", "verify", "configure"):
            if stages[name]["status"] == "pending":
                stages[name]["status"] = "blocked"
                stages[name]["blockers"] = list(blockers)
    plan = {
        "ok": not blockers,
        "command": "plan",
        "dryRun": True,
        "planId": plan_id,
        "planNonce": plan_nonce,
        "createdAt": now_iso(),
        "canApply": not blockers,
        "blockers": blockers,
        "fullReprovision": full,
        "whyFull": ["factory-reset-always-full"] + ([] if prev.get("valid") else ["previous-provision-invalid:" + ",".join(prev.get("reasons") or [])]),
        "provision": {"previousValidation": prev, "freshResult": record["result"],
                      "recordHash": record["recordHash"], "missing": record["missing"],
                      "blockers": record["blockers"]},
        "stages": stages,
        "wipe": wipe,
        "deleteTargets": wipe["deleteTargets"],
        "protected": wipe["protected"],
        "sensitiveChecks": wipe["sensitiveChecks"],
        "baseline": {"store": ctx["baselineStore"], "valid": record.get("baseline", {}).get("valid"),
                     "manifestSha256": record.get("baseline", {}).get("manifestSha256"),
                     "drift": record.get("baseline", {}).get("drift"), "roots": record_root_specs,
                     "rootPaths": record_root_paths},
        "protectedBaselineRoots": baseline_roots,
        "managedPlan": managed_plan,
        "detection": {k: record.get(k) for k in ("result", "missing", "blockers", "createdAt", "expiresAt",
                                                  "detectorVersion", "recordHash")},
        "context": ctx_for_run(ctx),
    }
    if persist:
        plans_dir = state_dir / "plans"
        plans_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(str(plans_dir), 0o700)
        except OSError:
            pass
        PD.write_json_private(plans_dir / (plan_id + ".json"), {
            "planId": plan_id, "core": core, "coreHash": core_hash, "nonce": plan_nonce,
            "plan": plan, "createdAt": plan["createdAt"],
        }, 0o600)
        append_audit(state_dir, {"ts": now_iso(), "event": "plan.created", "planId": plan_id,
                                 "scriptVersion": SCRIPT_VERSION, "canApply": plan["canApply"],
                                 "fullReprovision": full, "blockers": blockers,
                                 "deleteTargets": len(wipe["deleteTargets"])})
    return plan


def ctx_for_run(ctx):
    out = context_public(ctx)
    out["baselineScript"] = ctx["baselineScript"]
    out["fixtureProbe"] = ctx.get("fixtureProbe")
    return out


def context_from_run(run):
    c = dict(run["context"])
    c["policy"] = load_policy(c["policyPath"])
    return c


def public_plan(plan):
    return plan


def build_current_core(ctx, plan, fresh_record):
    full = bool(plan["fullReprovision"])
    baseline_roots = [] if full else list(plan.get("protectedBaselineRoots", plan.get("baseline", {}).get("roots", [])))
    # 若有效复用分支，当前工具必须仍然健康且基线仍有效；否则计划过期。
    current_tools = fresh_record.get("tools", {})
    current_baseline = fresh_record.get("baseline", {})
    wipe = build_wipe_plan(ctx, baseline_roots)
    return {
        "planFormat": 1,
        "scriptVersion": SCRIPT_VERSION,
        "home": ctx["home"],
        "fullReprovision": full,
        "baselineRoots": baseline_roots,
        "deleteTargets": [{"path": t["path"], "kind": t.get("kind")} for t in wipe["deleteTargets"]],
        "protected": [{"path": t["path"], "kind": t.get("kind")} for t in wipe["protected"]],
        "sensitiveChecks": wipe["sensitiveChecks"],
        "bundleFingerprint": fresh_record["bundle"]["fingerprint"],
        "layoutSha256": fresh_record["layout"]["sha256"],
        "baselineManifestSha256": None if full else current_baseline.get("manifestSha256"),
        "policyVersion": ctx["policyVersion"],
        "reinstallMode": ctx["reinstallMode"],
        "toolsState": {k: current_tools.get(k) for k in ("allPresent", "managed", "missing", "blockers")},
    }, wipe, fresh_record


def validate_plan_for_apply(ctx, plan_record, plan_id):
    plan = plan_record.get("plan")
    core = plan_record.get("core")
    nonce = plan_record.get("nonce")
    if (not isinstance(plan, dict) or not isinstance(core, dict) or not isinstance(nonce, str)
            or len(nonce) != 32
            or plan_record.get("coreHash") != canonical_hash(core)
            or canonical_hash({"core": core, "nonce": nonce}) != plan_id):
        raise PD.ValidationError("plan integrity check failed (plan file modified)")
    if core.get("home") != ctx["home"] or core.get("policyVersion") != ctx["policyVersion"]:
        raise PD.ValidationError("plan context mismatch")
    pctx = plan.get("context", {})
    for key in ("home", "bundle", "layout", "baselineStore", "stateDir", "assistantDir", "reinstallHelper", "layout"):
        if pctx.get(key) != ctx.get(key):
            raise PD.ValidationError("plan context mismatch: " + key)
    fresh = run_detection(ctx, write=False)
    current_core, wipe, record = build_current_core(ctx, plan, fresh["record"])
    if canonical_hash(current_core) != plan_record.get("coreHash"):
        raise PD.ValidationError("plan is stale (state changed since plan; run plan again)")
    return plan, fresh, wipe, record


def write_run(ctx, run):
    run["updatedAt"] = now_iso()
    path = Path(ctx["stateDir"]) / "runs" / run["runId"] / "run.json"
    PD.write_json_private(path, run, 0o600)
    return path


def load_run(state_dir, run_id=None):
    runs = Path(state_dir) / "runs"
    if run_id:
        p = runs / run_id / "run.json"
        if not p.is_file():
            raise PD.ValidationError("run not found: " + str(run_id))
        return load_json(p)
    if not runs.is_dir():
        return None
    candidates = sorted(runs.glob("*/run.json"), key=lambda p: p.stat().st_mtime, reverse=True)
    return load_json(candidates[0]) if candidates else None


def stage_start(run, name):
    st = run["stages"][name]
    st["status"] = "running"
    st["startedAt"] = now_iso()
    st["finishedAt"] = None
    st["errorCode"] = None
    st["blockers"] = []


def stage_end(run, name, status, error_code=None, counts=None, blockers=None, audit=True):
    st = run["stages"][name]
    st["status"] = status
    st["errorCode"] = error_code
    st["finishedAt"] = now_iso()
    if counts is not None:
        st["counts"] = counts
    if blockers is not None:
        st["blockers"] = list(blockers)
    if audit:
        try:
            append_audit(run["context"]["stateDir"], {
                "ts": now_iso(), "event": "stage." + status, "runId": run["runId"],
                "stage": name, "status": status, "errorCode": error_code,
                "counts": st.get("counts") or {}, "blockers": st.get("blockers") or [],
                "scriptVersion": SCRIPT_VERSION,
            })
        except Exception:
            pass


def run_passed(run):
    return run.get("status") == "passed" and all(
        run["stages"][n]["status"] in ("succeeded", "skipped") for n in STAGE_ORDER)


def summarize_run(run, command):
    return {
        "ok": run.get("ok", run.get("status") in ("passed", "awaiting-configuration")),
        "passed": run.get("status") == "passed",
        "command": command,
        "runId": run["runId"],
        "planId": run["planId"],
        "scriptVersion": SCRIPT_VERSION,
        "status": run["status"],
        "dryRun": False,
        "fullReprovision": run.get("fullReprovision"),
        "awaitingConfiguration": run["status"] == "awaiting-configuration",
        "needsConfiguration": run["status"] == "awaiting-configuration",
        "credentialStatusFile": run["context"].get("credentialStatusFile"),
        "stages": run["stages"],
        "counts": {k: (v.get("counts") or {}) for k, v in run["stages"].items()},
        "blockers": run.get("blockers", []),
        "failures": run.get("failures", []),
        "stateDir": run["context"]["stateDir"],
        "auditFile": str(Path(run["context"]["stateDir"]) / "audit" / "factory-reset.jsonl"),
        "detectionRecord": str(Path(run["context"]["stateDir"]) / "detection" / "provision.json"),
    }


QUIESCE_PROTECTED = ("CATHE RENTAL", "RentConsole", "factory-adminctl", "rent-agent.sh",
                     "factory-admin", "osascript", "loginwindow", "WindowServer")
QUIESCE_PATTERNS = ("/Applications/", "Safari", "Google Chrome", "Chromium", "Microsoft Edge", "Firefox",
                    "Brave Browser", "Arc.app", "Opera", "Vivaldi", "DeepSeek", "Antigravity",
                    "/.dsh/", "/.codex/", "/.claude/", "/.gemini/", "/.agents/", "ChatGPT", "Claude", "Codex",
                    "dsh-runtimes", "DSH")


def select_quiesce_targets(ps_text, uid):
    """Pick tenant-owned app/browser/AI-tool processes to stop before wipe.
    Never selects root processes, the assistant GUI/control layer, or launchd/system UI."""
    out = []
    for line in (ps_text or "").splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) < 3:
            continue
        try:
            puid, pid = int(parts[0]), int(parts[1])
        except ValueError:
            continue
        cmd = parts[2].strip()
        if puid != int(uid) or pid <= 1 or pid == os.getpid():
            continue
        if any(m in cmd for m in QUIESCE_PROTECTED):
            continue
        if not any(p in cmd for p in QUIESCE_PATTERNS):
            continue
        name = os.path.basename(cmd.split(" ", 1)[0]) or cmd[:40]
        out.append({"pid": pid, "name": name})
    return out


def quiesce_tenant_processes(ctx):
    """Real stop of tenant apps/browsers/AI tools (SIGTERM then SIGKILL); reports failures."""
    if ctx.get("testFixture"):
        return {"ok": True, "skipped": "test-fixture", "stopped": [], "failures": []}
    home = Path(ctx["home"])
    try:
        uid = os.stat(str(home)).st_uid
        r = subprocess.run(["/bin/ps", "-axo", "uid=,pid=,command="], capture_output=True, text=True, timeout=20)
        if r.returncode != 0:
            return {"ok": False, "skipped": None, "stopped": [], "failures": ["process-inspection-failed"]}
        targets = select_quiesce_targets(r.stdout, uid)
        stopped = []
        for t in targets:
            try:
                os.kill(t["pid"], signal.SIGTERM)
                stopped.append(t["name"])
            except ProcessLookupError:
                stopped.append(t["name"])
            except OSError:
                pass
        deadline = time.time() + 6
        remaining = targets
        while remaining and time.time() < deadline:
            time.sleep(0.25)
            alive = []
            for t in remaining:
                try:
                    os.kill(t["pid"], 0)
                    alive.append(t)
                except ProcessLookupError:
                    pass
                except OSError:
                    alive.append(t)
            remaining = alive
        for t in remaining:
            try:
                os.kill(t["pid"], signal.SIGKILL)
            except OSError:
                pass
        if remaining:
            time.sleep(0.5)
        failures = []
        for t in remaining:
            try:
                os.kill(t["pid"], 0)
                failures.append("process-still-running:" + t["name"])
            except ProcessLookupError:
                pass
            except OSError:
                failures.append("process-still-running:" + t["name"])
        return {"ok": not failures, "skipped": None, "stopped": sorted(set(stopped)), "failures": failures}
    except Exception as exc:
        return {"ok": False, "skipped": None, "stopped": [], "failures": ["process-quiesce-error:" + type(exc).__name__]}


def tcc_fda_probe(ctx):
    """Actual access probe: create+delete a tiny probe in TCC-protected dirs; optionally open cookies
    file handle (never read content). Failures are real permission errors, not hardcoded blockers."""
    if ctx.get("testFixture"):
        return {"ok": True, "skipped": "test-fixture", "probes": 0, "failures": []}
    home = Path(ctx["home"])
    rels = ["Library/Containers/com.apple.Safari/Data/Library", "Library/Containers/com.apple.Safari/Data/Library/Cookies",
            "Library/Cookies", "Library/Safari", "Library/Preferences", "Library/Application Support",
            "Library/Keychains"]
    probes = 0
    failures = []
    for rel in rels:
        d = home / rel
        try:
            st = os.lstat(str(d))
        except FileNotFoundError:
            continue
        except OSError as exc:
            failures.append("tcc-fda-stat-error:" + rel + ":" + str(exc.errno))
            continue
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            continue
        probe = d / (".rent-agent-tcc-probe-" + secrets.token_hex(6))
        fd = None
        try:
            fd = os.open(str(probe), os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
            os.write(fd, b"probe")
            os.close(fd); fd = None
            os.unlink(str(probe))
            probes += 1
        except PermissionError:
            failures.append("tcc-fda-write-denied:" + rel)
        except OSError as exc:
            failures.append("tcc-fda-probe-error:" + rel + ":" + str(exc.errno))
        finally:
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
            try:
                if os.path.lexists(str(probe)):
                    os.unlink(str(probe))
            except OSError:
                pass
    cookies = home / "Library" / "Containers" / "com.apple.Safari" / "Data" / "Library" / "Cookies" / "Cookies.binarycookies"
    if cookies.exists() or cookies.is_symlink():
        try:
            fd = os.open(str(cookies), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
            os.close(fd)
            probes += 1
        except OSError as exc:
            failures.append("tcc-fda-cookie-open-denied:" + str(exc.errno))
    return {"ok": not failures, "skipped": None, "probes": probes, "failures": failures}


def _outside_rm(path):
    st = os.lstat(str(path))
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        os.unlink(str(path))
        return
    with os.scandir(str(path)) as it:
        for ent in it:
            _outside_rm(Path(ent.path))
    os.rmdir(str(path))


def cleanup_outside_home(ctx):
    """Best-effort, ownership-scoped cleanup of tenant leftovers outside HOME:
    /Users/Shared + /private/tmp entries owned by tenant uid, tenant temp under /var/folders,
    external /Volumes/*/.Trashes/<uid>. Errors are reported (never silently ignored)."""
    test = bool(ctx.get("testFixture"))
    home = Path(ctx["home"])
    prefix = Path(ctx["systemPrefix"]) if test else Path("/")
    uid = os.stat(str(home)).st_uid
    removed = []
    errors = []
    roots = [("shared", prefix / "Users" / "Shared"), ("tmp", prefix / "tmp")]
    if not test:
        for vol in sorted(Path("/Volumes").glob("*")):
            roots.append(("trash", vol / ".Trashes" / str(uid)))
        for tdir in sorted(Path("/var/folders").glob("*/*/T")):
            try:
                if os.lstat(str(tdir)).st_uid == uid:
                    roots.append(("var-temp", tdir))
            except OSError:
                pass
    for label, root in roots:
        try:
            if not root.exists() or root.is_symlink() or not root.is_dir():
                continue
            for ent in list(os.scandir(str(root))):
                try:
                    st = os.lstat(ent.path)
                    if not test and st.st_uid != uid:
                        continue
                    _outside_rm(Path(ent.path))
                    removed.append(label + ":" + ent.name)
                except OSError as exc:
                    errors.append("outside-cleanup-failed:" + label + ":" + ent.name + ":" + str(exc.errno))
        except OSError as exc:
            errors.append("outside-cleanup-scan-failed:" + label + ":" + str(exc.errno))
    return {"ok": not errors, "removed": removed, "errors": errors}


def execute_run(ctx, run, wipe_plan, plan):
    state_dir = Path(ctx["stateDir"])
    run_id = run["runId"]
    full = run["fullReprovision"]
    # detection 已在 plan/validate 时完成
    run["stages"]["detection"]["status"] = "succeeded"
    run["stages"]["detection"]["finishedAt"] = run["stages"]["detection"].get("finishedAt") or now_iso()
    write_run(ctx, run)

    def fail(name, code, blockers, counts=None):
        stage_end(run, name, "failed", code, counts or {}, blockers or [], audit=True)
        for later in STAGE_ORDER[STAGE_ORDER.index(name) + 1:]:
            if run["stages"][later]["status"] in ("pending", "running"):
                run["stages"][later]["status"] = "blocked"
                run["stages"][later]["errorCode"] = "previous-stage-failed"
                run["stages"][later]["blockers"] = list(blockers or [])
        run["status"] = "failed"
        run["passed"] = False
        run["ok"] = False
        run["blockers"] = list(blockers or [])
        run["failures"] = list(blockers or [])
        try:
            append_audit(state_dir, {"ts": now_iso(), "event": "run.failed", "runId": run_id, "stage": name,
                                     "errorCode": code, "blockers": run["blockers"], "scriptVersion": SCRIPT_VERSION})
            run["stages"]["report"]["status"] = "succeeded"
            run["stages"]["report"]["finishedAt"] = now_iso()
        except Exception:
            pass
        write_run(ctx, run)
        return run

    # 完整重装分支：先确认管理员授权，再开始 wipe（失败时一个用户文件都不删，也不会假装重装）。
    if full and not run.get("adminChecked"):
        admin_ok, admin_reason = admin_check(ctx)
        if not admin_ok:
            return fail("wipe", "ADMIN_AUTHORIZATION_REQUIRED",
                        ["admin-authorization-required:" + admin_reason], {"deleted": 0})
        run["adminChecked"] = True
        write_run(ctx, run)

    # ---- wipe ----
    if run["stages"]["wipe"]["status"] in ("pending", "failed", "running"):
        stage_start(run, "wipe")
        write_run(ctx, run)
        # 真实前置（不再用硬编码 not-implemented blocker）：先停租客的 Safari/浏览器/AI 工具等进程，
        # 再用实际建/删探针探测 TCC/FDA 权限；只有真实失败才阻断。
        pre = run.get("wipePreflight")
        if pre is None:
            q = quiesce_tenant_processes(ctx)
            t = tcc_fda_probe(ctx)
            pre = {"quiesce": q, "tcc": t}
            run["wipePreflight"] = pre
            write_run(ctx, run)
            try:
                append_audit(state_dir, {"ts": now_iso(), "event": "wipe.preflight", "runId": run_id,
                                         "quiesceOk": q.get("ok"), "stopped": q.get("stopped", []),
                                         "quiesceFailures": q.get("failures", []), "tccOk": t.get("ok"),
                                         "tccProbes": t.get("probes"), "tccFailures": t.get("failures", []),
                                         "scriptVersion": SCRIPT_VERSION})
            except Exception:
                pass
            pf = []
            pf.extend("process-quiesce:" + x for x in (q.get("failures") or []))
            pf.extend("tcc-fda:" + x for x in (t.get("failures") or []))
            if pf:
                return fail("wipe", "PREFLIGHT_FAILED", pf,
                            {"deleted": 0, "probes": t.get("probes", 0), "stopped": len(q.get("stopped", []))})
        if not full:
            ok, data, err = reconcile_baseline(ctx)
            if not ok:
                return fail("wipe", "BASELINE_RECONCILE_FAILED", ["baseline-reconcile-failed"], {})
        deleted, failures, blockers = apply_wipe(ctx, wipe_plan)
        outside = cleanup_outside_home(ctx)
        if outside.get("errors"):
            failures = list(failures) + list(outside["errors"])
        counts = {"deleted": len(deleted), "planned": len(wipe_plan["deleteTargets"]),
                  "outsideRemoved": len(outside.get("removed", [])),
                  "residuals": len([f for f in failures if f.startswith("residual:") or f.startswith("sensitive-") or f.startswith("keychains-") or f.startswith("safari-")])}
        if failures:
            return fail("wipe", "WIPE_INCOMPLETE", blockers or failures, counts)
        stage_end(run, "wipe", "succeeded", None, counts, [])
        write_run(ctx, run)

    # ---- uninstall ----
    if full and run["stages"]["uninstall"]["status"] in ("pending", "failed", "running"):
        stage_start(run, "uninstall")
        write_run(ctx, run)
        res = helper_apply(ctx, "uninstall", run_id, timeout=1800)
        counts = {"removed": len(res.get("removed", [])), "commands": len(res.get("commands", []))}
        if not res["ok"]:
            return fail("uninstall", "UNINSTALL_FAILED", res.get("blockers") or res.get("failures") or ["uninstall-failed"], counts)
        stage_end(run, "uninstall", "succeeded", None, counts, [])
        write_run(ctx, run)
    elif not full:
        run["stages"]["uninstall"]["status"] = "skipped"

    # ---- reinstall ----
    if full and run["stages"]["reinstall"]["status"] in ("pending", "failed", "running"):
        stage_start(run, "reinstall")
        write_run(ctx, run)
        res = helper_apply(ctx, "reinstall", run_id, timeout=3600)
        counts = {"installed": len(res.get("installed", [])), "commands": len(res.get("commands", []))}
        if not res["ok"]:
            return fail("reinstall", "REINSTALL_FAILED", res.get("blockers") or res.get("failures") or ["reinstall-failed"], counts)
        stage_end(run, "reinstall", "succeeded", None, counts, [])
        write_run(ctx, run)
    elif not full:
        run["stages"]["reinstall"]["status"] = "skipped"

    # ---- verify (baseline + fresh detection) ----
    if run["stages"]["verify"]["status"] in ("pending", "failed", "running"):
        stage_start(run, "verify")
        write_run(ctx, run)
        baseline_recorded = None
        if full:
            # 先归档旧基线（若有），再从清理/重装后的根重新 record（root-owned / fixture user-owned）。
            ok, arch = archive_baseline(ctx, run_id)
            if not ok:
                return fail("verify", "BASELINE_ARCHIVE_FAILED", [str(arch)], {})
            roots = plan["baseline"]["roots"]
            if not roots:
                return fail("verify", "BASELINE_ROOTS_EMPTY", ["baseline-roots-empty"], {})
            ok, data, err = record_baseline(ctx, run_id, roots)
            if not ok:
                return fail("verify", "BASELINE_RECORD_FAILED", ["baseline-record-failed:" + str((data or {}).get("error") or err or "unknown")], {})
            baseline_recorded = str(Path(ctx["baselineStore"]) / "manifest.json")
        # 重新探测（写正式检测记录）；通过条件：healthy+managed+layout ready+baseline valid+无 missing/blockers。
        det = run_detection(ctx, write=True)
        rec = det["record"]
        failures = []
        if rec.get("result") != "passed":
            failures.extend(["detection:" + str(x) for x in (rec.get("missing") or [])])
            failures.extend(["blocked:" + str(x) for x in (rec.get("blockers") or [])])
        if not failures:
            post_paths = [x.split("=", 1)[1] if isinstance(x, str) and "=" in x else x
                          for x in plan["baseline"].get("roots", [])]
            post_plan = post_reinstall_verify_plan(wipe_plan, post_paths, ctx["home"])
            vf, vb = verify_wipe(Path(ctx["home"]), post_plan)
            failures.extend(vf)
        if failures:
            return fail("verify", "VERIFY_FAILED", failures, {"missing": len(rec.get("missing", [])),
                                                              "blockers": len(rec.get("blockers", []))})
        stage_end(run, "verify", "succeeded", None,
                  {"detection": "passed", "baselineRecorded": bool(baseline_recorded),
                   "baselineReused": not full, "cookieFiles": 0}, [])
        write_run(ctx, run)

    # ---- configure: 等待 GUI 安全输入 ----
    cfg = run["stages"]["configure"]
    if cfg["status"] not in ("succeeded",):
        cfg["status"] = "awaiting-secure-input"
        cfg["errorCode"] = "AWAITING_SECURE_INPUT"
        cfg["startedAt"] = cfg.get("startedAt") or now_iso()
        cfg["finishedAt"] = None
        cfg["blockers"] = ["awaiting-secure-input"]
        cfg["counts"] = {}
        cfg["detail"] = {"helper": ctx["credentialsHelper"], "statusFile": ctx["credentialStatusFile"],
                         "runId": run_id,
                         "note": "旧 rent-agent.env 已在 wipe 中删除；GUI 必须通过 factory-credentials.py 从 stdin 收集新凭据并触发一次上报，再调用 factory-reset.py finalize。"}
        run["status"] = "awaiting-configuration"
        run["passed"] = False
        run["ok"] = True
        run["awaitingConfiguration"] = True
        run["blockers"] = ["awaiting-secure-input"]
        run["failures"] = []
        try:
            append_audit(state_dir, {"ts": now_iso(), "event": "run.awaiting_configuration", "runId": run_id,
                                     "status": "awaiting-configuration", "scriptVersion": SCRIPT_VERSION})
            run["stages"]["report"]["status"] = "succeeded"
            run["stages"]["report"]["finishedAt"] = now_iso()
            run["stages"]["report"]["counts"] = {"audit": "appended"}
        except Exception:
            pass
        write_run(ctx, run)
    return run


# ---------------- commands ----------------

def cmd_plan(args):
    ctx = build_context(args)
    plan = make_plan(ctx)
    print(json.dumps(plan, ensure_ascii=False))
    return 0


def cmd_apply(args):
    ctx = build_context(args)
    if not getattr(args, "confirm_from_zero", False):
        raise PD.ValidationError("real from-zero apply requires --confirm-from-zero after explicit user confirmation")
    state_dir = Path(ctx["stateDir"])
    plans_dir = state_dir / "plans"
    plan_file = plans_dir / (args.plan_id + ".json")
    if not plan_file.is_file():
        raise PD.ValidationError("unknown planId; run plan first")
    plan_record = load_json(plan_file)
    plan, fresh, wipe_plan, record = validate_plan_for_apply(ctx, plan_record, args.plan_id)
    if not plan.get("canApply"):
        print(json.dumps({"ok": False, "command": "apply", "passed": False, "planId": args.plan_id,
                          "blockers": plan.get("blockers", []), "stages": plan.get("stages", {}),
                          "reason": "plan has blockers; nothing changed"}, ensure_ascii=False))
        return 1
    lock = acquire_lock(state_dir)
    try:
        run_id = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()) + "-" + secrets.token_hex(4)
        run = {"runId": run_id, "planId": args.plan_id, "createdAt": now_iso(), "updatedAt": now_iso(),
                "status": "running", "passed": False, "ok": False, "fullReprovision": plan["fullReprovision"],
               "context": plan["context"], "stages": initial_stages(plan["fullReprovision"]),
               "blockers": [], "failures": [],
               "baselineRoots": plan["baseline"]["roots"],
               "wipe": wipe_plan, "planCore": plan_record["core"],
               "plan": {"baseline": plan["baseline"], "fullReprovision": plan["fullReprovision"]}}
        # detection stage: plan 已成功完成检测；记录本轮 hash。
        run["stages"]["detection"]["counts"] = {"result": record.get("result"), "recordHash": record.get("recordHash")}
        ensure_dirs = state_dir / "runs" / run_id
        ensure_dirs.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(str(ensure_dirs), 0o700)
        except OSError:
            pass
        write_run(ctx, run)
        append_audit(state_dir, {"ts": now_iso(), "event": "run.started", "runId": run_id, "planId": args.plan_id,
                                 "status": "running", "fullReprovision": plan["fullReprovision"],
                                 "scriptVersion": SCRIPT_VERSION})
        run = execute_run(ctx, run, wipe_plan, plan)
        out = summarize_run(run, "apply")
        out["reason"] = "awaiting-secure-input" if run["status"] == "awaiting-configuration" else run.get("status")
        print(json.dumps(out, ensure_ascii=False))
        return 0 if run["status"] == "awaiting-configuration" else 1
    finally:
        release_lock(lock)


def cmd_resume(args):
    if not getattr(args, "confirm_from_zero", False):
        raise PD.ValidationError("resume requires --confirm-from-zero")
    if os.name == "posix" and hasattr(os, "geteuid") and os.geteuid() != 0 and not getattr(args, "test_fixture", False):
        raise PD.ValidationError("resume requires trusted root/admin context (root-owned code/state); no root helper/IPC is installed")
    state_dir = Path(args.state_dir or (Path.home() / ".rent-agent" / "factory"))
    lock = acquire_lock(state_dir)
    try:
        run = load_run(state_dir, args.run_id)
        if run is None:
            raise PD.ValidationError("run not found")
        if run.get("status") == "passed":
            print(json.dumps(summarize_run(run, "resume"), ensure_ascii=False))
            return 0
        ctx = context_from_run(run)
        if args.test_fixture:
            ctx["testFixture"] = True
        saved_plan = run.get("plan", {})
        core = canonical_hash(run.get("planCore") or {}) if run.get("planCore") else None
        # resume 不要求当前状态与旧 plan hash 相等（之前阶段可能已删除文件）；使用持久化目标继续。
        plan = {"fullReprovision": run["fullReprovision"],
                "baseline": saved_plan.get("baseline", {"roots": run.get("baselineRoots", [])})}
        wipe_plan = run.get("wipe")
        if not wipe_plan:
            raise PD.ValidationError("run has no persisted wipe plan; cannot resume safely")
        # 已完成阶段跳过；失败阶段及后续重新尝试。configure 若已成功则只需 finalize。
        if run["stages"]["configure"]["status"] == "succeeded":
            return _finalize_run(state_dir, run, args.credential_status)
        for n in STAGE_ORDER:
            if run["stages"][n]["status"] not in ("succeeded", "skipped"):
                run["stages"][n]["status"] = "pending"
                run["stages"][n]["errorCode"] = None
                run["stages"][n]["blockers"] = []
                run["stages"][n]["finishedAt"] = None
        run["status"] = "running"
        run["passed"] = False
        write_run(ctx, run)
        append_audit(state_dir, {"ts": now_iso(), "event": "run.resumed", "runId": run["runId"],
                                 "scriptVersion": SCRIPT_VERSION})
        run = execute_run(ctx, run, wipe_plan, plan)
        out = summarize_run(run, "resume")
        print(json.dumps(out, ensure_ascii=False))
        return 0 if run["status"] == "awaiting-configuration" else 1
    finally:
        release_lock(lock)


def _finalize_run(state_dir, run, credential_status=None):
    state_dir = Path(state_dir)
    ctx = context_from_run(run)
    status_file = Path(credential_status or run["context"].get("credentialStatusFile") or (state_dir / "credentials-status.json"))
    cfg = run["stages"]["configure"]
    started = cfg.get("startedAt")
    problems = []
    data = None
    home_path = Path(run["context"]["home"])
    try:
        home_uid = os.stat(str(home_path)).st_uid
    except OSError:
        home_uid = None
    test_fixture = bool(run["context"].get("testFixture"))
    try:
        st_status = os.lstat(str(status_file))
        if stat.S_ISLNK(st_status.st_mode) or not stat.S_ISREG(st_status.st_mode):
            problems.append("credential-status-missing")
        else:
            # root 侧安全读取校验：状态文件必须在固定租客 home 路径下，属主为租客且不可被组/其他读写。
            if os.name == "posix" and not test_fixture:
                if home_uid is None or st_status.st_uid != home_uid:
                    problems.append("credential-status-not-tenant-owned")
                if st_status.st_mode & 0o077:
                    problems.append("credential-status-permissions-too-open")
            try:
                data = load_json(status_file)
            except Exception:
                problems.append("credential-status-invalid-json")
    except FileNotFoundError:
        problems.append("credential-status-missing")
    except OSError:
        problems.append("credential-status-unreadable")
    if isinstance(data, dict):
        if data.get("schemaVersion") != 1:
            problems.append("credential-status-schema")
        if data.get("ok") is not True or data.get("configured") is not True or data.get("verified") is not True or data.get("tokenAccepted") is not True:
            problems.append("credential-not-configured-verified-tokenAccepted")
        if data.get("runId") != run["runId"]:
            problems.append("credential-status-run-mismatch")
        try:
            ts = PD.parse_iso(data.get("timestamp"))
            start_dt = PD.parse_iso(started)
            if ts < start_dt.replace(microsecond=0) - PD.timedelta(seconds=2):
                problems.append("credential-status-too-old")
        except Exception:
            problems.append("credential-status-timestamp-invalid")
    # 不读取 token 值；只检查 env 文件存在与权限（生产）。
    env_file = Path(run["context"]["home"]) / ".rent-agent" / "rent-agent.env"
    try:
        st = os.lstat(str(env_file))
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            problems.append("rent-agent-env-not-regular")
        elif os.name == "posix":
            if st.st_mode & 0o077:
                problems.append("rent-agent-env-permissions-too-open")
            if not test_fixture and (home_uid is None or st.st_uid != home_uid):
                problems.append("rent-agent-env-not-tenant-owned")
    except OSError:
        problems.append("rent-agent-env-missing")
    if problems:
        cfg["status"] = "failed"
        cfg["errorCode"] = "CONFIGURE_NOT_VERIFIED"
        cfg["finishedAt"] = now_iso()
        cfg["blockers"] = problems
        run["status"] = "failed"
        run["ok"] = False
        run["passed"] = False
        run["blockers"] = problems
        run["failures"] = problems
        try:
            append_audit(state_dir, {"ts": now_iso(), "event": "finalize.failed", "runId": run["runId"],
                                     "stage": "configure", "errorCode": "CONFIGURE_NOT_VERIFIED",
                                     "blockers": problems, "scriptVersion": SCRIPT_VERSION})
            run["stages"]["report"]["status"] = "succeeded"
            run["stages"]["report"]["finishedAt"] = now_iso()
        except Exception:
            pass
        write_run(ctx, run)
        print(json.dumps(summarize_run(run, "finalize"), ensure_ascii=False))
        return 1
    cfg["status"] = "succeeded"
    cfg["errorCode"] = None
    cfg["finishedAt"] = now_iso()
    cfg["blockers"] = []
    cfg["counts"] = {"configured": True, "verified": True, "tokenAccepted": True, "reportCheck": "passed"}
    all_stages_ok = all(run["stages"][n]["status"] in ("succeeded", "skipped") for n in STAGE_ORDER)
    run["passed"] = bool(all_stages_ok)
    run["ok"] = run["passed"]
    run["status"] = "passed" if run["passed"] else "failed"
    run["awaitingConfiguration"] = False
    run["blockers"] = []
    run["failures"] = []
    try:
        append_audit(state_dir, {"ts": now_iso(), "event": "run.completed" if run["passed"] else "run.incomplete",
                                 "runId": run["runId"], "status": run["status"], "passed": run["passed"],
                                 "scriptVersion": SCRIPT_VERSION})
        run["stages"]["report"]["status"] = "succeeded"
        run["stages"]["report"]["finishedAt"] = now_iso()
    except Exception:
        pass
    write_run(ctx, run)
    print(json.dumps(summarize_run(run, "finalize"), ensure_ascii=False))
    return 0 if run["passed"] else 1


def cmd_finalize(args):
    if os.name == "posix" and hasattr(os, "geteuid") and os.geteuid() != 0 and not getattr(args, "test_fixture", False):
        raise PD.ValidationError("finalize requires trusted root/admin context (root-owned code/state); no root helper/IPC is installed")
    state_dir = Path(args.state_dir or (Path.home() / ".rent-agent" / "factory"))
    lock = acquire_lock(state_dir)
    try:
        run = load_run(state_dir, args.run_id)
        if run is None:
            raise PD.ValidationError("run not found")
        if run["stages"]["configure"]["status"] == "succeeded" and run["status"] == "passed":
            print(json.dumps(summarize_run(run, "finalize"), ensure_ascii=False))
            return 0
        if run["status"] != "awaiting-configuration" and run["stages"]["configure"]["status"] != "awaiting-secure-input":
            raise PD.ValidationError("run is not awaiting secure input")
        return _finalize_run(state_dir, run, args.credential_status)
    finally:
        release_lock(lock)


def cmd_status(args):
    state_dir = Path(args.state_dir or (Path.home() / ".rent-agent" / "factory"))
    run = load_run(state_dir, args.run_id)
    detection = PD.load_record(state_dir)
    if run is None:
        print(json.dumps({"ok": True, "command": "status", "run": None,
                          "detection": {"exists": detection is not None,
                                        "result": (detection or {}).get("result"),
                                        "recordHash": (detection or {}).get("recordHash")}}, ensure_ascii=False))
        return 0
    out = summarize_run(run, "status")
    out["detection"] = {"exists": detection is not None, "result": (detection or {}).get("result"),
                        "recordHash": (detection or {}).get("recordHash")}
    print(json.dumps(out, ensure_ascii=False))
    return 0


def add_common_context_args(p):
    p.add_argument("--home", required=True)
    p.add_argument("--bundle", required=True)
    p.add_argument("--layout", default=str(HERE / "extension-layouts.catalog.json"))
    p.add_argument("--baseline-store", default=None)
    p.add_argument("--assistant-dir", default=str(HERE))
    p.add_argument("--state-dir", default=None)
    p.add_argument("--policy", default=str(HERE / "factory-reset-policy.json"))
    p.add_argument("--reinstall-helper", default=str(HERE / "factory-reinstall.py"))
    p.add_argument("--reinstall-admin-helper", default=None, help="root-owned helper for factory-reinstall.py admin actions (future root helper)")
    p.add_argument("--credentials-helper", default=str(HERE / "factory-credentials.py"))
    p.add_argument("--credential-status", default=None)
    p.add_argument("--account", default="rent")
    p.add_argument("--reinstall-mode", choices=["auto", "always"], default="auto")
    p.add_argument("--force-reinstall", action="store_true")
    p.add_argument("--fixture-probe", default=None)
    p.add_argument("--test-fixture", action="store_true")
    p.add_argument("--system-prefix", default=None)


def main():
    parser = argparse.ArgumentParser(description="From zero 租客机重置编排（默认 plan，不删任何东西）")
    sub = parser.add_subparsers(dest="command", required=True)
    p_plan = sub.add_parser("plan")
    add_common_context_args(p_plan)
    p_apply = sub.add_parser("apply")
    add_common_context_args(p_apply)
    p_apply.add_argument("--plan-id", required=True)
    p_apply.add_argument("--confirm-from-zero", action="store_true")
    p_resume = sub.add_parser("resume")
    p_resume.add_argument("--run-id", required=True)
    p_resume.add_argument("--state-dir", default=None)
    p_resume.add_argument("--confirm-from-zero", action="store_true")
    p_resume.add_argument("--credential-status", default=None)
    p_resume.add_argument("--test-fixture", action="store_true")
    p_final = sub.add_parser("finalize")
    p_final.add_argument("--run-id", required=True)
    p_final.add_argument("--state-dir", default=None)
    p_final.add_argument("--credential-status", default=None)
    p_final.add_argument("--test-fixture", action="store_true")
    p_status = sub.add_parser("status")
    p_status.add_argument("--state-dir", default=None)
    p_status.add_argument("--run-id", default=None)
    args = parser.parse_args()
    try:
        if args.command == "plan":
            code = cmd_plan(args)
        elif args.command == "apply":
            code = cmd_apply(args)
        elif args.command == "resume":
            code = cmd_resume(args)
        elif args.command == "finalize":
            code = cmd_finalize(args)
        else:
            code = cmd_status(args)
        raise SystemExit(code)
    except PD.ValidationError as exc:
        die(str(exc), 2)
    except SystemExit:
        raise
    except Exception as exc:
        die("unexpected failure: " + type(exc).__name__ + ": " + str(exc), 2)


if __name__ == "__main__":
    main()
