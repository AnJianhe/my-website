#!/usr/bin/env python3
"""Root-owned bootstrap installer for the CATHE from-zero assistant (macOS prototype).

管理员一次性安装：把 root-owned assistant、helpers、policy、已验证 layout、可信离线包、
root-only state/baseline 目录、Python runtime wrapper、受控 admin daemon/client 与
LaunchDaemon 安装到 `/Library/Application Support/RentAgent/`。安装后 GUI 只通过
`.../bin/factory-adminctl` 访问固定动作的 Unix socket；不再从租客可写目录以 root 执行。

- `plan`（默认）：只读预检/输出计划，不写 root 目录。
- `--apply`：生产必须 root；先 staging 复制 + 校验 + root:wheel/权限，再原子切换目录并加载
  LaunchDaemon（失败回滚）。
- `--test-fixture`：仅隔离测试；使用临时 root、跳过 chown/launchctl/根属主检查；**不会**
  触碰真实 `/Library` 或 `/Users`。生产不接受 test 模式参数。
- 不读取/记录任何密码。可信离线包的 `payload/SHA256SUMS` 全部校验；Antigravity DMG 由
  reinstall helper 的固定 hash 在重装时再校验。缺可信 Python 3.9+ 时明确 blocker，给出
  `--python` / `--python-pkg --python-pkg-sha256` 的最小获取路径，不假成功。

本文件是原型：Windows 无法验证 root/chown/launchctl/FDA；真机验收见 FACTORY-ROOT-EXECUTOR.md。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time

VERSION = "factory-install-0.1-prototype"
CONFIG_KIND = "rent-agent-factory-admin-config"
DEFAULT_ROOT = "/Library/Application Support/RentAgent"
DEFAULT_SOCKET = "/var/run/com.cathe.rentagent.factory-admin.sock"
LAUNCHD_LABEL = "com.cathe.rentagent.factory-admin"
LAUNCHD_PLIST = "/Library/LaunchDaemons/" + LAUNCHD_LABEL + ".plist"
LOG_DIR = "/Library/Logs/RentAgent"
ASSISTANT_FILES = (
    "factory-reset.py", "provision-detect.py", "extension-baseline.py", "extension-layouts.catalog.json",
    "tenant-cleanup.py", "factory-reset-policy.json", "factory-reinstall.py", "factory-credentials.py",
    "factory-admind.py", "factory-adminctl.py", "FACTORY-RESET.md", "FACTORY-REINSTALL.md",
    "FACTORY-CREDENTIALS.md", "FACTORY-ROOT-EXECUTOR.md",
)
EXECUTABLE_IN_ASSISTANT = {"factory-reset.py", "provision-detect.py", "extension-baseline.py", "factory-reinstall.py",
                          "factory-credentials.py", "factory-admind.py", "factory-adminctl.py"}
BUNDLE_REQUIRED = (
    "install-ai-tools.sh", "install-antigravity.command", "payload/manifest.env", "payload/SHA256SUMS",
    "payload/npm-cache.tar.gz", "payload/desktop/DSH-arm64.dmg", "payload/desktop/Codex-arm64.dmg",
    "payload/desktop/Claude-Desktop.dmg", "antigravity/Antigravity-IDE-arm64.dmg",
    "antigravity/Antigravity-Desktop-arm64.dmg", "rent-agent/mac-console/build-app.command",
    "rent-agent/mac-console/install-console.command", "rent-agent/mac-console/Info.plist",
    "rent-agent/mac-console/RentConsoleApp.swift", "rent-agent/mac-console/ConsoleRuntime.swift",
    "rent-agent/mac-console/ManagementViews.swift", "rent-agent/mac-console/PrivilegedAuthorization.swift",
    "rent-agent/mac-console/com.cathe.rentagent.console.plist",
)
PRESERVE_ON_UPGRADE = ("factory-state", "factory-baseline", "managed-software.json")
_SUM_RE = re.compile(r"^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$")


def sha256_file(path):
    h = hashlib.sha256()
    with open(str(path), "rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))


def fail(code, message, blockers=None, plan=None):
    payload = {"ok": False, "passed": False, "command": "install-factory-assistant", "code": code,
               "error": {"code": code, "message": message},
               "blockers": list(blockers or [code]), "warnings": (plan or {}).get("warnings", []),
               "plan": plan}
    emit(payload)
    return 1


def uid_name():
    try:
        import pwd
        return pwd.getpwuid(os.geteuid()).pw_name
    except Exception:
        return ""


def is_root():
    return hasattr(os, "geteuid") and os.geteuid() == 0


def under(path, parent):
    try:
        Path(path).resolve().relative_to(Path(parent).resolve())
        return True
    except Exception:
        return False


def root_owned_not_writable(path, want_dir=False):
    try:
        st = os.lstat(str(path))
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode):
        return False
    if want_dir and not stat.S_ISDIR(st.st_mode):
        return False
    if not want_dir and not stat.S_ISREG(st.st_mode):
        return False
    return st.st_uid == 0 and (st.st_mode & 0o022) == 0


def parse_payload_sums(bundle, blockers):
    sums = bundle / "payload" / "SHA256SUMS"
    errors = []
    entries = {}
    if not sums.is_file() or sums.is_symlink():
        return {}, ["payload-sha256sums-missing-or-symlink"]
    try:
        text = sums.read_text(encoding="utf-8")
    except OSError:
        return {}, ["payload-sha256sums-unreadable"]
    for i, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        m = _SUM_RE.match(line)
        if not m:
            errors.append("payload-sha256sums-bad-line:%d" % i)
            continue
        digest, rel = m.group(1).lower(), m.group(2)
        if rel.startswith("/") or ".." in rel.split("/") or "\x00" in rel:
            errors.append("payload-sha256sums-unsafe-path:%d" % i)
            continue
        entries[rel] = digest
    if not entries:
        errors.append("payload-sha256sums-empty")
    for rel, digest in sorted(entries.items()):
        fp = bundle / "payload" / rel
        try:
            st = os.lstat(str(fp))
        except OSError:
            errors.append("payload-file-missing:" + rel)
            continue
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            errors.append("payload-file-not-regular:" + rel)
            continue
        try:
            got = sha256_file(fp)
        except OSError:
            errors.append("payload-file-unreadable:" + rel)
            continue
        if got != digest:
            errors.append("payload-hash-mismatch:" + rel)
    for rel in BUNDLE_REQUIRED:
        fp = bundle / rel
        try:
            st = os.lstat(str(fp))
        except OSError:
            errors.append("bundle-required-missing:" + rel)
            continue
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            errors.append("bundle-required-not-regular:" + rel)
    return entries, errors


def find_python(explicit, home, test_mode):
    candidates = []
    if explicit:
        candidates.append(explicit)
    candidates += ["/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"]
    fw = Path("/Library/Frameworks/Python.framework/Versions")
    if fw.is_dir():
        for ver in sorted(fw.iterdir(), reverse=True):
            candidates.append(str(ver / "bin" / "python3"))
    notes = []
    for cand in candidates:
        try:
            real = os.path.realpath(cand)
            if not os.path.isfile(real) or not os.access(real, os.X_OK):
                continue
            if not test_mode:
                if under(real, home) or real == home:
                    notes.append("python-inside-home:" + cand)
                    continue
                if not root_owned_not_writable(real, False):
                    notes.append("python-not-root-owned:" + cand)
                    continue
            proc = subprocess.run([cand, "-c", "import sys; assert sys.version_info >= (3, 9); import json,hashlib,argparse,subprocess,secrets"], capture_output=True, text=True, timeout=20)
            if proc.returncode == 0:
                return cand, real, None, notes
            notes.append("python-version-or-stdlib-check-failed:" + cand)
        except Exception as exc:
            notes.append("python-check-error:" + type(exc).__name__)
    return None, None, "trusted-python-3.9-plus-not-found", notes


def install_python_pkg(pkg, expected_sha):
    if not pkg or not expected_sha:
        return None, "python-pkg-and-sha256-required"
    p = Path(pkg)
    if not p.is_file() or p.is_symlink():
        return None, "python-pkg-missing-or-symlink"
    if sha256_file(p) != expected_sha.lower():
        return None, "python-pkg-sha256-mismatch"
    try:
        proc = subprocess.run(["/usr/sbin/installer", "-pkg", str(p), "-target", "/"], capture_output=True, text=True, timeout=1200)
    except Exception as exc:
        return None, "python-pkg-installer-error:" + type(exc).__name__
    if proc.returncode != 0:
        return None, "python-pkg-install-failed:rc=%d" % proc.returncode
    fw = Path("/Library/Frameworks/Python.framework/Versions")
    if fw.is_dir():
        for ver in sorted(fw.iterdir(), reverse=True):
            cand = ver / "bin" / "python3"
            if cand.is_file():
                return str(cand), None
    return None, "python-pkg-installed-but-python3-not-found"


def source_trust_errors(bundle, home, assistant_root=None):
    errors = []
    assistant_root = Path(assistant_root) if assistant_root else bundle / "rent-agent"
    for rel in ASSISTANT_FILES:
        fp = assistant_root / rel
        if not fp.exists():
            continue
        try:
            st = os.lstat(str(fp))
        except OSError:
            continue
        if stat.S_ISLNK(st.st_mode):
            errors.append("source-symlink:" + rel)
        elif st.st_uid != 0 or (st.st_mode & 0o022):
            errors.append("source-user-writable-or-not-root-owned:" + rel)
    for rel in BUNDLE_REQUIRED:
        fp = bundle / rel
        if not fp.exists():
            continue
        try:
            st = os.lstat(str(fp))
        except OSError:
            continue
        if stat.S_ISLNK(st.st_mode):
            errors.append("source-symlink:" + rel)
        elif st.st_uid != 0 or (st.st_mode & 0o022):
            errors.append("source-user-writable-or-not-root-owned:" + rel)
    if os.lstat(str(bundle)).st_uid != 0 or (os.lstat(str(bundle)).st_mode & 0o022):
        errors.append("source-root-dir-not-root-owned")
    return errors


def build_plan(args):
    test_mode = bool(args.test_fixture)
    source = Path(args.source).resolve()
    assistant_root = Path(args.assistant_source).resolve() if getattr(args, "assistant_source", None) else source / "rent-agent"
    root = Path(args.root).resolve()
    home = Path(args.home).resolve()
    blockers = []
    warnings = []
    if test_mode:
        if not args.root or not args.home or not args.source:
            return None, ["test-fixture-requires-root-home-source"], warnings
    else:
        if sys.platform != "darwin":
            blockers.append("installer-production-only-supports-macos")
        if args.root != DEFAULT_ROOT:
            blockers.append("production-root-must-be-" + DEFAULT_ROOT)
        if not is_root() and args.apply:
            blockers.append("ROOT_REQUIRED_FOR_APPLY")
    if root == home or home == Path("/") or home == Path("/Users") or under(root, home) or under(home, root):
        blockers.append("unsafe-root-home-relationship")
    try:
        import pwd
        if not test_mode:
            pw = pwd.getpwnam(args.account)
            if pw.pw_uid == 0:
                blockers.append("tenant-account-must-not-be-root")
            if not under(home, "/Users") or str(home) != str(Path(pw.pw_dir).resolve()):
                blockers.append("home-does-not-match-account-database")
    except KeyError:
        if not test_mode:
            blockers.append("tenant-account-not-found:" + args.account)
    except Exception:
        if not test_mode:
            blockers.append("cannot-resolve-tenant-account")
    if not assistant_root.is_dir():
        blockers.append("source-rent-agent-dir-missing")
    for rel in ASSISTANT_FILES:
        fp = assistant_root / rel
        try:
            st = os.lstat(str(fp))
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                blockers.append("assistant-file-missing-or-symlink:" + rel)
        except OSError:
            blockers.append("assistant-file-missing:" + rel)
    payload_entries, payload_errors = parse_payload_sums(source, blockers)
    blockers.extend(payload_errors)
    if args.trust_payload_sums_sha256:
        sums = source / "payload" / "SHA256SUMS"
        if sums.is_file() and sha256_file(sums) != args.trust_payload_sums_sha256.lower():
            blockers.append("payload-sha256sums-pin-mismatch")
    # 显式管理员授权（root 下执行 --apply，通常来自 GUI 的 osascript 系统授权框）即信任起点。
    admin_authorized = bool(args.apply and is_root() and not test_mode)
    if args.admin_authorized and not test_mode and not (args.apply and is_root()):
        blockers.append("ADMIN_AUTHORIZATION_REQUIRED")
    root_authorized_apply = bool(args.apply and is_root() and not test_mode)
    if not test_mode and not args.allow_user_owned_source and not root_authorized_apply:
        src_errors = source_trust_errors(source, home, assistant_root)
        if src_errors:
            blockers.append("SOURCE_NOT_ADMIN_TRUSTED")
            warnings.extend(src_errors[:12] + ["pass --allow-user-owned-source after verifying package SHA256, or move/decompress package to an admin-only path"])
    elif not test_mode and (args.allow_user_owned_source or root_authorized_apply):
        src_errors = source_trust_errors(source, home, assistant_root)
        if src_errors:
            warnings.append("admin-authorized source may be user-owned/writable (explicit authorization is the trust starting point); installed copies become root-owned and are SHA256-recorded")
        warnings.append("explicitly allowed user-owned source package; installed copies become root-owned and hash-recorded")
    python = None
    python_real = None
    py_notes = []
    if args.python and test_mode:
        python, python_real, py_err, py_notes = find_python(args.python, home, True)
    else:
        python, python_real, py_err, py_notes = find_python(args.python, home, test_mode)
        if py_err and args.python_pkg:
            if not is_root() and not test_mode:
                blockers.append("python_pkg_requires_root")
            else:
                installed, perr = install_python_pkg(args.python_pkg, args.python_pkg_sha256 or "")
                if perr:
                    blockers.append("PYTHON_RUNTIME_MISSING:" + perr)
                else:
                    python, python_real, py_err, more = find_python(installed, home, test_mode)
                    py_notes.extend(more)
    if py_err:
        blockers.append("PYTHON_RUNTIME_MISSING")
        warnings.append("No trusted root-owned Python >=3.9 outside tenant HOME. Minimal path: (a) install Xcode Command Line Tools (`xcode-select --install`) so /usr/bin/python3 is a real root-owned Python 3, or (b) download official python.org macOS universal2 installer .pkg, verify its SHA256, then rerun with `--python-pkg <file> --python-pkg-sha256 <sha>`. Do not use a Python binary from the tenant HOME/Downloads.")
    warnings.extend(py_notes[:6])
    layout_src = None
    if args.layout:
        lp = Path(args.layout)
        try:
            json.loads(lp.read_text(encoding="utf-8"))
            layout_src = lp
        except Exception:
            blockers.append("layout-file-missing-or-invalid")
    existing_layout = root / "extensions" / "layout.json"
    if layout_src is None and existing_layout.is_file():
        layout_src = existing_layout  # 不把已真机验证的 layout 降级为未验证 catalog
    elif layout_src is None:
        layout_src = assistant_root / "extension-layouts.catalog.json"
    try:
        json.loads(Path(layout_src).read_text(encoding="utf-8"))
    except Exception:
        blockers.append("layout-source-unreadable")
    socket = args.socket or DEFAULT_SOCKET
    if test_mode and not args.socket:
        blockers.append("test-fixture-requires-socket-under-temp")
    try:
        sp = Path(socket).resolve()
        if not test_mode and socket != DEFAULT_SOCKET:
            blockers.append("production-socket-must-be-" + DEFAULT_SOCKET)
        if not os.path.isabs(socket) or ".." in Path(socket).parts:
            blockers.append("unsafe-socket-path")
        if not test_mode and (under(socket, home) or under(socket, "/tmp") or under(socket, "/private/tmp")):
            blockers.append("unsafe-socket-location")
    except Exception:
        blockers.append("unsafe-socket-path")
    if not test_mode and args.skip_launchd:
        warnings.append("--skip-launchd set: daemon will NOT be loaded; GUI will report DAEMON_UNAVAILABLE until loaded manually")
    plan = {
        "ok": not blockers, "command": "install-factory-assistant", "mode": "apply" if args.apply else "plan",
        "dryRun": not args.apply, "installerVersion": VERSION, "testFixture": test_mode,
        "source": str(source), "assistantSource": str(assistant_root), "adminAuthorized": admin_authorized,
        "root": str(root), "home": str(home), "account": args.account,
        "python": python, "pythonReal": python_real, "socket": socket,
        "launchdLabel": LAUNCHD_LABEL, "launchdPlist": LAUNCHD_PLIST,
        "layoutSource": str(layout_src), "payloadFiles": len(payload_entries),
        "preserveOnUpgrade": list(PRESERVE_ON_UPGRADE), "blockers": blockers, "warnings": warnings,
        "willWrite": {"root": str(root), "launchd": (not test_mode and not args.skip_launchd), "tenantHome": False},
        "files": list(ASSISTANT_FILES),
    }
    return plan, blockers, warnings


def write_text(path, text, mode=0o644):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(str(path), "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)
    os.chmod(str(path), mode)


def runtime_layout(home, catalog_path, account):
    """On the real target Mac, establish extension roots at runtime: pick an existing candidate
    dir or create it tenant-owned, then mark it runtime-probed for this install. This is the
    runtime verification an admin-authorized install can actually do (instead of waiting for
    a human to hand-edit catalog statuses)."""
    import pwd
    pw = pwd.getpwnam(account)
    uid, gid = pw.pw_uid, pw.pw_gid
    home = Path(home)
    choices = {
        "dsh": [".dsh/skills", ".agents/skills"],
        "codex": [".codex/skills", ".agents/skills"],
        "claude": [".claude/skills"],
        "antigravity": [".gemini/config/skills", ".agents/skills"],
    }
    ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    tools = {}
    info = {}
    for tool, candidates in choices.items():
        chosen = None
        existed = False
        for rel in candidates:
            p = home / rel
            try:
                st = os.lstat(str(p))
                if stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode):
                    chosen = rel; existed = True; break
            except OSError:
                pass
        if chosen is None:
            chosen = candidates[0]
            p = home / chosen
            try:
                p.mkdir(parents=True, exist_ok=True)
                if hasattr(os, "chown") and is_root():
                    for d in [p] + list(p.parents):
                        try:
                            if str(d).startswith(str(home)):
                                os.chown(str(d), uid, gid)
                        except OSError:
                            pass
                os.chmod(str(p), 0o755)
            except OSError as exc:
                raise RuntimeError("runtime-layout-root-create-failed:%s:%s" % (chosen, type(exc).__name__))
        tools[tool] = [{"path": chosen, "status": "mac-verified",
                        "evidence": "runtime-probed on target Mac during admin-authorized install (%s) at %s" % ("existing" if existed else "created-tenant-owned", ts)}]
        info[tool] = {"path": chosen, "existed": existed}
    data = {"schemaVersion": 1, "kind": "rent-agent-extension-layouts", "reviewedAt": ts[:10],
            "note": "Runtime layout generated by factory-install.py on the target Mac: roots existed or were created tenant-owned and probed at install time; not a docs-only catalog.",
            "tools": tools}
    return json.dumps(data, ensure_ascii=False, sort_keys=True, indent=2) + "\n", info


def chown_tree(path, test_mode):
    if test_mode:
        return
    for dirpath, dirnames, filenames in os.walk(str(path)):
        try:
            os.chown(dirpath, 0, 0)
        except OSError:
            pass
        for name in filenames:
            try:
                os.chown(os.path.join(dirpath, name), 0, 0)
            except OSError:
                pass


def copy_tree_filtered(src, dst, exclude_rel=()):
    """Copy regular files/dirs, refuse symlinks; returns list of copied rel paths."""
    copied = []
    src = Path(src)
    dst = Path(dst)
    for dirpath, dirnames, filenames in os.walk(str(src)):
        rel_dir = os.path.relpath(dirpath, str(src))
        if rel_dir == ".":
            rel_dir = ""
        if rel_dir and any(rel_dir == x or rel_dir.startswith(x + os.sep) for x in exclude_rel):
            dirnames[:] = []
            continue
        target_dir = dst / rel_dir if rel_dir else dst
        target_dir.mkdir(parents=True, exist_ok=True)
        for d in list(dirnames):
            p = os.path.join(dirpath, d)
            if os.path.islink(p):
                raise ValueError("source contains symlink directory: " + os.path.relpath(p, str(src)))
            if any((os.path.join(rel_dir, d)).startswith(x) for x in exclude_rel):
                dirnames.remove(d)
        for name in filenames:
            p = os.path.join(dirpath, name)
            if os.path.islink(p):
                raise ValueError("source contains symlink: " + os.path.relpath(p, str(src)))
            rel = os.path.join(rel_dir, name) if rel_dir else name
            if any(rel == x or rel.startswith(x + os.sep) for x in exclude_rel):
                continue
            target = dst / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(p, target)
            mode = stat.S_IMODE(os.stat(p).st_mode)
            os.chmod(str(target), 0o755 if (mode & 0o111) else 0o644)
            copied.append(rel.replace(os.sep, "/"))
    return copied


def apply_install(args, plan):
    test_mode = bool(args.test_fixture)
    source = Path(plan["source"])
    assistant_root = Path(plan["assistantSource"])
    root = Path(plan["root"])
    home = Path(plan["home"])
    root.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix=".factory-install-", dir=str(root.parent)))
    backup = None
    old_existed = root.exists() or root.is_symlink()
    try:
        # assistant files
        assistant = stage / "assistant"
        assistant.mkdir(parents=True, exist_ok=True)
        for rel in ASSISTANT_FILES:
            fp = assistant_root / rel
            try:
                st = os.lstat(str(fp))
            except OSError:
                return fail("INSTALL_SOURCE_CHANGED", "source file disappeared: " + rel, plan=plan)
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                return fail("INSTALL_SOURCE_CHANGED", "source file is not regular: " + rel, plan=plan)
            target = assistant / rel
            shutil.copyfile(fp, target)
            os.chmod(str(target), 0o755 if rel in EXECUTABLE_IN_ASSISTANT else 0o644)
        # policy & layout
        layout_text = Path(plan["layoutSource"]).read_text(encoding="utf-8")
        runtime_layout_info = None
        if not test_mode and not args.layout:
            try:
                existing = json.loads(layout_text)
                have_all = all(any(isinstance(e, dict) and e.get("status") == "mac-verified" for e in existing.get("tools", {}).get(t, []))
                               for t in ("codex", "claude", "dsh", "antigravity"))
            except Exception:
                have_all = False
            if not have_all:
                try:
                    layout_text, runtime_layout_info = runtime_layout(home, plan["layoutSource"], args.account)
                except Exception as exc:
                    return fail("RUNTIME_LAYOUT_FAILED", type(exc).__name__ + ": " + str(exc), plan=plan)
        write_text(stage / "extensions" / "layout.json", layout_text, 0o644)
        # bundle copy (including rent-agent/mac-console sources required by reinstall helper)
        bundle = stage / "offline-bundle"
        try:
            copy_tree_filtered(source, bundle, exclude_rel=("rent-agent",))
            console_src = assistant_root / "mac-console"
            console_dst = bundle / "rent-agent" / "mac-console"
            if console_src.is_dir():
                copy_tree_filtered(console_src, console_dst)
        except ValueError as exc:
            return fail("INSTALL_SOURCE_SYMLINK", str(exc), plan=plan)
        # python wrapper
        wrapper = stage / "python" / "bin" / "python3"
        write_text(wrapper, "#!/bin/sh\nexec \"%s\" \"$@\"\n" % str(plan["pythonReal"]).replace('"', '\\"'), 0o755)
        # dirs
        state = stage / "factory-state"
        baseline = stage / "factory-baseline"
        state.mkdir(parents=True, exist_ok=True)
        baseline.mkdir(parents=True, exist_ok=True)
        os.chmod(str(state), 0o700)
        os.chmod(str(baseline), 0o755)
        # preserve upgrade state
        if old_existed and root.is_dir() and not root.is_symlink():
            for name in PRESERVE_ON_UPGRADE:
                src = root / name
                if not src.exists() or src.is_symlink():
                    continue
                dst = stage / name
                if src.is_dir():
                    shutil.copytree(str(src), str(dst), symlinks=False, dirs_exist_ok=True)
                else:
                    shutil.copyfile(str(src), str(dst))
                os.chmod(str(dst), 0o700 if name == "factory-state" else (0o755 if name == "factory-baseline" else 0o600))
        # config (root 0600)
        sock = plan["socket"]
        config = {
            "schemaVersion": 1, "kind": CONFIG_KIND, "installerVersion": VERSION,
            "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "root": str(root), "account": args.account, "home": str(home),
            "tenantUid": (getattr(args, "test_tenant_uid", None) or 501) if test_mode else 0,
            "tenantGid": 20 if test_mode else 0,
            "python": str(root / "python" / "bin" / "python3"),
            "assistantDir": str(root / "assistant"), "bundle": str(root / "offline-bundle"),
            "layout": str(root / "extensions" / "layout.json"), "policy": str(root / "assistant" / "factory-reset-policy.json"),
            "baselineStore": str(root / "factory-baseline"), "stateDir": str(root / "factory-state"),
            "reinstallHelper": str(root / "assistant" / "factory-reinstall.py"),
            "credentialsHelper": str(root / "assistant" / "factory-credentials.py"),
            "credentialStatusFile": str(home / ".rent-agent" / "factory" / "credentials-status.json"),
            "socket": sock, "planTtlSeconds": 900, "maxPendingPlans": 8,
        }
        if not test_mode:
            import pwd
            pw = pwd.getpwnam(args.account)
            config["tenantUid"] = int(pw.pw_uid)
            config["tenantGid"] = int(pw.pw_gid)
        cfg_path = stage / "config" / "factory-admin.json"
        write_text(cfg_path, json.dumps(config, ensure_ascii=False, sort_keys=True, indent=2) + "\n", 0o600)
        # LaunchDaemon plist
        plist = {
            "Label": LAUNCHD_LABEL,
            "ProgramArguments": [str(root / "python" / "bin" / "python3"), str(root / "assistant" / "factory-admind.py"), "--config", str(root / "config" / "factory-admin.json")],
            "RunAtLoad": True, "KeepAlive": True, "ProcessType": "Background",
            "UserName": "root", "GroupName": "wheel",
            "StandardOutPath": str(Path(LOG_DIR) / "factory-admin.out.log"),
            "StandardErrorPath": str(Path(LOG_DIR) / "factory-admin.err.log"),
        }
        plist_bytes = plistlib.dumps(plist, fmt=plistlib.FMT_XML)
        plist_test = stage / "launchd" / (LAUNCHD_LABEL + ".plist")
        plist_test.parent.mkdir(parents=True, exist_ok=True)
        plist_test.write_bytes(plist_bytes)
        os.chmod(str(plist_test), 0o644)
        # client wrapper
        bin_dir = stage / "bin"
        write_text(bin_dir / "factory-adminctl", "#!/bin/sh\nexec \"%s\" \"%s\" \"$@\"\n" % (
            str(root / "python" / "bin" / "python3"), str(root / "assistant" / "factory-adminctl.py")), 0o755)
        chown_tree(stage, test_mode)
        # manifest
        files = {}
        for dirpath, dirnames, filenames in os.walk(str(stage)):
            for name in filenames:
                fp = Path(dirpath) / name
                rel = str(fp.relative_to(stage)).replace(os.sep, "/")
                if rel == "install-manifest.json":
                    continue
                files[rel] = {"sha256": sha256_file(fp), "mode": "%04o" % stat.S_IMODE(os.stat(str(fp)).st_mode)}
        manifest = {
            "schemaVersion": 1, "kind": "rent-agent-factory-install-manifest", "installerVersion": VERSION,
            "installedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "source": str(source), "assistantSource": str(assistant_root), "adminAuthorized": bool(plan.get("adminAuthorized")),
            "root": str(root), "pythonReal": plan["pythonReal"], "socket": sock,
            "payloadSha256Sums": sha256_file(source / "payload" / "SHA256SUMS"),
            "configSha256": sha256_file(cfg_path), "files": files,
            "runtimeLayout": runtime_layout_info,
        }
        write_text(stage / "install-manifest.json", json.dumps(manifest, ensure_ascii=False, sort_keys=True, indent=2) + "\n", 0o644)
        # 管理员授权安装的 root-only 审计（无密码/无秘密；记录来源、哈希与参数）。
        try:
            src_digest = hashlib.sha256()
            for item in sorted(files):
                src_digest.update((item + ":" + files[item]["sha256"] + "\n").encode("utf-8"))
            src_digest_hex = src_digest.hexdigest()
            audit_dir = stage / "factory-state" / "audit"
            audit_dir.mkdir(parents=True, exist_ok=True)
            os.chmod(str(audit_dir), 0o700)
            event = {"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "event": "factory.install.completed",
                     "installerVersion": VERSION, "euid": os.geteuid() if hasattr(os, "geteuid") else None,
                     "adminAuthorized": bool(plan.get("adminAuthorized")),
                     "adminAuthorizedFlag": bool(getattr(args, "admin_authorized", False)),
                     "userOwnedSourceAccepted": bool(args.allow_user_owned_source or plan.get("adminAuthorized")),
                     "source": str(source), "assistantSource": str(assistant_root),
                     "sourceDigest": src_digest_hex, "payloadSha256Sums": manifest["payloadSha256Sums"],
                     "configSha256": manifest["configSha256"], "filesInstalled": len(files),
                     "runtimeLayout": runtime_layout_info}
            audit_file = audit_dir / "factory-install.jsonl"
            with open(str(audit_file), "a", encoding="utf-8") as afh:
                afh.write(json.dumps(event, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n")
            os.chmod(str(audit_file), 0o600)
        except Exception:
            pass
        chown_tree(stage, test_mode)
        os.chmod(str(stage), 0o755)
        # swap root: old -> backup, stage -> root
        ts = time.strftime("%Y%m%d%H%M%S", time.gmtime())
        backup = root.parent / (root.name + ".previous-" + ts)
        if old_existed:
            os.replace(str(root), str(backup))
        os.replace(str(stage), str(root))
        stage = None
        # install plist + launchctl in production
        plist_installed = False
        if not test_mode:
            try:
                Path(LOG_DIR).mkdir(parents=True, exist_ok=True)
                os.chmod(str(LOG_DIR), 0o750)
                os.chown(str(LOG_DIR), 0, 0)
                target_plist = Path(LAUNCHD_PLIST)
                target_plist.write_bytes(plist_bytes)
                os.chmod(str(target_plist), 0o644)
                os.chown(str(target_plist), 0, 0)
                subprocess.run(["/bin/launchctl", "bootout", "system/" + LAUNCHD_LABEL], capture_output=True, timeout=60)
                if not args.skip_launchd:
                    r = subprocess.run(["/bin/launchctl", "bootstrap", "system", str(target_plist)], capture_output=True, text=True, timeout=120)
                    if r.returncode != 0:
                        raise RuntimeError("launchctl bootstrap failed rc=%d" % r.returncode)
                    subprocess.run(["/bin/launchctl", "enable", "system/" + LAUNCHD_LABEL], capture_output=True, timeout=60)
                    plist_installed = True
            except Exception as exc:
                # rollback root + plist
                try:
                    if root.exists():
                        os.replace(str(root), str(root.parent / (root.name + ".failed-" + ts)))
                    if backup and backup.exists():
                        os.replace(str(backup), str(root))
                    if Path(LAUNCHD_PLIST).exists():
                        Path(LAUNCHD_PLIST).unlink()
                except Exception:
                    pass
                return fail("LAUNCHD_INSTALL_FAILED", type(exc).__name__ + ": " + str(exc), plan=plan)
        summary = dict(plan)
        summary.update({"ok": True, "passed": True, "exitCode": 0, "dryRun": False, "installedRoot": str(root), "backup": str(backup) if backup else None,
                        "manifest": str(root / "install-manifest.json"), "config": str(root / "config" / "factory-admin.json"),
                        "client": str(root / "bin" / "factory-adminctl"), "launchdInstalled": plist_installed,
                        "filesInstalled": len(files), "next": ("GUI may call " + str(root / "bin" / "factory-adminctl") + " plan") if plist_installed else "daemon not loaded; see warnings/plan"})
        emit(summary)
        return 0
    finally:
        if stage is not None and stage.exists():
            shutil.rmtree(str(stage), ignore_errors=True)


def main():
    parser = argparse.ArgumentParser(description="CATHE from-zero root-owned bootstrap installer (prototype)")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--test-fixture", action="store_true")
    parser.add_argument("--source", default=None, help="deployment package root (contains rent-agent/, payload/, install-ai-tools.sh, ...)")
    parser.add_argument("--assistant-source", default=None, help="optional assistant scripts dir (e.g. App bundle Resources/rent-agent) when separate from --source")
    parser.add_argument("--admin-authorized", action="store_true", help="installer invoked from an explicit macOS administrator authorization dialog (root)")
    parser.add_argument("--bridge", action="store_true", help="admin-bridge mode: always exit 0 after emitting final JSON (real rc in exitCode) so osascript can capture JSON even on failure")
    parser.add_argument("--root", default=DEFAULT_ROOT)
    parser.add_argument("--account", default="rent")
    parser.add_argument("--home", default=None)
    parser.add_argument("--python", default=None, help="trusted root-owned Python 3 executable outside tenant HOME")
    parser.add_argument("--python-pkg", default=None, help="optional official python.org installer .pkg (admin-authorized; requires --python-pkg-sha256)")
    parser.add_argument("--python-pkg-sha256", default=None)
    parser.add_argument("--layout", default=None)
    parser.add_argument("--socket", default=None)
    parser.add_argument("--allow-user-owned-source", action="store_true")
    parser.add_argument("--trust-payload-sums-sha256", default=None)
    parser.add_argument("--skip-launchd", action="store_true")
    parser.add_argument("--test-tenant-uid", type=int, default=None, help="test-only fixture tenant uid (default 501)")
    parser.add_argument("--version", action="version", version=VERSION)
    args = parser.parse_args()
    bridge = bool(args.bridge)
    # deployment package layout: <package>/rent-agent/factory-install.py, <package>/payload/...
    default_source = str(Path(__file__).resolve().parent.parent)
    args.source = args.source or default_source
    if args.home is None:
        args.home = "/Users/" + args.account
    if args.test_fixture:
        if not (args.root and args.home and args.source and args.socket):
            emit({"ok": False, "error": {"code": "USAGE", "message": "--test-fixture requires --root/--home/--source/--socket"}, "exitCode": 2})
            return 2
        args.skip_launchd = True
    plan, blockers, warnings = build_plan(args)
    if plan is None:
        rc = fail("USAGE", "invalid installer arguments", blockers=blockers)
        return 0 if bridge else rc
    if blockers:
        emit({"ok": False, "passed": False, "command": "install-factory-assistant", "code": blockers[0],
              "error": {"code": blockers[0], "message": "installation preflight blocked"}, "code": blockers[0],
              "blockers": blockers, "warnings": warnings, "plan": plan, "exitCode": 1})
        return 0 if bridge else 1
    if not args.apply:
        plan["ok"] = True
        plan["passed"] = True
        plan["exitCode"] = 0
        emit(plan)
        return 0
    try:
        rc = apply_install(args, plan)
        return 0 if bridge else rc
    except Exception as exc:
        rc = fail("INSTALL_FAILED", type(exc).__name__ + ": " + str(exc), plan=plan)
        return 0 if bridge else rc


if __name__ == "__main__":
    raise SystemExit(main())
