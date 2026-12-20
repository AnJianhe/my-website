#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""factory-reinstall.py -- managed software inspect / plan / uninstall / reinstall.

Scope (rental Mac, Apple Silicon, package "Mac一键部署-arm64-权限修复"):
  * DSH         DeepSeek Harness CLI + desktop app
  * Codex       Codex CLI + desktop app (ChatGPT.app / Codex.app)
  * Claude      Claude Code CLI + Claude desktop app
  * Antigravity Google Antigravity IDE + desktop app
  * console     CATHE RENTAL.app (rent-agent console GUI) + its LaunchAgent

The script only touches artifacts that are proven to be the managed installation:
  * CLI: /usr/local/bin/<name> containing "# rent-agent-managed-cli" and pointing at the
    managed tree /usr/local/lib/rent-agent-ai-tools.
  * desktop apps: /Applications/<Managed App>.app with a valid code signature and the
    expected vendor Team ID (DSH NAN929V4UM / Codex 2DC432GLL2 / Claude Q6L2SF6YDW /
    Antigravity EQHXZ8M8AV).
  * console: /Applications/CATHE RENTAL.app with bundle id com.cathe.rentagent.console
    and a valid (local ad-hoc) code signature.  The original installer never wrote a
    root-owned marker, so path + bundle id + signature is the best available evidence;
    this residual risk is documented in FACTORY-REINSTALL.md.

Modes (default is always read-only):
  python3 factory-reinstall.py inspect [options]
  python3 factory-reinstall.py plan    [options]            # dry-run, changes nothing
  python3 factory-reinstall.py apply --stage uninstall|reinstall|verify|all [options]
  python3 factory-reinstall.py plan --apply                 # same as apply --stage all
  python3 factory-reinstall.py uninstall|reinstall|verify    # aliases of apply --stage ...

stdout always carries exactly one JSON document on its last line (human logs go to
stderr).  Exit codes: 0 ok (planned/success/noop); 2 blocked or failed; 3 usage or
environment error; 130 interrupted.  No password is read, stored or forwarded.  Root
commands are requested through /usr/bin/osascript "... with administrator privileges"
only; the caller may pass an already-authorized helper with --admin-helper PATH
(contract: PATH <argv...>, rc=0 means the command ran as root).  Existing deployment
installers are executed as the current user and prompt for admin themselves.

No real installation or deletion is performed by the self-tests; see
factory-reinstall.test.py (stdlib unittest, FakeSystem / fixtures).
"""

import argparse
import hashlib
import json
import os
import platform
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

SCHEMA_VERSION = 1
KIND = "rent-agent-factory-reinstall"
STATE_KIND = "rent-agent-factory-reinstall-state"
VERSION = "factory-reinstall-0.1-prototype"

FAMILIES = ("dsh", "codex", "claude", "antigravity", "console")
AI_FAMILIES = ("dsh", "codex", "claude")
DEFAULT_SELECT = FAMILIES

TEAMS = {
    "dsh": "NAN929V4UM",
    "codex": "2DC432GLL2",
    "claude": "Q6L2SF6YDW",
    "antigravity": "EQHXZ8M8AV",
}
APP_PRIMARY = {
    "dsh": "DeepSeek Harness.app",
    "codex": "ChatGPT.app",
    "claude": "Claude.app",
}
APP_ALT = {
    "codex": ("Codex.app",),
}
APP_LABEL = {
    "dsh": "DSH desktop (DeepSeek Harness.app)",
    "codex": "Codex desktop (ChatGPT.app / Codex.app)",
    "claude": "Claude desktop (Claude.app)",
    "antigravity": "Google Antigravity desktop apps",
    "console": "CATHE RENTAL console (CATHE RENTAL.app)",
}
FAMILY_LABEL = {
    "dsh": "DeepSeek Harness (DSH CLI + Desktop)",
    "codex": "Codex (CLI + Desktop)",
    "claude": "Claude Code CLI + Claude Desktop",
    "antigravity": "Google Antigravity (IDE + Desktop)",
    "console": "CATHE RENTAL console (GUI + launchd)",
}
CLI_LABEL = {
    "dsh": "DSH CLI",
    "codex": "Codex CLI",
    "claude": "Claude Code CLI",
}
# Pinned in install-dmg hashes from install-antigravity.command (must match the file).
ANTIGRAVITY = (
    {
        "artifact": "antigravity-ide",
        "label": "Google Antigravity IDE",
        "app": "Antigravity IDE.app",
        "dmg": "antigravity/Antigravity-IDE-arm64.dmg",
        "sha256": "567d707eab46ac554effe2aaa316a62294d41c185afec6ea342dc00ad87cd832",
    },
    {
        "artifact": "antigravity-desktop",
        "label": "Google Antigravity Desktop",
        "app": "Antigravity.app",
        "dmg": "antigravity/Antigravity-Desktop-arm64.dmg",
        "sha256": "b09381027574fc6a62a7fe1c4ea626007212fbe8084797116469e3c7701f1f58",
    },
)

CONSOLE_APP = "CATHE RENTAL.app"
CONSOLE_BUNDLE_ID = "com.cathe.rentagent.console"
CONSOLE_LABEL = "com.cathe.rentagent.console"
CONSOLE_LEGACY_LABEL = "com.cathe.rentagent"
CONSOLE_EXE = "RentConsole"
INSTALL_RECORD_KIND = "rent-agent-managed-software"
DEFAULT_INSTALL_RECORD = "/Library/Application Support/RentAgent/managed-software.json"
DEFAULT_PATH = "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin"
AI_INSTALL_TIMEOUT = 1800
ADMIN_TIMEOUT = 300
PROBE_TIMEOUT = 120
VERSION_TIMEOUT = 30
OUTPUT_TAIL = 1200

ADMIN_APPLESCRIPT = """on run argv
    set commandText to ""
    repeat with oneArgument in argv
        set commandText to commandText & quoted form of (contents of oneArgument) & " "
    end repeat
    do shell script commandText with administrator privileges
end run
"""


# ---------------------------------------------------------------------------
# small utilities
# ---------------------------------------------------------------------------

def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class UsageError(Exception):
    pass


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:  # type: ignore[override]
        raise UsageError(message)


_SECRET_PATTERNS = (
    (re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://)[^/@\s]+@"), r"\1[REDACTED]@"),
    (re.compile(r"(^|[^A-Za-z0-9])(sk|pk|rk)-(ant-|proj-)?[A-Za-z0-9_-]{8,}"), r"\1[REDACTED]"),
    (re.compile(r"(^|[^A-Za-z0-9])(gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})"), r"\1[REDACTED]"),
    (re.compile(r"(xox[baprs]-[A-Za-z0-9-]{8,})"), "[REDACTED]"),
    (re.compile(r"(AKIA[0-9A-Z]{12,})"), "[REDACTED]"),
    (re.compile(r"(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+"), r"\1 [REDACTED]"),
    (
        re.compile(
            r"((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|"
            r"password|passwd|secret|token|authorization|cookie)\s*[=:]\s*)[^\s]+",
            re.IGNORECASE,
        ),
        r"\1[REDACTED]",
    ),
)
_SECRET_LINE = re.compile(
    r"(bearer|password|passwd|secret|api[_-]?key|authorization|access[_-]?token|"
    r"refresh[_-]?token|session[_-]?token|rent_device_token|reset_target_password|"
    r"token|cookie|set-cookie)",
    re.IGNORECASE,
)


def redact(text: Any, limit: int = 0) -> str:
    """Redact credential-looking text.  Never returns raw env or secret values."""
    if text is None:
        return ""
    if isinstance(text, (bytes, bytearray)):
        text = text.decode("utf-8", "replace")
    text = str(text)
    try:
        text = text.encode("utf-8", "replace").decode("utf-8", "replace")
    except Exception:
        pass
    for pattern, repl in _SECRET_PATTERNS:
        text = pattern.sub(repl, text)
    kept = []
    for line in text.replace("\r", "\n").split("\n"):
        if _SECRET_LINE.search(line):
            kept.append("[REDACTED-LINE]")
        else:
            kept.append(line)
    text = "\n".join(kept).strip()
    if limit and len(text) > limit:
        text = "..." + text[-limit:]
    return text


def log(msg: str) -> None:
    try:
        sys.stderr.write("[factory-reinstall %s] %s\n" % (utc_now(), redact(msg, 2000)))
        sys.stderr.flush()
    except Exception:
        pass


_default_log = log


def s(path: Any) -> str:
    return str(path)


def _now_monotonic() -> float:
    return time.monotonic()


def _atomic_write(path: Path, text: str, mode: int = 0o600) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path.parent, 0o700)
    except OSError:
        pass
    fd, tmp = tempfile.mkstemp(prefix=".%s." % path.name, dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text)
        try:
            os.chmod(tmp, mode)
        except OSError:
            pass
        os.replace(tmp, str(path))
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _json_dump(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), default=str)


# ---------------------------------------------------------------------------
# paths
# ---------------------------------------------------------------------------

@dataclass
class Paths:
    bundle: Path
    home: Path
    apps_dir: Path
    system_root: Path
    system_bin: Path
    state_dir: Path
    launch_agents_dir: Path
    state_file: Path
    console_dir: Path
    install_record: Path


def make_paths(args: argparse.Namespace, simulate_root: Optional[Path] = None,
               fixture_probe: Optional[dict] = None) -> Paths:
    bundle = Path(args.bundle).expanduser().resolve() if args.bundle else Path(__file__).resolve().parent.parent
    home = Path(args.home).expanduser() if args.home else None
    apps_dir = Path(args.apps_dir).expanduser() if args.apps_dir else None
    system_root = Path(args.system_root).expanduser() if args.system_root else None
    system_bin = Path(args.system_bin).expanduser() if args.system_bin else None
    if simulate_root is not None:
        root = Path(simulate_root).expanduser().resolve()
        home = home or root / "Users" / "rent"
        apps_dir = apps_dir or root / "Applications"
        system_root = system_root or root / "usr" / "local" / "lib" / "rent-agent-ai-tools"
        system_bin = system_bin or root / "usr" / "local" / "bin"
    home = (home or Path(os.environ.get("HOME") or str(Path.home()))).resolve()
    apps_dir = (apps_dir or Path("/Applications")).resolve()
    system_root = (system_root or Path("/usr/local/lib/rent-agent-ai-tools")).resolve()
    system_bin = (system_bin or Path("/usr/local/bin")).resolve()
    state_dir = home / ".rent-agent"
    state_file = Path(args.state_file).expanduser().resolve() if args.state_file else Path(__file__).resolve().parent / "factory-reinstall-state.json"
    install_record = Path(args.install_record).expanduser().resolve() if args.install_record else None
    if install_record is None:
        install_record = (Path(simulate_root).expanduser().resolve() / "Library" / "Application Support" / "RentAgent" / "managed-software.json") \
            if simulate_root is not None else Path(DEFAULT_INSTALL_RECORD)
    console_dir = bundle / "rent-agent" / "mac-console"
    return Paths(
        bundle=bundle,
        home=home,
        apps_dir=apps_dir,
        system_root=system_root,
        system_bin=system_bin,
        state_dir=state_dir,
        launch_agents_dir=home / "Library" / "LaunchAgents",
        state_file=state_file,
        console_dir=console_dir,
        install_record=install_record,
    )


def validate_paths(paths: Paths) -> List[str]:
    errors = []
    for name, p in (("home", paths.home), ("apps_dir", paths.apps_dir),
                    ("system_root", paths.system_root), ("system_bin", paths.system_bin)):
        sp = str(p)
        if not p.is_absolute():
            errors.append("%s must be absolute: %s" % (name, sp))
        if sp in ("/", ""):
            errors.append("%s must not be the filesystem root" % name)
        if ".." in p.parts:
            errors.append("%s must not contain '..': %s" % (name, sp))
    if str(paths.system_root) == str(paths.home) or str(paths.apps_dir) in ("/", ""):
        errors.append("unsafe paths")
    return errors


def get_root_context(system: "RealSystem", paths: Paths) -> dict:
    """Detect a trusted root-executor invocation and resolve the target tenant identity.

    Root executor mode (euid 0) is only safe when:
      * the coordinator itself (this script) and the offline bundle are root-owned and not
        tenant-writable (bundle trust is checked separately; the coordinator's caller is
        assumed trusted root code);
      * the target --home is a real directory owned by a non-root tenant account;
      * Python >= 3.9 so installer subprocesses can be dropped to the tenant uid/gid.
    Root performs only explicit admin operations (rm of recorded managed paths, install
    record writes).  Existing offline installers are executed as the tenant user, never root.
    """
    if getattr(system, "euid", None) != 0:
        return {"enabled": False, "tenantUid": None, "tenantGid": None, "error": None,
                "errors": [], "installersRunAs": None}
    errors: List[str] = []
    ctx: Dict[str, Any] = {"enabled": True, "tenantUid": None, "tenantGid": None,
                           "error": None, "errors": errors, "installersRunAs": "tenant"}
    if sys.version_info < (3, 9):
        errors.append("python<3.9: subprocess user/group privilege drop unavailable")
    owner = system.home_owner(paths.home)
    if owner is None:
        errors.append("target HOME is not a real directory (missing or symlink): %s" % paths.home)
    else:
        uid, gid = owner
        ctx["tenantUid"], ctx["tenantGid"] = int(uid), int(gid)
        if uid == 0 or uid < 0:
            errors.append("target HOME is owned by root/unknown uid; refusing root-executor reinstall into it")
    if errors:
        ctx["error"] = "; ".join(errors)
    return ctx


# ---------------------------------------------------------------------------
# system abstraction (real + fixture)
# ---------------------------------------------------------------------------

@dataclass
class RunResult:
    argv: List[str]
    rc: int
    stdout: str = ""
    stderr: str = ""
    duration_ms: int = 0

    @property
    def ok(self) -> bool:
        return self.rc == 0


class RealSystem:
    """Thin wrapper around the real macOS tools.  Also the base for FakeSystem."""

    enforce_trust = True

    def __init__(self, home: Path, admin_helper: Optional[str] = None, tmpdir: Optional[str] = None,
                 platform_name: Optional[str] = None, arch: Optional[str] = None,
                 uid: Optional[int] = None, euid: Optional[int] = None):
        self.home = Path(home)
        self.admin_helper = admin_helper
        self.tmpdir = tmpdir or os.environ.get("TMPDIR") or tempfile.gettempdir()
        self.platform = platform_name or platform.system()
        machine = platform.machine() or ""
        if machine in ("aarch64", "arm64"):
            machine = "arm64"
        elif machine in ("x86_64", "AMD64", "amd64"):
            machine = "x86_64"
        if self.platform == "Darwin" and machine == "x86_64":
            try:
                r = subprocess.run(["/usr/sbin/sysctl", "-n", "sysctl.proc_translated"],
                                   capture_output=True, text=True, timeout=5)
                if r.returncode == 0 and r.stdout.strip() == "1":
                    machine = "arm64"
            except Exception:
                pass
        self.arch = arch or machine or "unknown"
        self.uid = uid if uid is not None else getattr(os, "getuid", lambda: -1)()
        self.euid = euid if euid is not None else getattr(os, "geteuid", lambda: -1)()

    # --- filesystem ---
    def path_exists(self, p: Any) -> bool:
        return os.path.lexists(str(p))

    def is_dir(self, p: Any) -> bool:
        return os.path.isdir(str(p))

    def is_file(self, p: Any) -> bool:
        return os.path.isfile(str(p))

    def is_executable(self, p: Any) -> bool:
        if not os.path.isfile(str(p)):
            return False
        if os.name == "nt":
            return True
        return os.access(str(p), os.X_OK)

    def read_text(self, p: Any, limit: Optional[int] = None) -> Optional[str]:
        try:
            with open(str(p), "r", encoding="utf-8", errors="replace") as fh:
                return fh.read(limit) if limit else fh.read()
        except OSError:
            return None

    def read_plist(self, p: Any) -> Optional[dict]:
        try:
            with open(str(p), "rb") as fh:
                data = plistlib.load(fh)
            return data if isinstance(data, dict) else None
        except Exception:
            return None

    def sha256(self, p: Any) -> str:
        h = hashlib.sha256()
        with open(str(p), "rb") as fh:
            while True:
                chunk = fh.read(1024 * 1024)
                if not chunk:
                    break
                h.update(chunk)
        return h.hexdigest()

    def is_writable_dir(self, p: Any) -> bool:
        if os.path.isdir(str(p)):
            return os.access(str(p), os.W_OK)
        return os.access(str(Path(p).parent), os.W_OK)

    def which(self, name: str) -> Optional[str]:
        return shutil.which(name, path=DEFAULT_PATH)

    def base_env(self, extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
        # Allowlist only.  RENT_* credentials and every other ambient variable are dropped.
        env = {
            "PATH": DEFAULT_PATH,
            "HOME": str(self.home),
            "TMPDIR": str(self.tmpdir),
            "LANG": "en_US.UTF-8",
            "LC_ALL": "en_US.UTF-8",
        }
        if extra:
            for k, v in extra.items():
                env[str(k)] = str(v)
        return env

    # --- trust checks (root-owned, not tenant-writable) ---
    def _lstat(self, p: Any):
        try:
            return os.lstat(str(p))
        except OSError:
            return None

    def _dir_chain_trust(self, start: Path, what: str, errors: List[str]) -> None:
        cur = Path(start)
        while True:
            st = self._lstat(cur)
            if st is None:
                errors.append("%s-missing:%s" % (what, cur))
                break
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                errors.append("%s-not-real-directory:%s" % (what, cur))
                break
            if st.st_uid != 0 or (st.st_mode & 0o022):
                errors.append("%s-must-be-root-owned-not-writable:%s" % (what, cur))
                break
            if cur.parent == cur:
                break
            cur = cur.parent

    def bundle_trust(self, bundle_root: Any) -> dict:
        if not self.enforce_trust:
            return {"ok": True, "skipped": True, "errors": [], "filesChecked": 0}
        root = Path(bundle_root)
        errors: List[str] = []
        files = 0
        try:
            if self.home and (root == self.home or self.home in root.parents):
                errors.append("bundle-inside-tenant-home:%s" % root)
        except Exception:
            pass
        self._dir_chain_trust(root, "bundle-path", errors)
        if root.is_dir() and not root.is_symlink():
            try:
                for dirpath, dirnames, filenames in os.walk(str(root), followlinks=False):
                    for name in list(dirnames) + list(filenames):
                        fp = Path(dirpath) / name
                        st = self._lstat(fp)
                        files += 1
                        if st is None:
                            errors.append("bundle-entry-unreadable:%s" % fp)
                        elif stat.S_ISLNK(st.st_mode):
                            errors.append("bundle-symlink-not-trusted:%s" % fp)
                        elif stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode):
                            if st.st_uid != 0 or (st.st_mode & 0o022):
                                errors.append("bundle-entry-must-be-root-owned-not-writable:%s" % fp)
                        else:
                            errors.append("bundle-entry-not-regular:%s" % fp)
            except OSError as exc:
                errors.append("bundle-walk-failed:%s" % exc)
        return {"ok": not errors, "skipped": False, "errors": errors[:40], "errorCount": len(errors),
                "filesChecked": files}

    def admin_helper_trust(self, helper: Optional[str], sha256_expected: Optional[str] = None) -> dict:
        if not self.enforce_trust:
            return {"ok": True, "skipped": True, "errors": []}
        errors: List[str] = []
        if not helper:
            return {"ok": False, "errors": ["trusted-admin-helper-not-provided"], "sha256": None}
        p = Path(helper)
        st = self._lstat(p)
        if st is None:
            return {"ok": False, "errors": ["admin-helper-missing:%s" % p], "sha256": None}
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            errors.append("admin-helper-not-regular-file")
        elif st.st_uid != 0 or (st.st_mode & 0o022) or not os.access(str(p), os.X_OK):
            errors.append("admin-helper-must-be-root-owned-not-writable-executable")
        self._dir_chain_trust(p.parent, "admin-helper-path", errors)
        digest = None
        if sha256_expected:
            try:
                digest = self.sha256(p)
            except OSError:
                errors.append("admin-helper-unreadable")
            if digest and digest.lower() != sha256_expected.lower():
                errors.append("admin-helper-sha256-mismatch")
        return {"ok": not errors, "errors": errors, "sha256": digest}

    def install_record_trust(self, record_path: Any) -> dict:
        if not self.enforce_trust:
            return {"ok": True, "skipped": True, "present": os.path.lexists(str(record_path)), "errors": []}
        p = Path(record_path)
        if not os.path.lexists(str(p)):
            return {"ok": True, "present": False, "errors": []}
        errors: List[str] = []
        st = self._lstat(p)
        if st is None or stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            errors.append("install-record-not-regular-file")
        elif st.st_uid != 0 or (st.st_mode & 0o022):
            errors.append("install-record-must-be-root-owned-not-writable")
        self._dir_chain_trust(p.parent, "install-record-dir", errors)
        return {"ok": not errors, "present": True, "errors": errors[:10]}

    def write_install_record(self, record_path: Any, payload_bytes: bytes) -> Tuple[bool, Optional[str]]:
        """Persist the root-owned install record.  Only a trusted helper or root may do this."""
        p = Path(record_path)
        if self.euid == 0:
            try:
                p.parent.mkdir(parents=True, exist_ok=True)
                _atomic_write(p, payload_bytes.decode("utf-8"), 0o600)
                return True, None
            except OSError as exc:
                return False, "install-record-write-failed:%s" % exc
        helper = self.admin_helper
        if not helper:
            return False, "trusted-admin-helper-required-to-write-install-record"
        tmp_path = None
        try:
            fd, tmp_path = tempfile.mkstemp(prefix="rent-record-", suffix=".json", dir=str(self.tmpdir))
            with os.fdopen(fd, "wb") as fh:
                fh.write(payload_bytes)
            os.chmod(tmp_path, 0o600)
            r1 = self.admin_run(["/bin/mkdir", "-p", str(p.parent)], env=self.base_env(), timeout=ADMIN_TIMEOUT)
            if not r1.ok:
                return False, "install-record-mkdir-failed:rc=%s" % r1.rc
            r2 = self.admin_run(["/usr/bin/install", "-m", "600", "-o", "root", "-g", "wheel",
                                 str(tmp_path), str(p)], env=self.base_env(), timeout=ADMIN_TIMEOUT)
            if not r2.ok:
                return False, "install-record-install-failed:rc=%s" % r2.rc
            return True, None
        except OSError as exc:
            return False, "install-record-write-failed:%s" % exc
        finally:
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    # --- commands ---
    def run(self, argv: List[Any], env: Optional[Dict[str, str]] = None, cwd: Any = None,
            timeout: Optional[int] = None, input_text: Optional[str] = None,
            run_as: Optional[dict] = None) -> RunResult:
        """Run a command.  run_as={"uid": int, "gid": int} drops privileges when we are root.

        Only the trusted root executor uses run_as: the existing offline installers are run as
        the tenant user (never as root), while root only performs explicit admin operations.
        """
        cargv = [str(a) for a in argv]
        start = _now_monotonic()
        extra: Dict[str, Any] = {}
        if run_as:
            if self.euid != 0:
                return RunResult(cargv, 126, "", "run_as requires root executor", 0)
            extra = {"user": int(run_as["uid"]), "group": int(run_as["gid"]), "extra_groups": []}
        try:
            proc = subprocess.run(
                cargv,
                input=input_text,
                capture_output=True,
                text=True,
                errors="replace",
                env=env,
                cwd=str(cwd) if cwd else None,
                timeout=timeout,
                **extra,
            )
            return RunResult(cargv, proc.returncode, proc.stdout or "", proc.stderr or "",
                             int((_now_monotonic() - start) * 1000))
        except subprocess.TimeoutExpired as exc:
            out = exc.stdout if isinstance(exc.stdout, str) else (exc.stdout or b"").decode("utf-8", "replace")
            err = exc.stderr if isinstance(exc.stderr, str) else (exc.stderr or b"").decode("utf-8", "replace")
            return RunResult(cargv, 124, out, (err or "") + "\n[timeout after %ss]" % timeout,
                             int((_now_monotonic() - start) * 1000))
        except (OSError, ValueError) as exc:
            return RunResult(cargv, 127, "", "%s: %s" % (type(exc).__name__, exc),
                             int((_now_monotonic() - start) * 1000))

    def admin_run(self, argv: List[Any], env: Optional[Dict[str, str]] = None,
                  timeout: int = ADMIN_TIMEOUT) -> RunResult:
        cargv = [str(a) for a in argv]
        if self.admin_helper:
            return self.run([self.admin_helper] + cargv, env=env or self.base_env(), timeout=timeout)
        if self.euid == 0:
            # trusted root executor context
            return self.run(cargv, env=env or self.base_env(), timeout=timeout)
        # From-zero must not self-elevate a tenant-writable script through osascript; only a
        # root-controlled, hash-verified helper (or root executor) may perform admin commands.
        return RunResult(cargv, 126, "",
                         "trusted admin helper required; tenant-writable scripts must not self-elevate via osascript", 0)

    def home_owner(self, home_path: Any) -> Optional[Tuple[int, int]]:
        """Return (uid, gid) of the real tenant HOME directory, or None if not a real dir."""
        try:
            st = os.lstat(str(home_path))
        except OSError:
            return None
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            return None
        return int(st.st_uid), int(st.st_gid)

    def tenant_scratch_parent(self) -> str:
        """Directory under which a root-created, tenant-chowned scratch dir is placed."""
        if os.name == "posix" and self.platform == "Darwin" and self.euid == 0:
            # A root daemon's TMPDIR may be a root-only /var/folders path the tenant cannot
            # traverse; /private/tmp (macOS /tmp) is traversable and sticky.
            for candidate in ("/private/tmp", "/tmp"):
                if os.path.isdir(candidate):
                    return candidate
        return self.tmpdir

    # --- read-only probes ---
    def codesign_info(self, app_path: Any) -> dict:
        info: Dict[str, Any] = {
            "available": True, "valid": False, "teamId": None, "identifier": None,
            "signature": None, "error": None,
        }
        codesign = shutil.which("codesign", path=DEFAULT_PATH) or "/usr/bin/codesign"
        if not self.which("codesign"):
            info["available"] = False
            info["error"] = "codesign_not_found"
            return info
        verify = self.run([codesign, "--verify", "--deep", "--strict", str(app_path)],
                          env=self.base_env(), timeout=PROBE_TIMEOUT)
        info["valid"] = verify.ok
        if not verify.ok:
            info["error"] = redact((verify.stderr or verify.stdout or "codesign_verify_failed"), 300)
        dv = self.run([codesign, "-dv", "--verbose=4", str(app_path)],
                      env=self.base_env(), timeout=60)
        text = (dv.stdout or "") + "\n" + (dv.stderr or "")
        for line in text.splitlines():
            if line.startswith("TeamIdentifier="):
                value = line.split("=", 1)[1].strip()
                info["teamId"] = None if value in ("not set", "") else value
            elif line.startswith("Identifier="):
                info["identifier"] = line.split("=", 1)[1].strip()
            elif line.startswith("Signature="):
                info["signature"] = line.split("=", 1)[1].strip()
        return info

    def launchctl_loaded(self, label: str) -> bool:
        res = self.run(["/bin/launchctl", "print", "gui/%s/%s" % (self.uid, label)],
                       env=self.base_env(), timeout=20)
        return res.ok

    def process_running(self, pattern: str) -> bool:
        res = self.run(["/usr/bin/pgrep", "-f", pattern], env=self.base_env(), timeout=20)
        return res.ok


class FixtureSystem(RealSystem):
    """Read-only simulation used by --test-fixture (CLI inspect/plan only).

    File operations hit the fixture directory for real; results that would normally come
    from macOS commands are read from a small JSON probe file (--fixture-probe or
    <simulate-root>/fixture-probe.json).  No installer is ever executed by this class.
    """

    enforce_trust = False

    def __init__(self, home: Path, probe: Optional[dict] = None, tmpdir: Optional[str] = None):
        probe = probe or {}
        super().__init__(home=home, tmpdir=tmpdir, platform_name=probe.get("platform", "Darwin"),
                         arch=probe.get("arch", "arm64"), uid=probe.get("uid", 501),
                         euid=probe.get("euid", 501))
        self.probe = probe
        self.admin_helper = None

    def codesign_info(self, app_path: Any) -> dict:
        apps = self.probe.get("apps") or {}
        entry = apps.get(str(app_path))
        if entry is None:
            return {"available": True, "valid": False, "teamId": None, "identifier": None,
                    "signature": None, "error": "fixture_probe_has_no_entry"}
        return {
            "available": True,
            "valid": bool(entry.get("valid")),
            "teamId": entry.get("teamId"),
            "identifier": entry.get("identifier") or entry.get("bundleId"),
            "signature": entry.get("signature"),
            "error": None if entry.get("valid") else (entry.get("error") or "fixture_invalid"),
        }

    def which(self, name: str) -> Optional[str]:
        if name == "swiftc":
            return self.probe.get("swiftc")
        return super().which(name)

    def launchctl_loaded(self, label: str) -> bool:
        table = self.probe.get("launchctl") or {}
        return bool(table.get(label) or table.get("gui/%s/%s" % (self.uid, label)))

    def process_running(self, pattern: str) -> bool:
        table = self.probe.get("processes") or {}
        if pattern in table:
            return bool(table[pattern])
        return bool(table.get(CONSOLE_EXE))

    def run(self, argv: List[Any], env: Optional[Dict[str, str]] = None, cwd: Any = None,
            timeout: Optional[int] = None, input_text: Optional[str] = None) -> RunResult:
        cargv = [str(a) for a in argv]
        if "--version" in cargv:
            table = self.probe.get("versions") or {}
            entry = table.get(cargv[0]) or table.get(Path(cargv[0]).name)
            if isinstance(entry, str):
                return RunResult(cargv, 0, entry, "", 1)
            if isinstance(entry, dict):
                return RunResult(cargv, int(entry.get("rc", 0)), entry.get("stdout", ""),
                                 entry.get("stderr", ""), 1)
            return RunResult(cargv, 127, "", "fixture: version not configured", 1)
        return RunResult(cargv, 126, "", "fixture system refuses to execute commands", 1)

    def admin_run(self, argv: List[Any], env: Optional[Dict[str, str]] = None,
                  timeout: int = ADMIN_TIMEOUT) -> RunResult:
        return RunResult([str(a) for a in argv], 126, "", "fixture system refuses admin commands", 1)


# ---------------------------------------------------------------------------
# deploy bundle
# ---------------------------------------------------------------------------

@dataclass
class Bundle:
    root: Path
    payload: Path
    manifest: Dict[str, str]
    required: Dict[str, bool]
    sha256sums: Dict[str, str]
    errors: List[str] = field(default_factory=list)
    missing_files: List[str] = field(default_factory=list)
    script_hashes: Dict[str, str] = field(default_factory=dict)

    @property
    def bundle_id(self) -> str:
        return self.manifest.get("BUNDLE_ID", "")

    @property
    def manifest_ok(self) -> bool:
        return not self.errors

    def exists(self, rel: str) -> bool:
        return bool(self.required.get(rel, False))

    def versions(self) -> Dict[str, Optional[str]]:
        return {
            "dsh": self.manifest.get("DSH_VERSION"),
            "codex": self.manifest.get("CODEX_CLI_VERSION"),
            "claude": self.manifest.get("CLAUDE_CLI_VERSION"),
            "node": self.manifest.get("NODE_VERSION"),
        }

    def to_json(self) -> dict:
        return {
            "path": str(self.root),
            "payload": str(self.payload),
            "bundleId": self.bundle_id,
            "format": self.manifest.get("FORMAT"),
            "arch": self.manifest.get("ARCH"),
            "versions": self.versions(),
            "hasDshDesktop": self.manifest.get("HAS_DSH_DESKTOP") == "1",
            "valid": self.manifest_ok,
            "errors": list(self.errors),
            "missingFiles": list(self.missing_files),
            "scriptSha256": dict(self.script_hashes),
        }


_BUNDLE_REQUIRED_EXTRA = (
    "install-ai-tools.sh",
    "payload/manifest.env",
    "payload/SHA256SUMS",
    "payload/npm-cache.tar.gz",
    "install-antigravity.command",
    "antigravity/Antigravity-IDE-arm64.dmg",
    "antigravity/Antigravity-Desktop-arm64.dmg",
    "rent-agent/mac-console/build-app.command",
    "rent-agent/mac-console/install-console.command",
    "rent-agent/mac-console/Info.plist",
    "rent-agent/mac-console/RentConsoleApp.swift",
    "rent-agent/mac-console/com.cathe.rentagent.console.plist",
)
_VERSION_RE = re.compile(r"^[0-9A-Za-z._-]+$")
_SUM_RE = re.compile(r"^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$")


def _bundle_files(bundle_root: Path, manifest: Dict[str, str]) -> Dict[str, Path]:
    payload = bundle_root / "payload"
    files: Dict[str, Path] = {}
    for rel in _BUNDLE_REQUIRED_EXTRA:
        files[rel] = bundle_root / rel
    node = manifest.get("NODE_VERSION", "")
    files["payload/node/node-v%s-darwin-arm64.tar.gz" % node] = payload / "node" / ("node-v%s-darwin-arm64.tar.gz" % node)
    files["payload/desktop/Codex-arm64.dmg"] = payload / "desktop" / "Codex-arm64.dmg"
    files["payload/desktop/Claude-Desktop.dmg"] = payload / "desktop" / "Claude-Desktop.dmg"
    files["payload/desktop/DSH-arm64.dmg"] = payload / "desktop" / "DSH-arm64.dmg"
    return files


def load_bundle(system: RealSystem, bundle_root: Path) -> Bundle:
    bundle_root = Path(bundle_root)
    payload = bundle_root / "payload"
    errors: List[str] = []
    manifest: Dict[str, str] = {}
    sums: Dict[str, str] = {}
    if not bundle_root.is_dir():
        errors.append("bundle directory not found: %s" % bundle_root)
        return Bundle(bundle_root, payload, manifest, {}, sums, errors, [])
    manifest_text = system.read_text(payload / "manifest.env") if system.is_file(payload / "manifest.env") else None
    if manifest_text is None:
        errors.append("payload/manifest.env is missing or unreadable")
    else:
        for raw in manifest_text.splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            manifest[key.strip()] = value.strip()
        for key in ("FORMAT", "ARCH", "NODE_VERSION", "DSH_VERSION", "CODEX_CLI_VERSION",
                    "CLAUDE_CLI_VERSION", "HAS_DSH_DESKTOP"):
            if not manifest.get(key):
                errors.append("manifest.env missing %s" % key)
        if manifest.get("FORMAT") and manifest.get("FORMAT") != "1":
            errors.append("unsupported FORMAT=%s (need 1)" % manifest.get("FORMAT"))
        if manifest.get("ARCH") and manifest.get("ARCH") != "arm64":
            errors.append("unsupported payload ARCH=%s (need arm64)" % manifest.get("ARCH"))
        for key in ("NODE_VERSION", "DSH_VERSION", "CODEX_CLI_VERSION", "CLAUDE_CLI_VERSION"):
            value = manifest.get(key)
            if value and not _VERSION_RE.match(value):
                errors.append("invalid version in manifest %s=%r" % (key, value))
        if manifest.get("HAS_DSH_DESKTOP") not in (None, "0", "1"):
            errors.append("invalid HAS_DSH_DESKTOP=%r" % manifest.get("HAS_DSH_DESKTOP"))
        if manifest.get("NPM_REGISTRY") and not manifest.get("NPM_REGISTRY", "").startswith("https://"):
            errors.append("NPM_REGISTRY must be https")
    sums_text = system.read_text(payload / "SHA256SUMS") if system.is_file(payload / "SHA256SUMS") else None
    if sums_text is None:
        errors.append("payload/SHA256SUMS is missing or unreadable")
    else:
        for raw in sums_text.splitlines():
            m = _SUM_RE.match(raw.strip())
            if m:
                sums[m.group(2).strip()] = m.group(1).lower()
        if not sums:
            errors.append("payload/SHA256SUMS contains no usable entries")
    files = _bundle_files(bundle_root, manifest)
    required: Dict[str, bool] = {}
    missing: List[str] = []
    for rel, path in files.items():
        exists = system.is_file(path)
        required[rel] = exists
        if not exists:
            missing.append(rel)
    script_hashes: Dict[str, str] = {}
    for rel in ("install-ai-tools.sh", "install-antigravity.command",
                "rent-agent/mac-console/build-app.command", "rent-agent/mac-console/install-console.command"):
        p = bundle_root / rel
        if system.is_file(p):
            try:
                script_hashes[rel] = system.sha256(p)
            except OSError:
                script_hashes[rel] = "unreadable"
    if missing and not any("manifest.env" in e for e in errors):
        # Missing files are handled per component (uninstall must not run for missing payload).
        pass
    return Bundle(bundle_root, payload, manifest, required, sums, errors, missing, script_hashes)


def check_payload_hashes(system: RealSystem, bundle: Bundle, full: bool) -> dict:
    mismatches: List[dict] = []
    checked = 0
    if full:
        targets = list(bundle.sha256sums.items())
    else:
        targets = [(rel, h) for rel, h in bundle.sha256sums.items()
                   if rel in ("manifest.env", "node/SHASUMS256.txt")]
    for rel, expected in targets:
        path = bundle.payload / rel
        checked += 1
        if not system.is_file(path):
            mismatches.append({"file": "payload/" + rel, "reason": "missing"})
            continue
        try:
            actual = system.sha256(path).lower()
        except OSError as exc:
            mismatches.append({"file": "payload/" + rel, "reason": "unreadable", "error": str(exc)})
            continue
        if actual != expected:
            mismatches.append({"file": "payload/" + rel, "reason": "sha256_mismatch",
                               "expected": expected, "actual": actual})
    if full:
        for item in ANTIGRAVITY:
            path = bundle.root / item["dmg"]
            checked += 1
            if not system.is_file(path):
                mismatches.append({"file": item["dmg"], "reason": "missing"})
                continue
            try:
                actual = system.sha256(path).lower()
            except OSError as exc:
                mismatches.append({"file": item["dmg"], "reason": "unreadable", "error": str(exc)})
                continue
            if actual != item["sha256"]:
                mismatches.append({"file": item["dmg"], "reason": "sha256_mismatch",
                                   "expected": item["sha256"], "actual": actual})
    return {
        "mode": "full" if full else "quick",
        "ok": not mismatches,
        "checked": checked,
        "hashCheck": "performed" if full else "deferred_to_apply",
        "mismatches": mismatches,
    }


# ---------------------------------------------------------------------------
# detection probes
# ---------------------------------------------------------------------------

def _blocker(code: str, component: str, message: str, scope: str = "global",
             components: Optional[List[str]] = None) -> dict:
    comps = list(components) if components else [component]
    return {"code": code, "component": component, "components": comps,
            "scope": scope, "message": message}


def _extract_cli_version(output: str) -> Optional[str]:
    for raw in output.replace("\r", "\n").split("\n"):
        line = raw.strip()
        if not line:
            continue
        low = line.lower()
        if low.startswith("error") or "not installed" in low or "command not found" in low or "not found" in low:
            return None
        return line[:200]
    return None


def _version_matches(observed: Optional[str], expected: Optional[str]) -> bool:
    if not observed or not expected:
        return False
    return expected in observed


def probe_cli(system: RealSystem, paths: Paths, name: str, expected_version: Optional[str]) -> dict:
    wrapper = paths.system_bin / name
    root = paths.system_root
    target = root / "bin" / name
    wrapper_present = system.path_exists(wrapper)
    target_present = system.is_file(target)
    text = system.read_text(wrapper, 4096) if wrapper_present else ""
    text = text or ""
    marker = "# rent-agent-managed-cli" in text
    refs_root = str(root) in text
    target_matches = ("exec %s/bin/%s" % (root, name)) in text or ("exec %s" % target) in text
    target_ok = target_present and system.is_executable(target)
    wrapper_exec = wrapper_present and system.is_executable(wrapper)
    managed = bool(wrapper_present and marker and target_matches)
    evidence: List[str] = []

    exe: Optional[Path] = None
    if wrapper_exec:
        exe = wrapper
    elif target_ok:
        exe = target
    observed = None
    version_rc = None
    if exe is not None:
        res = system.run([str(exe), "--version"], env=system.base_env(), timeout=VERSION_TIMEOUT)
        version_rc = res.rc
        observed = _extract_cli_version((res.stdout or "") + "\n" + (res.stderr or "")) if res.ok else None

    if wrapper_present and not marker:
        evidence.append("wrapper_without_managed_marker")
    if wrapper_present and marker and not target_matches:
        evidence.append("managed_wrapper_target_mismatch")
    if target_present and not target_ok:
        evidence.append("target_not_executable")
    if target_present and not wrapper_present:
        evidence.append("managed_root_target_without_wrapper")
    if exe is not None and version_rc is not None:
        evidence.append("version_probe_rc:%s" % version_rc)
    if observed:
        evidence.append("observed_version:%s" % observed)
    if wrapper_present and marker and target_matches and target_ok and observed:
        evidence.append("expected_version_match" if _version_matches(observed, expected_version) else "expected_version_mismatch")

    if managed:
        managed_state = "managed"
        if target_ok and observed and _version_matches(observed, expected_version):
            health = "ok"
        else:
            health = "degraded"
            if not target_ok:
                evidence.append("managed_target_missing_or_not_executable")
            elif observed is None:
                evidence.append("version_command_failed")
    elif wrapper_present:
        health = "unmanaged" if not marker or not target_matches else "degraded"
        managed_state = "unmanaged"
        if not marker:
            evidence.append("unmanaged_cli_wrapper")
    elif target_present:
        managed_state = "unknown"
        health = "degraded"
    else:
        managed_state = "absent"
        health = "missing"

    present = bool(wrapper_present or target_present)
    return {
        "id": name,
        "family": name,
        "kind": "cli",
        "label": CLI_LABEL.get(name, name),
        "path": str(wrapper),
        "wrapperPath": str(wrapper),
        "targetPath": str(target),
        "wrapperPresent": bool(wrapper_present),
        "targetPresent": bool(target_present),
        "wrapperMarker": bool(marker),
        "wrapperReferencesRoot": bool(refs_root),
        "present": present,
        "managed": bool(managed),
        "managedState": managed_state,
        "version": observed,
        "expectedVersion": expected_version,
        "health": health,
        "evidence": evidence,
    }


def _probe_one_app(system: RealSystem, app_path: Path, expected_team: Optional[str],
                   expected_bundle_id: Optional[str], artifact_id: str = "",
                   record_entry: Optional[dict] = None, adopt_verified: bool = False) -> dict:
    present = system.is_dir(app_path) or system.path_exists(app_path)
    result: Dict[str, Any] = {
        "path": str(app_path),
        "present": bool(present),
        "managed": False,
        "managedState": "absent",
        "version": None,
        "bundleId": None,
        "teamId": None,
        "expectedTeamId": expected_team,
        "expectedBundleId": expected_bundle_id,
        "codesignValid": None,
        "signature": None,
        "health": "missing",
        "evidence": [],
        "recorded": False,
        "adopted": False,
    }
    if not present:
        return result
    evidence: List[str] = []
    plist_path = app_path / "Contents" / "Info.plist"
    plist = system.read_plist(plist_path) if system.is_file(plist_path) else None
    if not isinstance(plist, dict):
        evidence.append("info_plist_missing_or_unreadable")
        plist = {}
    version = plist.get("CFBundleShortVersionString")
    bundle_id = plist.get("CFBundleIdentifier")
    executable = plist.get("CFBundleExecutable")
    result["version"] = str(version) if version is not None else None
    result["bundleId"] = str(bundle_id) if bundle_id is not None else None
    exe_ok = False
    if isinstance(executable, str) and executable:
        exe_ok = system.is_file(app_path / "Contents" / "MacOS" / executable)
    if not exe_ok:
        evidence.append("bundle_executable_missing")
    cs = system.codesign_info(app_path)
    if not cs.get("available", True):
        result["managedState"] = "unknown"
        result["health"] = "unknown"
        result["codesignValid"] = False
        evidence.append("codesign_unavailable")
        result["evidence"] = evidence
        return result
    valid = bool(cs.get("valid"))
    team = cs.get("teamId")
    identifier = cs.get("identifier") or bundle_id
    result["codesignValid"] = valid
    result["teamId"] = team
    result["signature"] = cs.get("signature")
    team_ok = expected_team is None or team == expected_team
    bundle_ok = expected_bundle_id is None or identifier == expected_bundle_id
    if valid:
        evidence.append("codesign_verified")
    else:
        evidence.append("codesign_invalid")
        if cs.get("error"):
            evidence.append("codesign_error:%s" % redact(cs.get("error"), 160))
    if expected_team is not None:
        evidence.append("team_id_ok" if team == expected_team else "team_id_mismatch:%s" % (team or "none"))
    if expected_bundle_id is not None:
        evidence.append("bundle_id_ok" if bundle_ok else "bundle_id_mismatch:%s" % (identifier or "none"))
    signature_ok = bool(valid and team_ok and bundle_ok and exe_ok)
    recorded = False
    if signature_ok and isinstance(record_entry, dict):
        if record_entry.get("path") == str(app_path):
            rec_bid = record_entry.get("bundleId")
            rec_team = record_entry.get("teamId")
            bid_ok = (not rec_bid) or rec_bid == (identifier or bundle_id)
            team_ok_rec = (not rec_team) or rec_team == team
            recorded = bool(bid_ok and team_ok_rec)
    result["recorded"] = recorded
    if signature_ok and recorded:
        result["adopted"] = False
        evidence.append("managed_by_install_record")
    elif signature_ok and adopt_verified:
        result["adopted"] = True
        evidence.append("managed_by_adopted_signature")
    managed = bool(signature_ok and (recorded or adopt_verified))
    if managed:
        result["managed"] = True
        result["managedState"] = "managed"
        result["health"] = "ok"
        result["evidence"] = evidence
    elif signature_ok and not recorded:
        # Correct vendor signature at the managed path is NOT enough: without a root-owned
        # install record (or explicit adoption) this could be the tenant's own official app.
        result["managed"] = False
        result["managedState"] = "unknown"
        result["health"] = "unknown"
        evidence.append("app_without_managed_install_record")
        result["evidence"] = evidence
    else:
        result["managed"] = False
        result["managedState"] = "unmanaged"
        result["health"] = "unmanaged"
        result["evidence"] = evidence
    return result


def probe_app_candidates(system: RealSystem, artifact_id: str, family: str, label: str,
                         candidate_paths: List[Path], expected_team: Optional[str],
                         expected_bundle_id: Optional[str] = None,
                         expected_version: Optional[str] = None,
                         record_entry: Optional[dict] = None,
                         adopt_verified: bool = False) -> dict:
    candidates = [_probe_one_app(system, p, expected_team, expected_bundle_id, artifact_id,
                                 record_entry, adopt_verified) for p in candidate_paths]
    present = [c for c in candidates if c["present"]]
    artifact: Dict[str, Any] = {
        "id": artifact_id,
        "family": family,
        "kind": "app",
        "label": label,
        "path": str(candidate_paths[0]),
        "candidates": candidates,
        "present": bool(present),
        "managed": False,
        "managedState": "absent",
        "version": None,
        "expectedVersion": expected_version,
        "expectedTeamId": expected_team,
        "expectedBundleId": expected_bundle_id,
        "teamId": None,
        "bundleId": None,
        "health": "missing",
        "evidence": [],
        "recorded": False,
        "adopted": False,
    }
    if not present:
        return artifact
    all_managed = all(c["managed"] for c in present)
    any_unknown = any(c["managedState"] == "unknown" for c in present)
    chosen = present[0]
    artifact.update({
        "path": chosen["path"],
        "version": chosen["version"],
        "teamId": chosen["teamId"],
        "bundleId": chosen["bundleId"],
        "present": True,
        "managed": bool(all_managed and not any_unknown),
        "managedState": "managed" if (all_managed and not any_unknown) else ("unknown" if any_unknown else "unmanaged"),
        "recorded": bool(all(c.get("recorded") for c in present)),
        "adopted": bool(any(c.get("adopted") for c in present)),
    })
    artifact["health"] = "ok" if artifact["managed"] else ("unknown" if artifact["managedState"] == "unknown" else "unmanaged")
    for c in present:
        artifact["evidence"].extend(["%s:%s" % (Path(c["path"]).name, ev) for ev in c["evidence"]])
    if not all_managed:
        for c in present:
            if not c["managed"]:
                artifact["evidence"].append("present_but_not_managed:%s" % c["path"])
    return artifact


def analyze_cli_tree(system: RealSystem, paths: Paths, cli: Dict[str, dict]) -> dict:
    root = paths.system_root
    root_exists = system.is_dir(root)
    layout = (
        system.is_dir(root / "share" / "rent-agent-ai-tools")
        or (system.is_dir(root / "bin") and any(system.is_file(root / "bin" / n) for n in AI_FAMILIES))
    )
    managed_wrappers = [f for f in AI_FAMILIES if cli[f]["managedState"] == "managed"]
    root_managed = bool(root_exists and (layout or managed_wrappers))
    unmanaged_ref = [f for f in AI_FAMILIES
                     if cli[f]["present"] and cli[f]["managedState"] != "managed"
                     and cli[f].get("wrapperReferencesRoot")]
    unmanaged_wrappers = [f for f in AI_FAMILIES if cli[f]["present"] and cli[f]["managedState"] != "managed"]
    return {
        "root": str(root),
        "rootExists": bool(root_exists),
        "rootLooksManaged": bool(root_managed),
        "managedWrappers": managed_wrappers,
        "unmanagedWrappers": unmanaged_wrappers,
        "unmanagedWrappersReferencingRoot": unmanaged_ref,
    }


def probe_console_service(system: RealSystem, paths: Paths) -> dict:
    plist = paths.launch_agents_dir / (CONSOLE_LABEL + ".plist")
    legacy = paths.launch_agents_dir / (CONSOLE_LEGACY_LABEL + ".plist")
    plist_present = system.is_file(plist)
    loaded = system.launchctl_loaded(CONSOLE_LABEL)
    process_running = system.process_running("/Applications/%s/Contents/MacOS/%s" % (CONSOLE_APP, CONSOLE_EXE))
    if not process_running:
        process_running = system.process_running(CONSOLE_EXE)
    legacy_present = system.is_file(legacy)
    health = "ok" if (plist_present and loaded and process_running) else ("missing" if not plist_present and not loaded else "degraded")
    return {
        "label": CONSOLE_LABEL,
        "plistPath": str(plist),
        "plistPresent": bool(plist_present),
        "loaded": bool(loaded),
        "processRunning": bool(process_running),
        "legacyPlistPath": str(legacy),
        "legacyPlistPresent": bool(legacy_present),
        "health": health,
    }


def _component_health(artifacts: List[dict], kind: str) -> Tuple[bool, bool, str, str]:
    """Return (present, managed, managedState, health) for a family component."""
    if kind == "console":
        art = artifacts[0]
        svc = art.get("service") or {}
        present = bool(art["present"] and svc.get("plistPresent"))
        managed = bool(art["managed"])
        state = art["managedState"]
        if art["health"] == "ok" and managed and svc.get("plistPresent") and svc.get("loaded") and svc.get("processRunning"):
            health = "ok"
        elif not art["present"] and not svc.get("plistPresent") and not svc.get("loaded"):
            health = "missing"
        elif state in ("unmanaged", "unknown"):
            health = state
        else:
            health = "degraded"
        return present, managed, state, health
    present = all(a["present"] for a in artifacts)
    managed = all(a["managed"] for a in artifacts if a["present"]) and any(a["present"] for a in artifacts) \
        and not any(a["managedState"] in ("unmanaged", "unknown") for a in artifacts if a["present"])
    if any(a["managedState"] == "unmanaged" for a in artifacts):
        state = "unmanaged"
    elif any(a["managedState"] == "unknown" for a in artifacts):
        state = "unknown"
    elif any(a["present"] for a in artifacts):
        state = "managed"
    else:
        state = "absent"
    if all(a["health"] == "ok" for a in artifacts):
        health = "ok"
    elif not any(a["present"] for a in artifacts):
        health = "missing"
    elif state == "unmanaged":
        health = "unmanaged"
    elif state == "unknown":
        health = "unknown"
    else:
        health = "degraded"
    return present, managed, state, health


def load_install_record(system: RealSystem, paths: Paths) -> dict:
    """Read the root-owned install record that proves which apps are managed.

    A vendor-signed app at /Applications is NOT managed by itself: the tenant may have
    installed it.  Only an entry in this root-owned record (or explicit --adopt-verified-apps)
    makes it managed.  Missing record = empty (no managed apps); untrusted/invalid record
    disables app management and blocks.
    """
    info: Dict[str, Any] = {
        "path": str(paths.install_record),
        "present": False,
        "trusted": True,
        "errors": [],
        "artifacts": {},
        "clis": {},
        "updatedAt": None,
    }
    if not system.is_file(paths.install_record):
        return info
    info["present"] = True
    trust = system.install_record_trust(paths.install_record)
    info["trusted"] = bool(trust.get("ok"))
    info["errors"] = list(trust.get("errors", []))
    if not info["trusted"]:
        return info
    try:
        data = json.loads(system.read_text(paths.install_record) or "")
    except (ValueError, TypeError):
        info["errors"].append("install-record-invalid-json")
        info["trusted"] = False
        return info
    if not isinstance(data, dict) or data.get("kind") != INSTALL_RECORD_KIND \
            or data.get("schemaVersion") != SCHEMA_VERSION:
        info["errors"].append("install-record-unsupported-schema")
        info["trusted"] = False
        return info
    arts = data.get("artifacts")
    clis = data.get("clis")
    if isinstance(arts, dict):
        info["artifacts"] = {k: v for k, v in arts.items() if isinstance(v, dict)}
    if isinstance(clis, dict):
        info["clis"] = clis
    info["updatedAt"] = data.get("updatedAt")
    return info


def build_install_record(system: RealSystem, paths: Paths, bundle: Bundle,
                         inventory: dict, run_id: Optional[str] = None) -> dict:
    """Build a record from a trusted inventory (managed apps + managed CLI wrappers only)."""
    artifacts: Dict[str, dict] = {}
    for art in inventory.get("apps", []):
        if art.get("present") and art.get("managedState") == "managed" and art.get("managed"):
            artifacts[art["id"]] = {
                "path": art["path"],
                "family": art["family"],
                "bundleId": art.get("bundleId"),
                "teamId": art.get("teamId"),
                "version": art.get("version"),
            }
    clis: Dict[str, dict] = {}
    for tool in inventory.get("tools", []):
        if tool.get("managedState") == "managed" and tool.get("managed"):
            clis[tool["id"]] = {"wrapper": tool.get("wrapperPath"), "target": tool.get("targetPath")}
    return {
        "schemaVersion": SCHEMA_VERSION,
        "kind": INSTALL_RECORD_KIND,
        "updatedAt": utc_now(),
        "runId": run_id,
        "bundleId": bundle.bundle_id,
        "bundlePath": str(bundle.root),
        "artifacts": artifacts,
        "clis": clis,
    }


def _artifact_ids_for_components(components: Iterable[str]) -> List[str]:
    out: List[str] = []
    for f in components:
        if f in AI_FAMILIES:
            out.append("%s-desktop" % f)
        elif f == "antigravity":
            out.extend([item["artifact"] for item in ANTIGRAVITY])
        elif f == "console":
            out.append("console")
    return out


def build_inventory(system: RealSystem, paths: Paths, bundle: Bundle,
                    select: Optional[Iterable[str]] = None,
                    adopt_verified: bool = False,
                    adopt_artifacts: Optional[Iterable[str]] = None) -> dict:
    select_list = [f for f in FAMILIES if f in set(select or FAMILIES)]
    versions = bundle.versions()
    record = load_install_record(system, paths)
    rec_ok = bool(record.get("trusted"))
    rec_arts = record.get("artifacts", {}) if rec_ok else {}
    adopt_ids = set(adopt_artifacts or [])

    def adopt_for(artifact_id: str) -> bool:
        return bool(adopt_verified or artifact_id in adopt_ids)

    cli = {f: probe_cli(system, paths, f, versions.get(f)) for f in AI_FAMILIES}
    cli_tree = analyze_cli_tree(system, paths, cli)
    apps: List[dict] = []
    by_id: Dict[str, dict] = {}
    for fam in AI_FAMILIES:
        names = [APP_PRIMARY[fam]] + list(APP_ALT.get(fam, ()))
        art = probe_app_candidates(system, "%s-desktop" % fam, fam, APP_LABEL[fam],
                                   [paths.apps_dir / n for n in names], TEAMS[fam],
                                   record_entry=rec_arts.get("%s-desktop" % fam),
                                   adopt_verified=adopt_for("%s-desktop" % fam))
        apps.append(art)
        by_id[art["id"]] = art
    for item in ANTIGRAVITY:
        art = probe_app_candidates(system, item["artifact"], "antigravity", item["label"],
                                   [paths.apps_dir / item["app"]], TEAMS["antigravity"],
                                   record_entry=rec_arts.get(item["artifact"]),
                                   adopt_verified=adopt_for(item["artifact"]))
        apps.append(art)
        by_id[art["id"]] = art
    console_art = probe_app_candidates(system, "console", "console", APP_LABEL["console"],
                                       [paths.apps_dir / CONSOLE_APP], None, CONSOLE_BUNDLE_ID,
                                       record_entry=rec_arts.get("console"),
                                       adopt_verified=adopt_for("console"))
    svc = probe_console_service(system, paths)
    console_art["service"] = svc
    if console_art["present"] and console_art["health"] == "ok":
        if not (svc["plistPresent"] and svc["loaded"] and svc["processRunning"]):
            console_art["health"] = "degraded"
    elif not console_art["present"] and (svc["plistPresent"] or svc["loaded"]):
        console_art["health"] = "degraded"
    apps.append(console_art)
    by_id["console"] = console_art

    components: List[dict] = []
    for fam in FAMILIES:
        if fam == "console":
            arts = [console_art]
            present, managed, state, health = _component_health(arts, fam)
            version = console_art.get("version")
            expected = None
            artifact_ids = ["console"]
        elif fam == "antigravity":
            arts = [by_id["antigravity-ide"], by_id["antigravity-desktop"]]
            present, managed, state, health = _component_health(arts, fam)
            version = next((a.get("version") for a in arts if a.get("version")), None)
            expected = None
            artifact_ids = [a["id"] for a in arts]
        else:
            arts = [cli[fam], by_id["%s-desktop" % fam]]
            present, managed, state, health = _component_health(arts, fam)
            version = cli[fam].get("version") or by_id["%s-desktop" % fam].get("version")
            expected = versions.get(fam)
            artifact_ids = [a["id"] for a in arts]
        components.append({
            "id": fam,
            "label": FAMILY_LABEL[fam],
            "selected": fam in select_list,
            "present": present,
            "managed": managed,
            "managedState": state,
            "health": health,
            "version": version,
            "expectedVersion": expected,
            "artifacts": artifact_ids,
            "blockers": [],
            "action": None,
        })
    comp_map = {c["id"]: c for c in components}

    # --- detection blockers (these also make inspect fail closed) ---
    blockers: List[dict] = []
    if system.platform != "Darwin":
        blockers.append(_blocker("unsupported_platform", "bundle",
                                 "managed reinstall requires macOS (Darwin); current platform is %s" % system.platform,
                                 "global", list(FAMILIES)))
    if system.arch != "arm64":
        blockers.append(_blocker("unsupported_arch", "bundle",
                                 "offline payload is arm64 only; current arch is %s" % system.arch,
                                 "global", list(FAMILIES)))
    for e in bundle.errors:
        blockers.append(_blocker("bundle_invalid", "bundle", e, "global", list(FAMILIES)))
    if record.get("present") and not record.get("trusted"):
        blockers.append(_blocker("install_record_untrusted", "bundle",
                                 "managed install record is not a trusted root-owned file or has invalid schema: %s"
                                 % (", ".join(record.get("errors", [])) or paths.install_record),
                                 "global", list(FAMILIES)))
    for fam in AI_FAMILIES:
        # A wrapper that exists without a valid marker/target is a conflict.  A target left
        # behind under the managed root without a wrapper is repairable residue (no blocker).
        if cli[fam]["wrapperPresent"] and cli[fam]["managedState"] != "managed":
            code = "unmanaged_cli_wrapper" if cli[fam]["managedState"] == "unmanaged" else "cli_management_unknown"
            blockers.append(_blocker(code, fam,
                                     "%s exists at %s but is not a confirmed managed CLI" % (fam, cli[fam]["path"]),
                                     "cli", [fam]))
    if cli_tree["rootExists"] and not cli_tree["rootLooksManaged"]:
        blockers.append(_blocker("managed_cli_root_state_unknown", "ai-cli",
                                 "managed CLI root %s exists but has no managed layout/marker; refusing to touch it" % paths.system_root,
                                 "cli", list(AI_FAMILIES)))
    for art in apps:
        fam = art["family"]
        ev = art.get("evidence") or []
        no_record = any("app_without_managed_install_record" in e for e in ev)
        if fam == "console":
            if art["present"] and art["managedState"] not in ("managed",):
                code = ("unmanaged_console_app" if art["managedState"] == "unmanaged"
                        else ("console_without_managed_install_record" if no_record else "console_management_unknown"))
                blockers.append(_blocker(code, "console",
                                         "%s exists but is not a confirmed managed console app (root-owned install record required)"
                                         % art["path"],
                                         "console", ["console"]))
            continue
        if art["present"] and art["managedState"] not in ("managed",):
            # For codex, only the chosen representative is reported; any unmanaged candidate blocks.
            bad = [c["path"] for c in art.get("candidates", []) if c["present"] and not c["managed"]]
            if no_record:
                code = "app_without_managed_install_record"
            else:
                code = "unmanaged_app_at_managed_path" if art["managedState"] == "unmanaged" else "app_management_unknown"
            if fam == "antigravity":
                scope = "antigravity"
                comps = ["antigravity"]
            else:
                scope = "desktop"
                comps = [fam]
            blockers.append(_blocker(code, comps[0],
                                     "app(s) at managed path are not confirmed managed (root-owned install record + signature required): %s"
                                     % ", ".join(bad or [art["path"]]),
                                     scope, comps))
    # dedupe
    seen = set()
    uniq: List[dict] = []
    for b in blockers:
        key = (b["code"], tuple(b["components"]), b["message"])
        if key in seen:
            continue
        seen.add(key)
        uniq.append(b)
    blockers = uniq
    for b in blockers:
        for cid in b["components"]:
            if cid in comp_map and b["code"] not in comp_map[cid]["blockers"]:
                comp_map[cid]["blockers"].append(b["code"])

    # --- summaries ---
    selected_comps = [c for c in components if c["selected"]]
    present_arts: List[dict] = []
    for c in selected_comps:
        if c["id"] == "console":
            present_arts.append(console_art)
        elif c["id"] == "antigravity":
            present_arts.extend([by_id["antigravity-ide"], by_id["antigravity-desktop"]])
        else:
            present_arts.extend([cli[c["id"]], by_id["%s-desktop" % c["id"]]])
    present_arts = [a for a in present_arts if a["present"]]
    installed = all(c["present"] for c in selected_comps)
    healthy = all(c["health"] == "ok" for c in selected_comps)
    managed_top = bool(present_arts) and all(a["managedState"] == "managed" for a in present_arts)
    missing = [c["id"] for c in selected_comps if not c["present"]]
    summary = {
        "selected": select_list,
        "installed": bool(installed),
        "healthy": bool(healthy),
        "managed": managed_top,
        "presentComponents": [c["id"] for c in selected_comps if c["present"]],
        "missingComponents": missing,
        "healthyComponents": [c["id"] for c in selected_comps if c["health"] == "ok"],
        "managedComponents": [c["id"] for c in selected_comps if c["managed"]],
        "unmanagedArtifacts": [a["id"] for a in present_arts if a["managedState"] == "unmanaged"],
        "unknownArtifacts": [a["id"] for a in present_arts if a["managedState"] == "unknown"],
    }
    warnings: List[str] = []
    if svc.get("legacyPlistPresent") and svc.get("loaded"):
        warnings.append("legacy script LaunchAgent com.cathe.rentagent is still loaded alongside/without the console")
    if console_art["present"] and not svc["plistPresent"]:
        warnings.append("console app exists but its LaunchAgent plist is missing")
    if len([a for a in apps if a["family"] == "codex" and a["present"]]) == 0:
        pass
    for art in apps:
        if art["family"] == "codex":
            both = [c["path"] for c in art.get("candidates", []) if c["present"]]
            if len(both) > 1:
                warnings.append("both ChatGPT.app and Codex.app exist; uninstall/verify treats managed candidates together: %s" % ", ".join(both))
    return {
        "schemaVersion": SCHEMA_VERSION,
        "kind": KIND,
        "scriptVersion": VERSION,
        "detectedAt": utc_now(),
        "platform": {"system": system.platform, "arch": system.arch, "uid": system.uid, "euid": system.euid},
        "bundle": bundle.to_json(),
        "installRecord": {
            "path": str(paths.install_record),
            "present": bool(record.get("present")),
            "trusted": bool(record.get("trusted")),
            "errors": list(record.get("errors", [])),
            "artifactCount": len(rec_arts) if rec_ok else 0,
            "updatedAt": record.get("updatedAt"),
        },
        "selected": select_list,
        "tools": [cli[f] for f in AI_FAMILIES],
        "apps": apps,
        "components": components,
        "cliTree": cli_tree,
        "consoleService": svc,
        "blockers": blockers,
        "warnings": warnings,
        "missing": missing,
        "installed": bool(installed),
        "healthy": bool(healthy),
        "managed": managed_top,
        "summary": summary,
    }


# ---------------------------------------------------------------------------
# state (idempotency memory; never holds credentials or config)
# ---------------------------------------------------------------------------

def _empty_state() -> dict:
    return {"schemaVersion": SCHEMA_VERSION, "kind": STATE_KIND, "runs": {}}


def load_state(path: Path) -> Tuple[dict, List[str]]:
    warnings: List[str] = []
    try:
        text = Path(path).read_text(encoding="utf-8")
    except FileNotFoundError:
        return _empty_state(), warnings
    except OSError as exc:
        return _empty_state(), ["state file unreadable (%s); treating as empty" % exc]
    try:
        data = json.loads(text)
    except (ValueError, TypeError):
        return _empty_state(), ["state file is not valid JSON; treating as empty"]
    if not isinstance(data, dict) or data.get("kind") != STATE_KIND or data.get("schemaVersion") != SCHEMA_VERSION:
        return _empty_state(), ["state file has unexpected schema; treating as empty"]
    runs = data.get("runs")
    if not isinstance(runs, dict):
        return _empty_state(), ["state file has no valid runs map; treating as empty"]
    return data, warnings


def state_completed(state: dict, run_id: Optional[str], bundle_id: str, ignore_completed: bool = False) -> List[str]:
    if not run_id or ignore_completed:
        return []
    entry = (state.get("runs") or {}).get(str(run_id))
    if not isinstance(entry, dict):
        return []
    if entry.get("bundleId") != bundle_id:
        return []
    completed = entry.get("completed")
    if not isinstance(completed, list):
        return []
    return [f for f in FAMILIES if f in completed]


def save_state(path: Path, state: dict) -> None:
    data = {
        "schemaVersion": SCHEMA_VERSION,
        "kind": STATE_KIND,
        "updatedAt": utc_now(),
        "runs": state.get("runs") or {},
    }
    _atomic_write(Path(path), json.dumps(data, ensure_ascii=False, indent=1, sort_keys=True) + "\n", 0o600)


def state_set_completed(path: Path, state: dict, run_id: str, bundle_id: str, completed: List[str]) -> None:
    runs = state.setdefault("runs", {})
    runs[str(run_id)] = {
        "bundleId": bundle_id,
        "completed": [f for f in FAMILIES if f in set(completed)],
        "updatedAt": utc_now(),
    }
    # keep state small: newest 30 runs
    if len(runs) > 30:
        ordered = sorted(runs.items(), key=lambda kv: str(kv[1].get("updatedAt", "")))
        for key, _ in ordered[: len(runs) - 30]:
            runs.pop(key, None)
    save_state(path, state)


def state_clear_run(path: Path, state: dict, run_id: str) -> None:
    runs = state.setdefault("runs", {})
    if str(run_id) in runs:
        runs.pop(str(run_id), None)
        save_state(path, state)


# ---------------------------------------------------------------------------
# planning (read-only)
# ---------------------------------------------------------------------------

def _payload_cli_ok(bundle: Bundle) -> Tuple[bool, List[str]]:
    missing: List[str] = []
    for rel in ("install-ai-tools.sh", "payload/manifest.env", "payload/SHA256SUMS",
                "payload/npm-cache.tar.gz"):
        if not bundle.exists(rel):
            missing.append(rel)
    node = bundle.manifest.get("NODE_VERSION", "")
    node_rel = "payload/node/node-v%s-darwin-arm64.tar.gz" % node
    if not bundle.exists(node_rel):
        missing.append(node_rel)
    return (not missing), missing


def _payload_desktop_ok(bundle: Bundle, fam: str) -> Tuple[bool, str]:
    if fam == "dsh":
        if bundle.manifest.get("HAS_DSH_DESKTOP") != "1":
            return False, "payload manifest HAS_DSH_DESKTOP=0 (DSH desktop not bundled)"
        rel = "payload/desktop/DSH-arm64.dmg"
        return (bundle.exists(rel), rel)
    if fam == "codex":
        return (bundle.exists("payload/desktop/Codex-arm64.dmg"), "payload/desktop/Codex-arm64.dmg")
    if fam == "claude":
        return (bundle.exists("payload/desktop/Claude-Desktop.dmg"), "payload/desktop/Claude-Desktop.dmg")
    return False, "unknown family"


def _payload_antigravity_ok(bundle: Bundle) -> Tuple[bool, List[str]]:
    missing: List[str] = []
    if not bundle.exists("install-antigravity.command"):
        missing.append("install-antigravity.command")
    for item in ANTIGRAVITY:
        if not bundle.exists(item["dmg"]):
            missing.append(item["dmg"])
    return (not missing), missing


def _ai_env_summary(paths: Paths, bundle: Bundle) -> Dict[str, str]:
    return {
        "AI_TOOLS_SYSTEM_INSTALL": "1",
        "AI_TOOLS_SYSTEM_ROOT": str(paths.system_root),
        "AI_TOOLS_SYSTEM_BIN_DIR": str(paths.system_bin),
        "AI_TOOLS_APPS_DIR": str(paths.apps_dir),
        "AI_TOOLS_STATE_DIR": str(paths.state_dir),
        "AI_TOOLS_ALLOW_ROOT": "0",
        "AI_TOOLS_SKIP_PROFILE": "1",
        "AI_TOOLS_KEEP_CACHE": "0",
        "AI_TOOLS_NPM_REGISTRY": bundle.manifest.get("NPM_REGISTRY") or "https://registry.npmjs.org",
    }


def _safe_remove_paths(paths: Paths, targets: List[str]) -> Tuple[List[str], Optional[str]]:
    allowed_apps = {APP_PRIMARY[f] for f in AI_FAMILIES} | {CONSOLE_APP}
    for fam in AI_FAMILIES:
        allowed_apps.update(APP_ALT.get(fam, ()))
    allowed_apps.update(item["app"] for item in ANTIGRAVITY)
    for raw in targets:
        p = Path(raw)
        if not p.is_absolute() or ".." in p.parts:
            return [], "unsafe removal path: %s" % raw
        if p == paths.system_root:
            continue
        if p.parent == paths.system_bin and p.name in AI_FAMILIES:
            continue
        if p.parent == paths.apps_dir and p.name in allowed_apps:
            continue
        return [], "unsafe removal path (not a managed artifact): %s" % raw
    if paths.system_root in (paths.home, paths.apps_dir, Path("/"), Path("/usr"), Path("/usr/local")):
        return [], "unsafe system root: %s" % paths.system_root
    return list(targets), None


def build_plan(system: RealSystem, paths: Paths, bundle: Bundle, inventory: dict, state: dict,
               *, select: Iterable[str], run_id: Optional[str] = None,
               console_external: bool = False, admin_helper: Optional[str] = None,
               stage: str = "all", payload_integrity: Optional[dict] = None,
               admin_helper_available: Optional[bool] = None,
               enforce_trust: bool = False, bundle_trust: Optional[dict] = None,
               helper_trust: Optional[dict] = None,
               root_context: Optional[dict] = None) -> dict:
    selected = [f for f in FAMILIES if f in set(select)]
    root_mode = bool(root_context and root_context.get("enabled"))
    root_error = root_context.get("error") if root_mode else None
    comp_map = {c["id"]: c for c in inventory["components"]}
    apps = {a["id"]: a for a in inventory["apps"]}
    cli = {f: next(t for t in inventory["tools"] if t["id"] == f) for f in AI_FAMILIES}
    cli_tree = inventory["cliTree"]
    blockers: List[dict] = []
    warnings: List[str] = list(inventory.get("warnings", []))
    for b in inventory["blockers"]:
        if b["scope"] == "global" or (set(b.get("components", [])) & set(selected)):
            blockers.append(dict(b))
    if root_mode and root_error:
        blockers.append(_blocker("root_executor_context_invalid", "bundle",
                                 "trusted root-executor mode requires a real non-root tenant HOME and Python>=3.9: %s" % root_error,
                                 "global", list(selected)))
    if enforce_trust:
        if bundle_trust is not None and not bundle_trust.get("ok", False):
            errs = bundle_trust.get("errors") or ["bundle-trust-check-failed"]
            blockers.append(_blocker("untrusted_payload", "bundle",
                                     "offline payload/bundle must be root-owned and not tenant-writable before execution: %s"
                                     % "; ".join(str(e) for e in errs[:6]),
                                     "global", list(selected)))
        if not root_mode and helper_trust is not None and not helper_trust.get("ok", False):
            errs = helper_trust.get("errors") or ["helper-trust-check-failed"]
            code = "trusted_admin_helper_required" if not admin_helper else "admin_helper_untrusted"
            blockers.append(_blocker(code, "bundle",
                                     "from-zero admin actions require a root-owned, non-tenant-writable --admin-helper "
                                     "(optional --admin-helper-sha256 pin): %s" % "; ".join(str(e) for e in errs[:6]),
                                     "global", list(selected)))
    if payload_integrity is not None and not payload_integrity.get("ok", True):
        blockers.append(_blocker("payload_integrity_failed", "bundle",
                                 "offline payload failed integrity verification: %s" % ", ".join(
                                     m.get("file", "?") for m in payload_integrity.get("mismatches", [])[:6]),
                                 "global", list(selected)))
    if payload_integrity is not None and payload_integrity.get("mode") == "quick" and payload_integrity.get("ok", True):
        # A block listed in manifest but missing from disk is a bundle-level integrity problem
        # for the AI payload; individual payload checks below also block the affected parts.
        pass
    if admin_helper_available is False and not root_mode:
        blockers.append(_blocker("admin_helper_missing", "bundle",
                                 "--admin-helper is not an executable file: %s" % (admin_helper or "provided helper"),
                                 "global", list(selected)))

    def has_blocker(fam: str, scopes: Iterable[str]) -> bool:
        sc = set(scopes)
        return any(fam in b.get("components", []) and b.get("scope") in sc for b in blockers)

    def add_blocker(code: str, component: str, message: str, scope: str,
                    components: Optional[List[str]] = None) -> None:
        b = _blocker(code, component, message, scope, components)
        key = (b["code"], tuple(b["components"]), b["message"])
        for existing in blockers:
            if (existing["code"], tuple(existing["components"]), existing["message"]) == key:
                return
        blockers.append(b)

    completed = state_completed(state, run_id, bundle.bundle_id, ignore_completed=(stage == "uninstall"))
    completed_healthy = {f for f in completed if f in selected and comp_map[f]["health"] == "ok" and comp_map[f]["managed"]}
    pending = [f for f in selected if f not in completed_healthy]
    pending_ai = [f for f in pending if f in AI_FAMILIES]
    if pending_ai:
        # shared CLI tree: if any AI CLI is being handled, redo all selected AI families together
        for f in AI_FAMILIES:
            if f in selected and f not in pending:
                pending.append(f)
    pending_ai = [f for f in pending if f in AI_FAMILIES]
    noop_candidate = not pending

    steps: List[dict] = []
    plan_removals: List[str] = []
    admin_transport = "root-executor" if root_mode else ("caller-helper" if admin_helper else "none")

    # global blockers mean nothing may be changed
    global_fatal = any(b["scope"] == "global" for b in blockers)

    # ---- CLI part (shared managed tree) ----
    cli_blockers_fams: List[str] = []
    cli_selected_for_install: List[str] = []
    cli_remove_wrappers: List[str] = []
    cli_remove_root = False
    cli_reinstall = False
    if pending_ai and not global_fatal:
        candidates = [f for f in pending_ai if not has_blocker(f, ("cli",))]
        for f in pending_ai:
            if f not in candidates and has_blocker(f, ("cli",)):
                cli_blockers_fams.append(f)
        if candidates:
            # A wrapper that references the managed root without a valid marker would break
            # if the shared root is removed/rebuilt: block all CLI reinstallation.
            unmanaged_ref = cli_tree.get("unmanagedWrappersReferencingRoot") or []
            if unmanaged_ref:
                for f in candidates:
                    add_blocker("cli_root_dependency_unverified", f,
                                "CLI wrapper(s) %s reference the managed root without a valid managed marker; refusing to rebuild shared CLI tree"
                                % ", ".join(unmanaged_ref), "cli", [f])
            if cli_tree.get("rootExists") and not cli_tree.get("rootLooksManaged"):
                for f in candidates:
                    add_blocker("managed_cli_root_state_unknown", f,
                                "managed CLI root %s exists but has no managed layout/marker" % paths.system_root,
                                "cli", [f])
            cli_payload_ok, cli_missing = _payload_cli_ok(bundle)
            if not cli_payload_ok:
                for f in candidates:
                    add_blocker("offline_payload_missing", f,
                                "offline CLI payload/installer incomplete: missing %s" % ", ".join(cli_missing),
                                "cli", [f])
            cli_selected_for_install = [f for f in candidates if not has_blocker(f, ("cli",))]
            cli_blockers_fams = [f for f in pending_ai if has_blocker(f, ("cli",))]
            if cli_selected_for_install:
                cli_reinstall = True
                reinstall_cli = set(cli_selected_for_install) | set(cli_tree.get("managedWrappers") or [])
                for f in sorted(reinstall_cli, key=AI_FAMILIES.index):
                    if cli[f]["managedState"] == "managed":
                        cli_remove_wrappers.append(cli[f]["wrapperPath"])
                cli_remove_root = bool(cli_tree.get("rootExists") and cli_tree.get("rootLooksManaged"))
                if not cli_remove_wrappers and not cli_remove_root:
                    # nothing installed: pure install path
                    pass
    # CLI removal is only allowed when CLI reinstall is actually feasible
    if not cli_reinstall:
        cli_remove_wrappers = []
        cli_remove_root = False
        cli_remove_paths: List[str] = []
    else:
        cli_remove_paths = list(cli_remove_wrappers) + ([str(paths.system_root)] if cli_remove_root else [])
    cli_install_fams = [f for f in AI_FAMILIES if cli_reinstall and f in set(cli_selected_for_install) | set(cli_tree.get("managedWrappers") or [])]
    if cli_reinstall and cli_tree.get("managedWrappers"):
        for f in cli_tree.get("managedWrappers") or []:
            if f not in cli_install_fams:
                cli_install_fams.append(f)
    cli_install_fams = [f for f in AI_FAMILIES if f in cli_install_fams]

    # ---- desktop apps for dsh/codex/claude ----
    desktop_install_fams: List[str] = []
    desktop_remove_paths: List[str] = []
    for f in pending_ai:
        if global_fatal or has_blocker(f, ("desktop",)):
            continue
        ok_payload, detail = _payload_desktop_ok(bundle, f)
        if not ok_payload:
            add_blocker("offline_payload_missing", f,
                        "desktop payload unavailable for %s: %s" % (f, detail), "desktop", [f])
            continue
        art = apps["%s-desktop" % f]
        if art["present"] and not art["managed"]:
            # detection blocker already exists; keep double guard
            add_blocker("unmanaged_app_at_managed_path", f,
                        "refusing to replace unmanaged app: %s" % art["path"], "desktop", [f])
            continue
        desktop_install_fams.append(f)
        for c in art.get("candidates", []):
            if c["present"] and c["managed"]:
                desktop_remove_paths.append(c["path"])

    # ---- antigravity ----
    antigravity_install = False
    antigravity_remove_paths: List[str] = []
    antigravity_pre_remove_in_reinstall = False
    if "antigravity" in pending and not global_fatal and not has_blocker("antigravity", ("antigravity", "desktop")):
        ok_payload, missing = _payload_antigravity_ok(bundle)
        if not ok_payload:
            add_blocker("offline_payload_missing", "antigravity",
                        "offline Antigravity payload/installer incomplete: missing %s" % ", ".join(missing),
                        "antigravity", ["antigravity"])
        else:
            conflict = False
            for item in ANTIGRAVITY:
                art = apps[item["artifact"]]
                if art["present"] and not art["managed"]:
                    add_blocker("unmanaged_app_at_managed_path", "antigravity",
                                "refusing to replace unmanaged app: %s" % art["path"], "antigravity", ["antigravity"])
                    conflict = True
            if not conflict:
                antigravity_install = True
                for item in ANTIGRAVITY:
                    art = apps[item["artifact"]]
                    if art["present"] and art["managed"]:
                        antigravity_remove_paths.append(art["path"])
                antigravity_pre_remove_in_reinstall = bool(antigravity_remove_paths) and stage == "reinstall"

    # ---- console ----
    console_install = False
    console_build_needed = False
    if "console" in pending and not global_fatal and not has_blocker("console", ("console",)):
        c_blocked = False
        if not console_external:
            add_blocker("console_self_replacement_requires_external_orchestrator", "console",
                        "reinstalling/restarting the console from inside the running GUI would kill the orchestrator; "
                        "run detached/outside the GUI and pass --console-external",
                        "console", ["console"])
            c_blocked = True
        console_missing: List[str] = []
        for rel in ("rent-agent/mac-console/install-console.command",
                    "rent-agent/mac-console/Info.plist",
                    "rent-agent/mac-console/RentConsoleApp.swift",
                    "rent-agent/mac-console/com.cathe.rentagent.console.plist"):
            if not bundle.exists(rel):
                console_missing.append(rel)
        prebuilt = paths.console_dir / CONSOLE_APP
        prebuilt_art = probe_app_candidates(system, "console-prebuild", "console", "console prebuilt app",
                                            [prebuilt], None, CONSOLE_BUNDLE_ID, adopt_verified=True)
        if prebuilt_art["present"]:
            if prebuilt_art["managedState"] != "managed":
                add_blocker("console_prebuilt_invalid", "console",
                            "bundled %s is present but its bundle id/signature is invalid" % prebuilt,
                            "console", ["console"])
                c_blocked = True
        else:
            if not bundle.exists("rent-agent/mac-console/build-app.command"):
                console_missing.append("rent-agent/mac-console/build-app.command")
            swiftc = system.which("swiftc")
            if root_mode:
                # Installer subprocesses run as the tenant user; the bundle source dir is
                # root-owned, so build-app.command cannot write CATHE RENTAL.app there.
                add_blocker("console_build_not_supported_in_root_mode", "console",
                            "console has no prebuilt app and root-executor mode runs build-app.command as the tenant; "
                            "ship a prebuilt CATHE RENTAL.app or build/install the console outside from-zero",
                            "console", ["console"])
                c_blocked = True
            elif not swiftc:
                add_blocker("console_build_toolchain_missing", "console",
                            "package contains only console source (no prebuilt CATHE RENTAL.app) and swiftc is not available",
                            "console", ["console"])
                c_blocked = True
            elif not system.is_writable_dir(paths.console_dir):
                add_blocker("console_build_dir_not_writable", "console",
                            "console source directory is not writable for build-app.command: %s" % paths.console_dir,
                            "console", ["console"])
                c_blocked = True
            else:
                console_build_needed = True
        if console_missing:
            add_blocker("offline_payload_missing", "console",
                        "offline console installer/source incomplete: missing %s" % ", ".join(console_missing),
                        "console", ["console"])
            c_blocked = True
        agent_dir = paths.home / ".rent-agent"
        for need in ("rent-agent.sh", "rent-agent.env"):
            if not system.is_file(agent_dir / need):
                add_blocker("console_agent_config_missing", "console",
                            "install-console.command requires %s" % (agent_dir / need),
                            "console", ["console"])
                c_blocked = True
        if not c_blocked and prebuilt_art["present"] and prebuilt_art["managedState"] != "managed":
            c_blocked = True
        if not c_blocked:
            console_install = True

    # ---- build steps ----
    steps = []
    executable_actions = ("remove", "install", "replace", "build")
    include_uninstall = stage in ("all", "uninstall")
    include_reinstall = stage in ("all", "reinstall")
    include_verify = stage in ("all", "reinstall", "verify")

    if include_uninstall:
        all_remove = cli_remove_paths + desktop_remove_paths + antigravity_remove_paths
        # dedupe preserving order
        seen_p = set()
        all_remove = [p for p in all_remove if not (p in seen_p or seen_p.add(p))]
        if all_remove:
            valid_paths, err = _safe_remove_paths(paths, all_remove)
            if err:
                add_blocker("unsafe_remove_path", "bundle", err, "global", list(selected))
            else:
                comps_set = set(cli_install_fams) | set(desktop_install_fams)
                if antigravity_remove_paths:
                    comps_set.add("antigravity")
                comps = [f for f in FAMILIES if f in comps_set]
                steps.append({
                    "id": "uninstall-managed-artifacts",
                    "stage": "uninstall",
                    "component": "managed-software",
                    "components": comps,
                    "action": "remove",
                    "description": "rm -rf only confirmed managed artifacts (CLI wrappers/root, managed desktop apps)",
                    "argv": ["/bin/rm", "-rf", "--"] + valid_paths,
                    "paths": valid_paths,
                    "requiresAdmin": True,
                    "admin": admin_transport,
                    "runnable": True,
                })
                plan_removals.extend(valid_paths)
        if "console" in pending:
            steps.append({
                "id": "uninstall-console-deferred",
                "stage": "uninstall",
                "component": "console",
                "components": ["console"],
                "action": "deferred",
                "description": "console app/service is not removed separately; install-console.command replaces it atomically during reinstall",
                "requiresAdmin": False,
                "admin": "none",
                "runnable": False,
            })
    if include_reinstall:
        ai_env = _ai_env_summary(paths, bundle)
        install_script = str(bundle.root / "install-ai-tools.sh")
        if cli_reinstall and cli_install_fams:
            steps.append({
                "id": "reinstall-ai-cli",
                "stage": "reinstall",
                "component": "ai-cli",
                "components": cli_install_fams,
                "action": "install",
                "description": "offline reinstall of managed CLI tree %s via install-ai-tools.sh --cli-only" % paths.system_root,
                "argv": ["/bin/bash", install_script, "--offline", "--bundle", str(bundle.payload),
                         "--apply", "--reinstall", "--cli-only", "--select", ",".join(cli_install_fams)],
                "envSummary": ai_env,
                "requiresAdmin": True,
                "admin": "installer-osascript",
                "runnable": True,
            })
        if desktop_install_fams:
            steps.append({
                "id": "reinstall-ai-desktop",
                "stage": "reinstall",
                "component": "ai-desktop",
                "components": desktop_install_fams,
                "action": "install",
                "description": "offline reinstall of managed desktop apps (%s) via install-ai-tools.sh --desktop-only" % ",".join(desktop_install_fams),
                "argv": ["/bin/bash", install_script, "--offline", "--bundle", str(bundle.payload),
                         "--apply", "--reinstall", "--desktop-only", "--select", ",".join(desktop_install_fams)],
                "envSummary": ai_env,
                "requiresAdmin": True,
                "admin": "installer-osascript",
                "runnable": True,
            })
        if antigravity_install:
            if antigravity_pre_remove_in_reinstall and antigravity_remove_paths:
                valid_paths, err = _safe_remove_paths(paths, antigravity_remove_paths)
                if err:
                    add_blocker("unsafe_remove_path", "antigravity", err, "antigravity", ["antigravity"])
                    antigravity_install = False
                else:
                    steps.append({
                        "id": "reinstall-antigravity-pre-remove",
                        "stage": "reinstall",
                        "component": "antigravity",
                        "components": ["antigravity"],
                        "action": "remove",
                        "description": "install-antigravity.command keeps existing valid apps; remove confirmed managed Antigravity apps first",
                        "argv": ["/bin/rm", "-rf", "--"] + valid_paths,
                        "paths": valid_paths,
                        "requiresAdmin": True,
                        "admin": admin_transport,
                        "runnable": True,
                    })
                    plan_removals.extend(valid_paths)
            if antigravity_install:
                steps.append({
                "id": "reinstall-antigravity",
                "stage": "reinstall",
                "component": "antigravity",
                "components": ["antigravity"],
                "action": "install",
                "description": "offline install Google Antigravity IDE + Desktop from bundled DMGs",
                "argv": ["/bin/bash", str(bundle.root / "install-antigravity.command")],
                "envSummary": {},
                "requiresAdmin": True,
                "admin": "installer-osascript",
                "runnable": True,
                })
        if console_build_needed:
            steps.append({
                "id": "reinstall-console-build",
                "stage": "reinstall",
                "component": "console",
                "components": ["console"],
                "action": "build",
                "description": "build CATHE RENTAL.app from bundled Swift source (requires swiftc)",
                "argv": ["/bin/bash", str(paths.console_dir / "build-app.command")],
                "envSummary": {},
                "cwd": str(paths.console_dir),
                "requiresAdmin": False,
                "admin": "none",
                "runnable": True,
            })
        if console_install:
            steps.append({
                "id": "reinstall-console",
                "stage": "reinstall",
                "component": "console",
                "components": ["console"],
                "action": "install",
                "description": "install/replace CATHE RENTAL.app and its LaunchAgent (stops old GUI; requires external orchestrator)",
                "argv": ["/bin/bash", str(paths.console_dir / "install-console.command")],
                "envSummary": {},
                "cwd": str(paths.console_dir),
                "requiresAdmin": True,
                "admin": "installer-osascript",
                "runnable": True,
            })
    if include_verify:
        steps.append({
            "id": "verify-managed-software",
            "stage": "verify",
            "component": "managed-software",
            "components": list(selected),
            "action": "verify",
            "description": "read-only re-detection: CLI --version vs manifest, app codesign+Team ID+Info.plist, console service",
            "argv": [],
            "requiresAdmin": False,
            "admin": "none",
            "runnable": False,
        })

    # final dedupe of blockers
    seen_b = set()
    final_blockers: List[dict] = []
    for b in blockers:
        key = (b["code"], tuple(b["components"]), b["message"])
        if key in seen_b:
            continue
        seen_b.add(key)
        final_blockers.append(b)

    # If a new blocker made a part infeasible, we must not leave steps for it.
    blocked_cli_fams = {f for f in pending_ai if any(f in b["components"] and b["scope"] == "cli" for b in final_blockers)}
    blocked_desktop_fams = {f for f in pending_ai if any(f in b["components"] and b["scope"] == "desktop" for b in final_blockers)}
    blocked_anti = "antigravity" in pending and any("antigravity" in b["components"] and b["scope"] == "antigravity" for b in final_blockers)
    blocked_console = "console" in pending and any("console" in b["components"] and b["scope"] == "console" for b in final_blockers)
    # If any global blocker appeared after step construction, drop all mutating steps.
    if any(b["scope"] == "global" for b in final_blockers):
        steps = [st for st in steps if st["stage"] == "verify"]
        plan_removals = []

    if root_mode:
        # Only root coordinator operations run as root (the remove step).  Every installer
        # step is executed as the tenant user (never root), with the tenant HOME/TMPDIR.
        for st in steps:
            if st["action"] in ("install", "replace", "build"):
                st["runAs"] = "tenant"
                st["runAsUid"] = root_context.get("tenantUid")

    actions_executable = [st for st in steps if st["action"] in executable_actions]
    if final_blockers:
        plan_status = "blocked"
    elif noop_candidate and not actions_executable:
        plan_status = "noop"
    else:
        plan_status = "planned"
    ok = not final_blockers
    admin_required = any(st.get("requiresAdmin") for st in actions_executable)
    # component action labels
    for c in inventory["components"]:
        fid = c["id"]
        if fid not in selected:
            c["action"] = "not-selected"
        elif fid in completed_healthy and fid not in pending:
            c["action"] = "noop"
        elif fid in pending:
            c["action"] = "blocked" if any(fid in b["components"] for b in final_blockers) else "reinstall"
        else:
            c["action"] = "noop"
        for b in final_blockers:
            if fid in b["components"] and b["code"] not in c["blockers"]:
                c["blockers"].append(b["code"])

    managed_apps = [a["path"] for a in inventory["apps"] if a["managedState"] == "managed"]
    missing = [c["id"] for c in inventory["components"] if c["selected"] and not c["present"]]
    return {
        "schemaVersion": SCHEMA_VERSION,
        "kind": KIND,
        "scriptVersion": VERSION,
        "mode": "dry-run",
        "dryRun": True,
        "changed": False,
        "status": plan_status,
        "ok": bool(ok),
        "exitCode": 0 if ok else 2,
        "generatedAt": utc_now(),
        "runId": run_id,
        "select": selected,
        "pending": pending,
        "completedFromState": sorted(completed_healthy),
        "noop": bool(plan_status == "noop"),
        "bundle": inventory["bundle"],
        "platform": inventory["platform"],
        "rootMode": bool(root_mode),
        "rootExecutor": root_context if root_mode else {"enabled": False},
        "payloadIntegrity": payload_integrity,
        "components": inventory["components"],
        "tools": inventory["tools"],
        "apps": inventory["apps"],
        "managedApps": managed_apps,
        "missing": missing,
        "blockers": final_blockers,
        "warnings": warnings + ([
            "console reinstall is not included in a successful plan unless it is explicitly selected and --console-external is supplied"
        ] if "console" not in selected else []),
        "steps": steps,
        "plannedSteps": [st for st in actions_executable],
        "adminRequired": bool(admin_required),
        "adminTransport": admin_transport,
        "adminHelper": None if root_mode else admin_helper,
        "cliPlan": {
            "reinstall": bool(cli_reinstall),
            "installFamilies": cli_install_fams,
            "removePaths": cli_remove_paths,
            "removeRoot": bool(cli_remove_root),
            "blockedFamilies": sorted(blocked_cli_fams),
        },
        "desktopPlan": {"installFamilies": desktop_install_fams, "blockedFamilies": sorted(blocked_desktop_fams)},
        "antigravityPlan": {"install": bool(antigravity_install), "blocked": bool(blocked_anti)},
        "consolePlan": {"install": bool(console_install), "buildNeeded": bool(console_build_needed), "blocked": bool(blocked_console)},
        "stateFile": str(paths.state_file),
    }


# ---------------------------------------------------------------------------
# apply
# ---------------------------------------------------------------------------

def _tail(text: Any, limit: int = OUTPUT_TAIL) -> str:
    return redact(text, limit)


def _command_record(step: dict, res: RunResult) -> dict:
    rec = {
        "stage": step["stage"],
        "stepId": step["id"],
        "argv": list(res.argv),
        "rc": res.rc,
        "ok": res.ok,
        "durationMs": int(res.duration_ms),
    }
    if res.stdout and res.stdout.strip():
        rec["stdoutTail"] = _tail(res.stdout)
    if res.stderr and res.stderr.strip():
        rec["stderrTail"] = _tail(res.stderr)
    return rec


def _failure_for(step: dict, res: RunResult) -> dict:
    out = ((res.stderr or "") + "\n" + (res.stdout or "")).lower()
    if step["action"] == "remove" or step["admin"] == "caller-helper":
        if res.rc in (-128, 128) or "user canceled" in out or "user cancelled" in out or "(-128)" in out \
                or "authorization" in out or "not authorized" in out:
            code, msg = "admin_authorization_failed", "administrator authorization was cancelled or denied"
        else:
            code, msg = "admin_command_failed", "administrator command failed (rc=%s)" % res.rc
    elif step["id"] == "reinstall-ai-cli" or step["id"] == "reinstall-ai-desktop":
        if res.rc == 75:
            code, msg = "installer_locked", "another install-ai-tools.sh run holds the lock (rc=75)"
        elif res.rc == 3:
            code, msg = "installer_environment_error", "install-ai-tools.sh environment/precondition error (rc=3)"
        else:
            code, msg = "ai_tools_install_failed", "install-ai-tools.sh failed (rc=%s)" % res.rc
    elif step["id"] == "reinstall-antigravity":
        code, msg = "antigravity_install_failed", "install-antigravity.command failed (rc=%s)" % res.rc
    elif step["id"] == "reinstall-console-build":
        code, msg = "console_build_failed", "build-app.command failed (rc=%s)" % res.rc
    elif step["id"] == "reinstall-console":
        code, msg = "console_install_failed", "install-console.command failed (rc=%s)" % res.rc
    else:
        code, msg = "command_failed", "%s failed (rc=%s)" % (step["id"], res.rc)
    detail = redact((res.stderr or res.stdout or "").strip(), 400)
    return {
        "code": code,
        "component": step.get("component"),
        "components": step.get("components") or [step.get("component")],
        "stage": step["stage"],
        "stepId": step["id"],
        "message": msg + (": " + detail if detail else ""),
        "rc": res.rc,
    }


def evaluate_verify(inventory: dict, selected: Iterable[str]) -> dict:
    sel = [f for f in FAMILIES if f in set(selected)]
    comps = {c["id"]: c for c in inventory["components"]}
    comp_rows = []
    healthy, unhealthy = [], []
    for fid in sel:
        c = comps[fid]
        good = bool(c["health"] == "ok" and c["managed"])
        (healthy if good else unhealthy).append(fid)
        comp_rows.append({
            "id": fid, "label": c["label"], "ok": good, "health": c["health"],
            "managed": c["managed"], "managedState": c["managedState"],
            "present": c["present"], "version": c["version"],
            "expectedVersion": c["expectedVersion"], "blockers": list(c["blockers"]),
        })
    return {
        "ok": not unhealthy,
        "healthyComponents": healthy,
        "unhealthyComponents": unhealthy,
        "components": comp_rows,
    }


def _result_envelope(mode: str, status: str, ok: bool, exit_code: int, **extra: Any) -> dict:
    base: Dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "kind": KIND,
        "scriptVersion": VERSION,
        "mode": mode,
        "status": status,
        "ok": bool(ok),
        "exitCode": int(exit_code),
        "dryRun": bool(mode == "dry-run"),
        "changed": False,
        "generatedAt": utc_now(),
    }
    base.update(extra)
    return base


def inspect_result(inventory: dict, bundle: Bundle, payload_integrity: Optional[dict] = None,
                   bundle_trust: Optional[dict] = None, trust_required: bool = False) -> dict:
    blockers = list(inventory["blockers"])
    if trust_required and bundle_trust is not None and not bundle_trust.get("ok", False):
        errs = bundle_trust.get("errors") or ["bundle-trust-check-failed"]
        blockers.append(_blocker("untrusted_payload", "bundle",
                                 "offline payload/bundle must be root-owned and not tenant-writable before execution: %s"
                                 % "; ".join(str(e) for e in errs[:6]),
                                 "global", list(inventory.get("selected", FAMILIES))))
    ok = not blockers
    result = _result_envelope("inspect", "success" if ok else "blocked", ok, 0 if ok else 2)
    result.update({
        "bundle": bundle.to_json(),
        "bundleTrust": bundle_trust,
        "installRecord": inventory.get("installRecord"),
        "platform": inventory["platform"],
        "selected": inventory["selected"],
        "payloadIntegrity": payload_integrity,
        "tools": inventory["tools"],
        "apps": inventory["apps"],
        "components": inventory["components"],
        "cliTree": inventory["cliTree"],
        "consoleService": inventory["consoleService"],
        "blockers": blockers,
        "warnings": inventory["warnings"],
        "missing": inventory["missing"],
        "installed": inventory["installed"],
        "healthy": inventory["healthy"],
        "managed": inventory["managed"],
        "summary": inventory["summary"],
        "stateFile": None,
    })
    return result


def run_apply(system: RealSystem, paths: Paths, bundle: Bundle, *, select: Iterable[str],
              stage: str = "all", run_id: Optional[str] = None, console_external: bool = False,
              admin_helper: Optional[str] = None, report_path: Optional[Path] = None,
              installer_timeout: int = AI_INSTALL_TIMEOUT,
              pre_hash_check: bool = True, adopt_verified: bool = False,
              admin_helper_sha256: Optional[str] = None) -> dict:
    """Execute uninstall / reinstall / verify stages.  Never called by plan/inspect."""
    select = [f for f in FAMILIES if f in set(select)]
    root_ctx = get_root_context(system, paths)
    root_mode = bool(root_ctx.get("enabled"))
    if not admin_helper:
        system.admin_helper = None
    if root_mode:
        # root executor performs only explicit admin operations; helper is not needed and is
        # never handed to the installer subprocesses (they run as the tenant).
        system.admin_helper = None
    started_at = utc_now()
    warnings: List[str] = []
    state, sw = load_state(paths.state_file)
    warnings.extend(sw)
    enforce_trust = bool(getattr(system, "enforce_trust", True)) or root_mode
    if enforce_trust:
        bundle_trust = system.bundle_trust(paths.bundle)
        if root_mode:
            helper_trust = {"ok": True, "skipped": True, "errors": [], "mode": "root-executor"}
        else:
            helper_trust = system.admin_helper_trust(admin_helper, admin_helper_sha256)
    else:
        bundle_trust = {"ok": True, "skipped": True, "errors": [], "filesChecked": 0}
        helper_trust = {"ok": True, "skipped": True, "errors": []}
    helper_trusted = bool(helper_trust.get("ok", False))
    helper_exec = False if root_mode else bool(admin_helper and system.is_executable(admin_helper))
    # let build_plan emit blockers, but never hand an untrusted helper to admin_run
    if root_mode:
        system.admin_helper = None
    elif admin_helper and helper_exec and helper_trusted:
        system.admin_helper = admin_helper
    elif admin_helper:
        system.admin_helper = None

    before = build_inventory(system, paths, bundle, select, adopt_verified=adopt_verified)
    # Full payload integrity is verified before any destructive uninstall or reinstall.
    if stage != "verify" and pre_hash_check:
        hash_info = check_payload_hashes(system, bundle, full=True)
    else:
        hash_info = check_payload_hashes(system, bundle, full=False)

    plan = build_plan(
        system, paths, bundle, before, state, select=select, run_id=run_id,
        console_external=console_external,
        admin_helper=(None if root_mode else (admin_helper if helper_exec else None)),
        stage=stage, payload_integrity=hash_info,
        admin_helper_available=(None if root_mode else (helper_exec if admin_helper else None)),
        enforce_trust=enforce_trust, bundle_trust=bundle_trust, helper_trust=helper_trust,
        root_context=root_ctx,
    )
    model = "all"
    if stage == "all":
        previous = state_completed(state, run_id, bundle.bundle_id)
        if previous:
            model = "resume"
    planned_steps = [st for st in plan["steps"] if st["action"] in ("remove", "install", "replace", "build")]
    if stage == "uninstall":
        planned_steps = [st for st in planned_steps if st["stage"] == "uninstall"]
    elif stage == "reinstall":
        planned_steps = [st for st in planned_steps if st["stage"] == "reinstall"]
    elif stage == "verify":
        planned_steps = []

    commands: List[dict] = []
    failures: List[dict] = []
    ok_steps: List[dict] = []
    stages: List[dict] = [
        {"name": "inspect", "status": "success", "commandCount": 0, "blockers": [b["code"] for b in before["blockers"]], "failures": []},
    ]
    exec_times: Dict[str, Tuple[str, str]] = {}
    failed = False
    stage_state = {name: "skipped" for name in ("uninstall", "reinstall", "verify")}
    for st in plan["steps"]:
        if st["action"] == "deferred":
            continue
        if st["stage"] == "uninstall":
            stage_state.setdefault("uninstall", "planned")
    if not any(st["stage"] == "uninstall" and st["action"] in ("remove", "install", "replace", "build") for st in plan["steps"]):
        stage_state["uninstall"] = "skipped"
    if not any(st["stage"] == "reinstall" and st["action"] in ("remove", "install", "replace", "build") for st in plan["steps"]):
        stage_state["reinstall"] = "skipped"
    stage_state["verify"] = "planned" if stage in ("all", "reinstall", "verify") else "skipped"

    # install-ai-tools.sh uses AI_TOOLS_STATE_DIR for npm cache / system stage / lock.
    # Point it at a fresh temp dir OUTSIDE HOME so a from-zero run does not recreate
    # ~/.rent-agent inside the just-wiped tenant home.  Removed on success; kept on failure
    # and reported via installerScratchDir for diagnosis (contains no credentials).
    root_tenant: Optional[dict] = None
    if root_mode and not root_ctx.get("error") and root_ctx.get("tenantUid") is not None:
        root_tenant = {"uid": int(root_ctx["tenantUid"]), "gid": int(root_ctx["tenantGid"])}
    scratch_dir: Optional[str] = None
    need_scratch = stage in ("all", "reinstall") and (
        any(st["id"] in ("reinstall-ai-cli", "reinstall-ai-desktop") for st in planned_steps)
        or (root_mode and any(st["action"] != "remove" for st in planned_steps))
    )
    if need_scratch:
        try:
            scratch_parent = system.tenant_scratch_parent() if root_mode else system.tmpdir
            scratch_dir = tempfile.mkdtemp(prefix="rent-factory-reinstall-", dir=scratch_parent)
            os.chmod(scratch_dir, 0o700)
            if root_tenant:
                # tenant-executed installers need a writable TMPDIR outside the (possibly
                # just-wiped) HOME; root creates it and hands it to the tenant uid/gid.
                if hasattr(os, "chown"):
                    os.chown(scratch_dir, root_tenant["uid"], root_tenant["gid"])
                    os.chmod(scratch_dir, 0o700)
                for st in planned_steps:
                    st.setdefault("envSummary", {})["TMPDIR"] = scratch_dir
            for st in planned_steps:
                if st["id"] in ("reinstall-ai-cli", "reinstall-ai-desktop"):
                    st.setdefault("envSummary", {})["AI_TOOLS_STATE_DIR"] = scratch_dir
        except OSError as exc:
            failures.append({
                "code": "installer_scratch_dir_failed", "component": "bundle", "components": ["bundle"],
                "stage": "reinstall", "stepId": "installer-scratch-dir",
                "message": "could not create installer scratch dir outside HOME: %s" % exc,
            })
            failed = True
            planned_steps = []
            scratch_dir = None

    # execute mutating steps in plan order
    for st in planned_steps:
        t0 = utc_now()
        if st["stage"] not in exec_times:
            exec_times[st["stage"]] = (t0, t0)
        else:
            exec_times[st["stage"]] = (exec_times[st["stage"]][0], t0)
        stage_state[st["stage"]] = "in_progress"
        path_for_log = " ".join(st.get("argv", [])[:3])
        log("stage=%s step=%s action=%s: %s ..." % (st["stage"], st["id"], st["action"], path_for_log))
        try:
            if st["action"] == "remove":
                res = system.admin_run(st["argv"], env=system.base_env(), timeout=ADMIN_TIMEOUT)
            else:
                env = system.base_env(st.get("envSummary") or {})
                timeout = installer_timeout if st["id"] in ("reinstall-ai-cli", "reinstall-ai-desktop") else ADMIN_TIMEOUT
                run_as = root_tenant if (root_mode and st["action"] != "remove") else None
                res = system.run(st["argv"], env=env, cwd=st.get("cwd"), timeout=timeout, run_as=run_as)
        except KeyboardInterrupt:
            raise
        except Exception as exc:  # recorded, never silently swallowed
            failures.append({
                "code": "command_exception",
                "component": st.get("component"),
                "components": st.get("components") or [st.get("component")],
                "stage": st["stage"],
                "stepId": st["id"],
                "message": "%s: %s" % (type(exc).__name__, redact(str(exc), 300)),
                "exception": type(exc).__name__,
            })
            log("step=%s raised %s: %s" % (st["id"], type(exc).__name__, redact(str(exc), 200)))
            failed = True
            stage_state[st["stage"]] = "failed"
            break
        rec = _command_record(st, res)
        commands.append(rec)
        if not res.ok:
            fail = _failure_for(st, res)
            failures.append(fail)
            log("step=%s FAILED rc=%s (%s)" % (st["id"], res.rc, fail["code"]))
            failed = True
            stage_state[st["stage"]] = "failed"
            break
        log("step=%s ok (%sms)" % (st["id"], res.duration_ms))
        ok_steps.append(st)
        stage_state[st["stage"]] = "success"
        exec_times[st["stage"]] = (exec_times[st["stage"]][0], utc_now())

    # "removed" records what a successful remove step deleted, even when a later reinstall
    # step re-creates the same path (the normal from-zero flow).
    removed: List[str] = []
    for st in ok_steps:
        if st["action"] == "remove":
            for p in st.get("paths", []):
                if p not in removed:
                    removed.append(p)

    # ---- install record -------------------------------------------------------
    # Apps installed by this run are adopted into the root-owned install record; without
    # that record they are reported unknown (never assumed managed from path+signature).
    adopted_ids: List[str] = []
    for st in ok_steps:
        if st["id"] in ("reinstall-ai-desktop", "reinstall-antigravity", "reinstall-console"):
            for c in st.get("components") or []:
                if c in AI_FAMILIES:
                    adopted_ids.append("%s-desktop" % c)
                elif c == "antigravity":
                    adopted_ids.extend([item["artifact"] for item in ANTIGRAVITY])
                elif c == "console":
                    adopted_ids.append("console")
    adopted_ids = list(dict.fromkeys(adopted_ids))

    def _persist_record(probe_inventory: dict) -> None:
        nonlocal failed
        payload = build_install_record(system, paths, bundle, probe_inventory, run_id=run_id)
        blob = (json.dumps(payload, ensure_ascii=False, indent=1, sort_keys=True) + "\n").encode("utf-8")
        wok, werr = system.write_install_record(paths.install_record, blob)
        if not wok:
            failures.append({
                "code": "install_record_write_failed", "component": "bundle", "components": ["bundle"],
                "stage": "reinstall", "stepId": "install-record", "message": str(werr),
            })
            failed = True

    if stage in ("all", "reinstall") and adopted_ids:
        probe = build_inventory(system, paths, bundle, select, adopt_verified=adopt_verified,
                                adopt_artifacts=adopted_ids)
        _persist_record(probe)
    elif stage == "uninstall" and removed and not failed:
        _persist_record(build_inventory(system, paths, bundle, select))

    # read-only verification after the attempted execution (even after a failure)
    after = build_inventory(system, paths, bundle, select, adopt_verified=adopt_verified)
    verify = evaluate_verify(after, select)
    stage_state["verify"] = "success" if verify["ok"] else "failed"
    if stage == "uninstall":
        stage_state["verify"] = "skipped"

    healthy_now = [f for f in FAMILIES if f in set(select) and f in verify["healthyComponents"]]
    installed_list = healthy_now

    # blockers from planning (filter to selected families / global)
    blockers = list(plan["blockers"])
    missing = [c["id"] for c in after["components"] if c["selected"] and not c["present"]]
    changed = bool(commands)

    if stage == "uninstall":
        ok = not failed and not blockers
        if failed:
            status = "failed"
        elif blockers:
            status = "blocked"
        elif removed or commands:
            status = "success"
        else:
            status = "noop"
        if run_id and commands:
            # Artifacts may have been removed even if the overall stage is later blocked/failed;
            # clear this run's completion record so a retry cannot skip the reinstall.
            state_clear_run(paths.state_file, state, run_id)
        exit_code = 0 if ok else 2
    else:
        if stage == "verify":
            # verify-only is read-only: report current detection conflicts, not plan-time
            # feasibility blockers such as "console needs --console-external to reinstall".
            blockers = [dict(b) for b in after["blockers"]
                        if b.get("scope") == "global" or (set(b.get("components", [])) & set(select))]
            status = "success" if verify["ok"] else "blocked"
            ok = verify["ok"]
            exit_code = 0 if ok else 2
            if not ok and not failures:
                for fid in verify["unhealthyComponents"]:
                    comp = next((c for c in after["components"] if c["id"] == fid), {})
                    failures.append({
                        "code": "verification_failed",
                        "component": fid,
                        "components": [fid],
                        "stage": "verify",
                        "stepId": "verify-managed-software",
                        "message": "verification failed for %s (health=%s, managed=%s)"
                                   % (fid, comp.get("health"), comp.get("managed")),
                    })
            stage_state["verify"] = "success" if ok else "failed"
        # Add a verification failure only when commands/plan otherwise look fine.
        elif not failed and not blockers and not verify["ok"]:
            failed = True
            for fid in verify["unhealthyComponents"]:
                comp = next((c for c in after["components"] if c["id"] == fid), {})
                failures.append({
                    "code": "verification_failed",
                    "component": fid,
                    "components": [fid],
                    "stage": "verify",
                    "stepId": "verify-managed-software",
                    "message": "post-install verification failed for %s (health=%s, managed=%s)"
                               % (fid, comp.get("health"), comp.get("managed")),
                })
            stage_state["verify"] = "failed"
        if stage != "verify":
            if failed:
                status, ok = "failed", False
            elif blockers:
                status, ok = "blocked", False
            elif verify["ok"]:
                status, ok = ("success" if commands else "noop"), True
            else:
                status, ok = "failed", False
        exit_code = 0 if ok else 2
        if run_id and stage in ("all", "reinstall"):
            # A component that still has a plan blocker was not (re)installed by this run
            # (for example the console when --console-external was not given).  Do not mark
            # it completed even if an old healthy copy happens to still be present.
            blocked_ids = {f for f in select if any(f in b.get("components", []) for b in blockers)}
            previous_completed = {f for f in plan.get("completedFromState", [])
                                  if f in set(select) and f in verify["healthyComponents"]}
            touched = set()
            for st in ok_steps:
                if st["stage"] == "reinstall" and st["action"] in ("install", "replace", "build"):
                    touched.update(st.get("components") or [])
            fresh_completed = {f for f in verify["healthyComponents"] if f in touched}
            completed = [f for f in FAMILIES if f in (previous_completed | fresh_completed) and f not in blocked_ids]
            try:
                if completed:
                    state_set_completed(paths.state_file, state, run_id, bundle.bundle_id, completed)
                elif str(run_id) in (state.get("runs") or {}):
                    state_clear_run(paths.state_file, state, run_id)
            except OSError as exc:
                warnings.append("could not persist idempotency state (%s); retry may redo reinstall" % exc)

    installer_scratch = None
    if scratch_dir:
        if not failed:
            shutil.rmtree(scratch_dir, ignore_errors=True)
        else:
            installer_scratch = scratch_dir

    # stage records
    stages = [
        {"name": "inspect", "status": "success", "startedAt": started_at, "endedAt": started_at,
         "commandCount": 0, "commands": [], "blockers": [b["code"] for b in before["blockers"]], "failures": []},
    ]
    for name in ("uninstall", "reinstall", "verify"):
        st_commands = [c for c in commands if c["stage"] == name]
        st_failures = [f for f in failures if f["stage"] == name]
        if name in ("uninstall", "reinstall"):
            st_blockers = sorted({b["code"] for b in blockers})
        else:
            st_blockers = sorted({b["code"] for b in blockers if b.get("scope") == "global"})
        if name == "verify":
            st_blockers = []
        status_n = stage_state.get(name, "skipped")
        if status_n in ("planned",):
            status_n = "skipped"
        if name in ("uninstall", "reinstall") and not st_commands and not st_failures and status_n == "skipped":
            status_n = "skipped"
        elif name in ("uninstall", "reinstall") and not st_commands and not st_failures and status_n == "success":
            status_n = "noop"
        stages.append({
            "name": name,
            "status": status_n,
            "startedAt": exec_times.get(name, (started_at, started_at))[0],
            "endedAt": exec_times.get(name, (started_at, started_at))[1] if st_commands else started_at,
            "commandCount": len(st_commands),
            "commands": [c["stepId"] for c in st_commands],
            "blockers": st_blockers,
            "failures": [f["code"] for f in st_failures],
        })
    result = _result_envelope("apply", status, ok, exit_code)
    result.update({
        "runId": run_id,
        "resumeModel": model,
        "select": [f for f in FAMILIES if f in set(select)],
        "stage": stage,
        "bundle": after["bundle"],
        "bundleTrust": bundle_trust,
        "helperTrust": helper_trust,
        "installRecord": after.get("installRecord"),
        "adoptVerifiedApps": bool(adopt_verified),
        "rootMode": bool(root_mode),
        "rootExecutor": root_ctx if root_mode else {"enabled": False},
        "platform": after["platform"],
        "payloadIntegrity": hash_info,
        "components": after["components"],
        "tools": after["tools"],
        "apps": after["apps"],
        "managedApps": [a["path"] for a in after["apps"] if a["managedState"] == "managed"],
        "missing": missing,
        "blockers": blockers,
        "warnings": warnings + list(plan.get("warnings", [])),
        "failures": failures,
        "commands": commands,
        "removed": removed,
        "installed": installed_list,
        "newlyReinstalled": sorted({f for f in installed_list if f in set().union(
            *(set(st.get("components") or []) for st in ok_steps if st["stage"] == "reinstall"))}),
        "adminRequired": bool(plan.get("adminRequired")),
        "adminTransport": plan.get("adminTransport"),
        "adminHelper": None if root_mode else admin_helper,
        "stages": stages,
        "verify": verify,
        "changed": changed,
        "stateFile": str(paths.state_file),
        "installerScratchDir": installer_scratch,
        "reportPath": None,
    })
    if report_path is not None:
        rp = Path(report_path)
        result["reportPath"] = str(rp)
        err_msg = _write_report(rp, result)
        if err_msg:
            result["warnings"].append(err_msg)
    return result


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def _add_common(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--bundle", help="deployment package root (default: parent of this script's directory)")
    parser.add_argument("--home", help="tenant HOME used for launchd plist/state (default: $HOME)")
    parser.add_argument("--apps-dir", help="managed apps directory (default: /Applications)")
    parser.add_argument("--system-root", help="managed CLI tree (default: /usr/local/lib/rent-agent-ai-tools)")
    parser.add_argument("--system-bin", help="managed CLI wrappers dir (default: /usr/local/bin)")
    parser.add_argument("--state-file", help="idempotency state JSON (default: <home>/.rent-agent/factory-reinstall-state.json)")
    parser.add_argument("--select", help="comma separated: dsh,codex,claude,antigravity,console (or all); default all")
    parser.add_argument("--run-id", help="stable id for one factory-reset attempt; same id + healthy = noop on retry")
    parser.add_argument("--json", action="store_true", help="accepted for compatibility; stdout is always one JSON document")
    parser.add_argument("--quiet", action="store_true", help="suppress human progress lines on stderr")


def _build_parser() -> argparse.ArgumentParser:
    parser = _Parser(
        prog="factory-reinstall.py",
        description="Managed software inspect / plan / uninstall / reinstall for the CATHE rental Mac. Default is read-only.",
    )
    parser.add_argument("command", nargs="?", choices=["inspect", "plan", "apply", "uninstall", "reinstall", "verify"],
                        help="inspect | plan (dry-run) | apply --stage uninstall|reinstall|verify|all (aliases: uninstall/reinstall/verify)")
    _add_common(parser)
    parser.add_argument("--apply", action="store_true", help="execute (same as 'apply --stage all'; required only with 'plan' or no subcommand)")
    parser.add_argument("--stage", choices=["all", "uninstall", "reinstall", "verify"], help="apply stage (default all)")
    parser.add_argument("--admin-helper", help="already-authorized helper executable: PATH <argv...>, rc=0 means success")
    parser.add_argument("--admin-helper-sha256", help="optional pinned SHA-256 of --admin-helper (recommended)")
    parser.add_argument("--install-record", help="root-owned managed install record (default: /Library/Application Support/RentAgent/managed-software.json)")
    parser.add_argument("--adopt-verified-apps", action="store_true",
                        help="explicit admin opt-in for first migration: adopt existing apps at managed paths that carry the expected vendor signature but no install record yet")
    parser.add_argument("--console-external", action="store_true",
                        help="confirm the orchestrator runs outside the running console GUI and may restart/replace it")
    parser.add_argument("--report", help="write sanitized JSON report to this path (apply default: <home>/.rent-agent/factory-reinstall-last.json)")
    parser.add_argument("--installer-timeout", type=int, default=AI_INSTALL_TIMEOUT, help="seconds per install-ai-tools.sh run (default 1800)")
    parser.add_argument("--test-fixture", action="store_true", help="read-only test mode: never execute commands/installers")
    parser.add_argument("--simulate-root", help="fixture root mapping /Applications, /usr/local, /Users/rent (requires --test-fixture)")
    parser.add_argument("--fixture-probe", help="JSON probe for FixtureSystem (default: <simulate-root>/fixture-probe.json)")
    parser.add_argument("--version", action="version", version="%(prog)s " + VERSION)
    return parser


def _select_list(raw: Optional[str]) -> List[str]:
    if raw is None or raw.strip() in ("", "all"):
        return list(FAMILIES)
    wanted = [x.strip() for x in raw.split(",") if x.strip()]
    bad = [x for x in wanted if x not in FAMILIES]
    if bad:
        raise UsageError("unknown --select value(s): %s (allowed: %s)" % (", ".join(bad), ",".join(FAMILIES)))
    if not wanted:
        raise UsageError("--select is empty")
    return [f for f in FAMILIES if f in wanted]


def _emit(result: dict, out: Any) -> None:
    out.write(_json_dump(result) + "\n")
    out.flush()


def _write_report(path: Any, result: dict) -> Optional[str]:
    try:
        _atomic_write(Path(path), json.dumps(result, ensure_ascii=False, indent=1, default=str) + "\n", 0o600)
        return None
    except Exception as exc:
        return "could not write report %s: %s" % (path, exc)


def main(argv: Optional[List[str]] = None, *, system: Optional[RealSystem] = None,
         stdout: Any = None, stderr: Any = None) -> int:
    global log
    log = _default_log
    out = stdout or sys.stdout
    err = stderr or sys.stderr
    old_stderr = sys.stderr
    argv = list(sys.argv[1:] if argv is None else argv)
    parser = _build_parser()
    try:
        try:
            args = parser.parse_args(argv)
        except SystemExit as exc:
            return int(exc.code or 0)
        except UsageError as exc:
            result = _result_envelope("usage", "failed", False, 3, error={"code": "usage_error", "message": str(exc)})
            _emit(result, out)
            err.write("usage error: %s\n" % exc)
            return 3
        quiet = bool(args.quiet)
        if quiet:
            log = lambda msg: None  # type: ignore[assignment]
        # redirect module-level log to the supplied stderr when embedded/in tests
        sys.stderr = err

        cmd = args.command
        stage = args.stage
        if cmd in ("uninstall", "reinstall", "verify"):
            if stage:
                raise UsageError("use either the %s alias or 'apply --stage %s', not both" % (cmd, cmd))
            stage = cmd
            cmd = "apply"
        if cmd is None:
            cmd = "apply" if args.apply else "plan"
        if cmd == "plan" and args.apply:
            cmd = "apply"
        if cmd == "inspect" and args.apply:
            raise UsageError("inspect is read-only; remove --apply")
        if cmd == "apply" and not stage:
            stage = "all"
        if cmd == "plan" and stage and stage != "all":
            plan_preview_stage = stage
        else:
            plan_preview_stage = "all"
        select = _select_list(args.select)

        if args.simulate_root and not args.test_fixture:
            raise UsageError("--simulate-root requires --test-fixture")
        if args.test_fixture and cmd == "apply":
            result = _result_envelope("apply", "blocked", False, 2,
                                      runId=args.run_id, select=select,
                                      blockers=[_blocker("test_fixture_apply_unsupported", "bundle",
                                                         "--test-fixture is read-only; apply requires real macOS execution",
                                                         "global", select)],
                                      errors=[], failures=[], commands=[], steps=[])
            _emit(result, out)
            return 2

        simulate_root = None
        probe: dict = {}
        if args.test_fixture:
            simulate_root = args.simulate_root or None
            probe_path = Path(args.fixture_probe).expanduser() if args.fixture_probe else (
                Path(simulate_root).expanduser() / "fixture-probe.json" if simulate_root else None)
            if probe_path and probe_path.is_file():
                try:
                    probe = json.loads(probe_path.read_text(encoding="utf-8"))
                except Exception as exc:
                    raise UsageError("cannot parse --fixture-probe %s: %s" % (probe_path, exc))
                if not isinstance(probe, dict):
                    raise UsageError("--fixture-probe must be a JSON object")
        paths = make_paths(args, simulate_root=Path(simulate_root) if simulate_root else None, fixture_probe=probe)
        perr = validate_paths(paths)
        if perr:
            raise UsageError("invalid paths: " + "; ".join(perr))
        if not paths.home.is_dir():
            raise UsageError("--home does not exist or is not a directory: %s" % paths.home)

        if system is None:
            if args.test_fixture:
                system = FixtureSystem(paths.home, probe=probe, tmpdir=os.environ.get("TMPDIR") or tempfile.gettempdir())
            else:
                system = RealSystem(paths.home, admin_helper=args.admin_helper,
                                    tmpdir=os.environ.get("TMPDIR") or tempfile.gettempdir())
        else:
            system.home = paths.home
            if args.admin_helper is not None:
                system.admin_helper = args.admin_helper

        bundle = load_bundle(system, paths.bundle)
        if not paths.bundle.is_dir():
            raise UsageError("--bundle directory not found: %s" % paths.bundle)

        if cmd == "inspect":
            enforce = bool(getattr(system, "enforce_trust", True))
            bundle_trust = system.bundle_trust(paths.bundle) if enforce else {"ok": True, "skipped": True, "errors": [], "filesChecked": 0}
            inventory = build_inventory(system, paths, bundle, select, adopt_verified=args.adopt_verified_apps)
            quick = check_payload_hashes(system, bundle, full=False)
            result = inspect_result(inventory, bundle, payload_integrity=quick,
                                    bundle_trust=bundle_trust, trust_required=enforce)
            result["stateFile"] = str(paths.state_file)
            if bundle.missing_files:
                result["warnings"].append("bundle is missing required files: %s" % ", ".join(bundle.missing_files))
            if args.report:
                rp = Path(args.report).expanduser().resolve()
                result["reportPath"] = str(rp)
                err_msg = _write_report(rp, result)
                if err_msg:
                    result["warnings"].append(err_msg)
            _emit(result, out)
            return int(result["exitCode"])

        if cmd == "plan":
            root_ctx = get_root_context(system, paths)
            root_mode = bool(root_ctx.get("enabled"))
            enforce = bool(getattr(system, "enforce_trust", True)) or root_mode
            if enforce:
                bundle_trust = system.bundle_trust(paths.bundle)
                if root_mode:
                    helper_trust = {"ok": True, "skipped": True, "errors": [], "mode": "root-executor"}
                else:
                    helper_trust = system.admin_helper_trust(args.admin_helper, args.admin_helper_sha256)
            else:
                bundle_trust = {"ok": True, "skipped": True, "errors": [], "filesChecked": 0}
                helper_trust = {"ok": True, "skipped": True, "errors": []}
            inventory = build_inventory(system, paths, bundle, select, adopt_verified=args.adopt_verified_apps)
            quick = check_payload_hashes(system, bundle, full=False)
            state, sw = load_state(paths.state_file)
            plan = build_plan(system, paths, bundle, inventory, state, select=select,
                              run_id=args.run_id, console_external=args.console_external,
                              admin_helper=(None if root_mode else args.admin_helper), stage=plan_preview_stage,
                              payload_integrity=quick,
                              admin_helper_available=(None if root_mode else (system.is_executable(args.admin_helper) if args.admin_helper else None)),
                              enforce_trust=enforce, bundle_trust=bundle_trust, helper_trust=helper_trust,
                              root_context=root_ctx)
            plan["warnings"] = list(plan["warnings"]) + sw
            plan["bundleTrust"] = bundle_trust
            plan["helperTrust"] = helper_trust
            plan["rootMode"] = bool(root_mode)
            plan["rootExecutor"] = root_ctx if root_mode else {"enabled": False}
            plan["installRecord"] = inventory.get("installRecord")
            plan["adoptVerifiedApps"] = bool(args.adopt_verified_apps)
            plan["dryRun"] = True
            plan["changed"] = False
            if bundle.missing_files:
                plan["warnings"].append("bundle is missing required files: %s" % ", ".join(bundle.missing_files))
            if args.report:
                rp = Path(args.report).expanduser().resolve()
                plan["reportPath"] = str(rp)
                err_msg = _write_report(rp, plan)
                if err_msg:
                    plan["warnings"].append(err_msg)
            if plan_preview_stage != "all":
                plan["previewStage"] = plan_preview_stage
            _emit(plan, out)
            return int(plan["exitCode"])

        # apply
        # Trusted root-executor mode is resolved inside run_apply: root performs only the
        # explicit admin operations; every offline installer runs as the tenant uid/gid.
        report_path = Path(args.report).expanduser() if args.report else (Path(__file__).resolve().parent / "factory-reinstall-report.json")
        result = run_apply(system, paths, bundle, select=select, stage=stage, run_id=args.run_id,
                           console_external=args.console_external, admin_helper=args.admin_helper,
                           report_path=report_path, installer_timeout=args.installer_timeout,
                           adopt_verified=args.adopt_verified_apps,
                           admin_helper_sha256=args.admin_helper_sha256)
        _emit(result, out)
        return int(result["exitCode"])

    except UsageError as exc:
        result = _result_envelope("usage", "failed", False, 3, error={"code": "usage_error", "message": str(exc)})
        _emit(result, out)
        err.write("usage error: %s\n" % exc)
        return 3
    except KeyboardInterrupt:
        result = _result_envelope("apply", "failed", False, 130, error={"code": "interrupted", "message": "interrupted by signal"})
        _emit(result, out)
        err.write("interrupted\n")
        return 130
    except Exception as exc:  # never terminate without the machine-readable line
        import traceback
        tb = redact(traceback.format_exc(), 1800)
        err.write(tb + "\n")
        result = _result_envelope("error", "failed", False, 2,
                                  error={"code": "internal_error", "type": type(exc).__name__,
                                         "message": redact(str(exc), 500)})
        try:
            _emit(result, out)
        except Exception:
            pass
        return 2
    finally:
        sys.stderr = old_stderr


if __name__ == "__main__":
    sys.exit(main())
