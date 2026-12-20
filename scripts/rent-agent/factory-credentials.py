#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""factory-credentials.py - safe local credential reconfiguration for CATHE rent-agent.

Pure Python standard library (targets Python 3.7+; tested on Windows, written to
run on macOS's Python 3).  It is intentionally *only* a local helper: it never
sends the device token anywhere itself.  Verification is done by invoking the
real ``rent-agent.sh`` exactly once and reading only its exit code.

Security invariants (see FACTORY-CREDENTIALS.md for the full contract):

* deviceId / deviceToken are accepted ONLY as a JSON object on stdin
  (``--from-stdin``).  There are no --device-id / --device-token options, and
  unknown command-line arguments are never echoed.
* No password field is accepted.  Unknown JSON fields (including ``password``)
  cause the request to be rejected before anything is written.
* The token never appears in stdout, stderr, the status file, argv, or logs.
  The helper writes no logs.  The report script's stdout/stderr go to
  os.devnull and are never read or relayed.
* The env file is replaced atomically (same-directory 0600 temp file -> fsync
  -> os.replace -> directory fsync) and re-read/verified afterwards.
* On any failure after modification the old env is restored from memory (or
  the new env is removed when there was no old env / with --discard-old).
* --discard-old never restores or keeps old credentials.  Managed backups are
  opt-in (--backup) and rotated to a bounded count (default 2); from-scratch
  mode removes them.

Run ``factory-credentials.py --help`` for the CLI.
"""

import datetime
import errno
import json
import os
import re
import secrets
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import threading
import time

try:  # POSIX only
    import fcntl
except ImportError:  # pragma: no cover - Windows
    fcntl = None

try:  # Windows only
    import msvcrt
except ImportError:  # pragma: no cover - POSIX
    msvcrt = None


HELPER_VERSION = "1.0.0"
SCHEMA_VERSION = 1
API_BASE = "https://mycathe.cn"

DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,64}$", re.ASCII)
TOKEN_RE = re.compile(r"^[A-Fa-f0-9]{64}$", re.ASCII)
RUN_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$", re.ASCII)
ASSIGN_RE = re.compile(r"^(export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$")
SENSITIVE_KEY_RE = re.compile(
    r"(?i)(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_?KEY|API_?KEY|"
    r"ACCESS_?KEY|AUTH|COOKIE|(?:^|_)PASS(?:_|$))"
)
DANGEROUS_KEY_RE = re.compile(
    r"^(PATH|HOME|IFS|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|CDPATH|GLOBIGNORE|"
    r"PROMPT_COMMAND|PS4|TMPDIR|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*|"
    r"PYTHON.*|PERL.*|RUBY.*|NODE_.*|ELECTRON_.*)$"
)
CONTROLLED_KEYS = ("RENT_DEVICE_ID", "RENT_DEVICE_TOKEN", "RENT_API_BASE")

# Managed file names / patterns.  Cleanup only ever touches names matching
# these exact patterns inside the runtime directory / its backups subdirectory.
ENV_BASENAME = "rent-agent.env"
SCRIPT_BASENAME = "rent-agent.sh"
STATUS_BASENAME = "factory-credentials-status.json"
LOCK_BASENAME = ".rent-agent.env.lock"
BACKUP_DIRNAME = "backups"
ENV_TMP_RE = re.compile(r"^\.rent-agent\.env\.[0-9a-f]{16}\.tmp$")
BACKUP_TMP_RE = re.compile(r"^\.rent-agent\.env\.bak-[A-Za-z0-9-]+\.[0-9a-f]{16}\.tmp$")
BACKUP_RE = re.compile(r"^rent-agent\.env\.bak-[0-9]{8}T[0-9]{12}Z-[0-9a-f]{8}$")

MAX_INPUT_BYTES = 16 * 1024
MAX_ENV_BYTES = 256 * 1024
MAX_SETTING_RAW = 8 * 1024
MAX_SETTING_VALUE = 4 * 1024
MAX_BACKUP_KEEP = 10

IS_POSIX = os.name == "posix"
O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)

# Exit codes of the helper process (not of rent-agent.sh).
EXIT_OK = 0
EXIT_FAIL = 1
EXIT_TOKEN_REJECTED = 2


class Fatal(Exception):
    """Sanitised failure: only a fixed reason code, never a secret value."""

    def __init__(self, reason):
        Exception.__init__(self, reason)
        self.reason = reason


class Busy(Exception):
    """Could not acquire the runtime lock within the caller's budget."""


_INTERRUPTED = False


def _signal_handler(signum, frame):
    global _INTERRUPTED
    _INTERRUPTED = True


def _install_signal_handlers():
    """Install cooperative handlers on the main thread; return previous map."""
    if threading.current_thread() is not threading.main_thread():
        return {}
    previous = {}
    for name in ("SIGINT", "SIGTERM", "SIGHUP"):
        sig = getattr(signal, name, None)
        if sig is None:
            continue
        try:
            previous[sig] = signal.getsignal(sig)
            signal.signal(sig, _signal_handler)
        except (ValueError, OSError):
            pass
    return previous


def _restore_signal_handlers(previous):
    for sig, handler in previous.items():
        try:
            signal.signal(sig, handler)
        except (ValueError, OSError):
            pass


USAGE = """factory-credentials.py - safe local credential reconfiguration for CATHE rent-agent

Usage:
  python3 factory-credentials.py --from-stdin [--report-check | --validate-only]
        [--env-file PATH] [--script PATH] [--status-file PATH]
        [--discard-old | --backup [--backup-keep N]]
        [--report-timeout SECONDS] [--lock-timeout SECONDS]
        [--run-id ID] [--bash PATH]
  python3 factory-credentials.py --help
  python3 factory-credentials.py --version

Input (stdin, UTF-8 JSON; secrets MUST NOT be passed as command-line arguments):
  {"schemaVersion":1,"deviceId":"mini-01","deviceToken":"<64 hex chars>","runId":"<optional>"}
  Allowed keys: schemaVersion, deviceId, deviceToken, runId.  Unknown keys are rejected.
  apiBase is fixed to https://mycathe.cn.  No password is accepted or stored.

Modes:
  --report-check (default)
      Validate request + runtime, atomically write rent-agent.env, re-read and
      verify it, invoke rent-agent.sh ONCE with stdin/stdout/stderr discarded,
      and map only its exit code (0 ok, 2 token rejected, anything else failed).
      On failure the previous env is restored (or the new env is removed).
      This is the mode the GUI must use for a real reconfiguration.
  --validate-only
      Validate stdin fields/options only.  Does NOT touch the disk, does NOT
      check the runtime, does NOT run rent-agent.sh, does NOT write the status
      file.  Result: ok=true, stage="validated", configured=false,
      verified=false, tokenAccepted=null.  Never present this as "configured".

Safety options:
  --discard-old   From-scratch mode: never retain old credentials for rollback,
                  never create backups, remove helper-managed backups; on failure
                  or interruption the new env is removed (old env is NOT restored).
  --backup        Opt-in persistent backup of the previous env (0600, under
                  <env-dir>/backups/), rotated to keep at most --backup-keep
                  (default 2) most recent files.  Default: no persistent backup.
  --env-file PATH Default: $HOME/.rent-agent/rent-agent.env.  Basename must be
                  rent-agent.env in report-check mode (the script sources that
                  exact file next to itself).
  --script PATH   Default: rent-agent.sh in the env file's directory.
  --status-file   Machine-readable result copy, written atomically with 0600 in
                  report-check mode only.  Default:
                  $HOME/.rent-agent/factory-credentials-status.json.
  --run-id ID     Echoed in the result/status; if also present in stdin they
                  must match.  Allowed: [A-Za-z0-9._:-]{1,128}.
  --report-timeout Default 600 seconds (1..3600).  On timeout the report
                  process group is killed and the change is rolled back.
  --lock-timeout   Default 15 seconds (0..120) to wait for the per-env lock.
  --backup-keep    Default 2 (0..10).  --backup requires at least 1.
  --bash PATH      Advanced/testing only: bash used to run rent-agent.sh.
                   Default: /bin/bash, else bash on PATH.

Output: exactly one line of JSON on stdout.  It never contains the device token,
old credentials, env content, or script output.  Exit codes: 0 operation ok,
2 token rejected (and change rolled back), 1 any other failure/usage error.
See FACTORY-CREDENTIALS.md for the complete field/reason contract.
"""


# ---------------------------------------------------------------------------
# Small utilities
# ---------------------------------------------------------------------------

def _now_utc():
    now = datetime.datetime.now(datetime.timezone.utc)
    stamp = now.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    return stamp, int(now.timestamp() * 1000)


def _json_line(obj):
    return json.dumps(obj, ensure_ascii=True, sort_keys=True, separators=(",", ":"))


def _lstat_or_none(path):
    try:
        return os.lstat(path)
    except FileNotFoundError:
        return None
    except OSError:
        return None


def _lexists(path):
    try:
        os.lstat(path)
        return True
    except OSError:
        return False


def _home_dir():
    home = os.environ.get("HOME")
    if not home:
        home = os.path.expanduser("~")
    if not home or home == "~":
        return None
    return os.path.abspath(home)


def _has_control(value):
    return any(ord(ch) < 32 or ord(ch) == 127 for ch in value)


def _fsync_dir(directory):
    if not IS_POSIX:
        return
    try:
        fd = os.open(directory, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def _build_base(opts):
    return {
        "schemaVersion": SCHEMA_VERSION,
        "helperVersion": HELPER_VERSION,
        "ok": False,
        "stage": "rejected",
        "configured": False,
        "verified": False,
        "deviceId": None,
        "tokenAccepted": None,
        "exitCode": None,
        "reportRan": False,
        "mode": "discard_old" if opts.get("discard_old") else "reconfigure",
        "verification": "format_only" if opts.get("validate_only") else "report_check",
        "rollback": {"performed": False, "action": "none"},
        "reason": "internal_error",
        "runId": None,
        "envFile": opts.get("env_file"),
        "preservedKeys": [],
        "droppedKeys": [],
        "timestamp": None,
        "timestampEpochMs": None,
        "statusWritten": False,
    }


def _exit_code_for(result):
    if result.get("ok"):
        return EXIT_OK
    if result.get("reason") == "token_rejected" and result.get("stage") != "rollback_failed":
        return EXIT_TOKEN_REJECTED
    return EXIT_FAIL


# ---------------------------------------------------------------------------
# Command-line parsing (never echo argv values)
# ---------------------------------------------------------------------------

_VALUE_OPTS = {
    "--env-file": "env_file",
    "--script": "script",
    "--status-file": "status_file",
    "--run-id": "run_id",
    "--report-timeout": "report_timeout_raw",
    "--lock-timeout": "lock_timeout_raw",
    "--backup-keep": "backup_keep_raw",
    "--bash": "bash",
}
_FLAG_OPTS = {
    "--from-stdin": "from_stdin",
    "--validate-only": "validate_only",
    "--report-check": "report_check",
    "--discard-old": "discard_old",
    "--backup": "backup",
}


def parse_cli(argv):
    """Return (opts, error_reason).  Never includes argv values in errors."""
    opts = {
        "from_stdin": False,
        "validate_only": False,
        "report_check": False,
        "discard_old": False,
        "backup": False,
        "backup_keep": 2,
        "report_timeout": 600,
        "lock_timeout": 15,
        "env_file": None,
        "script": None,
        "status_file": None,
        "run_id": None,
        "bash": None,
        "help": False,
        "version": False,
        "mode": "report_check",
    }
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg in ("--help", "-h"):
            opts["help"] = True
            i += 1
            continue
        if arg == "--version":
            opts["version"] = True
            i += 1
            continue
        name = arg
        value = None
        has_eq = False
        if arg.startswith("-") and "=" in arg:
            name, value = arg.split("=", 1)
            has_eq = True
        if name in _FLAG_OPTS:
            if has_eq:
                return opts, "invalid_option"
            opts[_FLAG_OPTS[name]] = True
        elif name in _VALUE_OPTS:
            if not has_eq:
                if i + 1 >= len(argv):
                    return opts, "missing_option_value"
                value = argv[i + 1]
                i += 1
            if value is None or value == "" or _has_control(value):
                return opts, "invalid_option_value"
            opts[_VALUE_OPTS[name]] = value
        else:
            # Deliberately do not echo the offending argument: it could be a
            # secret pasted into the wrong option by a caller.
            return opts, ("unknown_option" if arg.startswith("-") else "unexpected_argument")
        i += 1

    if opts["help"] or opts["version"]:
        return opts, None
    if opts["validate_only"] and opts["report_check"]:
        return opts, "conflicting_options"
    if opts["validate_only"]:
        opts["mode"] = "validate_only"
    if opts["mode"] == "validate_only" and (opts["discard_old"] or opts["backup"]):
        return opts, "conflicting_options"
    if opts["discard_old"] and opts["backup"]:
        return opts, "conflicting_options"

    if opts.get("report_timeout_raw") is not None:
        raw = opts["report_timeout_raw"]
        if not re.match(r"^[0-9]{1,4}$", raw):
            return opts, "invalid_option_value"
        val = int(raw)
        if val < 1 or val > 3600:
            return opts, "invalid_option_value"
        opts["report_timeout"] = val
    if opts.get("lock_timeout_raw") is not None:
        raw = opts["lock_timeout_raw"]
        if not re.match(r"^[0-9]{1,3}$", raw):
            return opts, "invalid_option_value"
        val = int(raw)
        if val < 0 or val > 120:
            return opts, "invalid_option_value"
        opts["lock_timeout"] = val
    if opts.get("backup_keep_raw") is not None:
        raw = opts["backup_keep_raw"]
        if not re.match(r"^[0-9]{1,2}$", raw):
            return opts, "invalid_option_value"
        val = int(raw)
        if val < 0 or val > MAX_BACKUP_KEEP:
            return opts, "invalid_option_value"
        opts["backup_keep"] = val
    if opts["backup"] and opts["backup_keep"] < 1:
        return opts, "invalid_option_value"

    if opts["run_id"] is not None:
        if not RUN_ID_RE.fullmatch(opts["run_id"]):
            opts["run_id"] = None
            return opts, "invalid_run_id"
    return opts, None


def _resolve_paths(opts):
    home = _home_dir()
    if not home:
        raise Fatal("home_unavailable")
    opts["home"] = home
    if opts["env_file"] is None:
        opts["env_file"] = os.path.join(home, ".rent-agent", ENV_BASENAME)
    else:
        opts["env_file"] = os.path.abspath(os.path.expanduser(opts["env_file"]))
    if opts["script"] is None:
        opts["script"] = os.path.join(os.path.dirname(opts["env_file"]), SCRIPT_BASENAME)
    else:
        opts["script"] = os.path.abspath(os.path.expanduser(opts["script"]))
    if opts["status_file"] is None:
        opts["status_file"] = os.path.join(home, ".rent-agent", STATUS_BASENAME)
    else:
        opts["status_file"] = os.path.abspath(os.path.expanduser(opts["status_file"]))
    if opts["bash"] is not None and (os.sep in opts["bash"] or (os.altsep and os.altsep in opts["bash"])):
        opts["bash"] = os.path.abspath(os.path.expanduser(opts["bash"]))


# ---------------------------------------------------------------------------
# Request validation (stdin JSON)
# ---------------------------------------------------------------------------

class _RequestError(ValueError):
    pass


def _no_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise _RequestError("duplicate")
        result[key] = value
    return result


def _reject_constant(value):
    raise _RequestError("constant")


def parse_request(data, cli_run_id):
    """Validate stdin bytes and return {'deviceId','deviceToken','runId'}.

    Raises Fatal with a fixed reason only; never includes the offending value.
    """
    if len(data) > MAX_INPUT_BYTES:
        raise Fatal("request_too_large")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise Fatal("invalid_json")
    if not text.strip():
        raise Fatal("invalid_json")
    try:
        obj = json.loads(
            text,
            object_pairs_hook=_no_duplicate_keys,
            parse_constant=_reject_constant,
        )
    except _RequestError:
        raise Fatal("invalid_json")
    except Exception:
        raise Fatal("invalid_json")
    if not isinstance(obj, dict):
        raise Fatal("invalid_request")

    allowed = ("schemaVersion", "deviceId", "deviceToken", "runId")
    for key in obj.keys():
        if key not in allowed:
            raise Fatal("unexpected_field")

    if "schemaVersion" in obj:
        sv = obj["schemaVersion"]
        if isinstance(sv, bool) or not isinstance(sv, int) or sv != SCHEMA_VERSION:
            raise Fatal("invalid_schema_version")

    if "deviceId" not in obj:
        raise Fatal("missing_device_id")
    device_id = obj["deviceId"]
    if not isinstance(device_id, str) or not DEVICE_ID_RE.fullmatch(device_id):
        raise Fatal("invalid_device_id")

    if "deviceToken" not in obj:
        raise Fatal("missing_device_token")
    token = obj["deviceToken"]
    if not isinstance(token, str) or not TOKEN_RE.fullmatch(token):
        raise Fatal("invalid_device_token")

    request_run_id = None
    if "runId" in obj:
        request_run_id = obj["runId"]
        if not isinstance(request_run_id, str) or not RUN_ID_RE.fullmatch(request_run_id):
            raise Fatal("invalid_run_id")

    if cli_run_id is not None and request_run_id is not None and cli_run_id != request_run_id:
        raise Fatal("run_id_mismatch")
    effective_run_id = cli_run_id if cli_run_id is not None else request_run_id
    return {"deviceId": device_id, "deviceToken": token, "runId": effective_run_id}


# ---------------------------------------------------------------------------
# Old env parsing / new env rendering
# ---------------------------------------------------------------------------

def _extract_old_rent_hints(text):
    """Collect old RENT_* token-like values so they can be kept out of the new env."""
    hints = set()
    for raw in text.split("\n"):
        line = raw.rstrip("\r").strip()
        m = ASSIGN_RE.match(line)
        if not m:
            continue
        key = m.group(2)
        if not key.startswith("RENT_"):
            continue
        rhs = m.group(3).strip()
        if len(rhs) >= 2 and rhs[0] == rhs[-1] and rhs[0] in ("'", '"'):
            rhs = rhs[1:-1]
        # Only credential-like values (never RENT_API_BASE or RENT_DEVICE_ID):
        # those are the ones that must not survive anywhere in the new env.
        if key == "RENT_DEVICE_TOKEN" or SENSITIVE_KEY_RE.search(key):
            if len(rhs) >= 8:
                hints.add(rhs)
    return hints


def _literal_rhs(rhs):
    """Parse a simple literal assignment RHS; return None if not safely literal.

    Rejects shell expansion markers ($, backtick, ~) and control characters.
    shlex.split only removes quotes/escapes; it never executes anything.
    Re-emitting via shlex.quote makes the value shell-safe.
    """
    if len(rhs) > MAX_SETTING_RAW:
        return None
    if any(ch in rhs for ch in ("$", "`", "~")):
        return None
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in rhs):
        return None
    try:
        parts = shlex.split(rhs, comments=False, posix=True)
    except ValueError:
        return None
    if len(parts) == 0:
        return "" if rhs.strip() == "" else None
    if len(parts) != 1:
        return None
    value = parts[0]
    if len(value) > MAX_SETTING_VALUE:
        return None
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in value):
        return None
    return value


def _key_is_forbidden(key):
    if key.startswith("RENT_"):
        return True
    if SENSITIVE_KEY_RE.search(key):
        return True
    if DANGEROUS_KEY_RE.match(key):
        return True
    return False


def parse_preserved_settings(text, old_hints):
    """Return (preserved, dropped_keys).

    preserved maps key -> (literal_value, exported_bool).  Only simple literal
    non-sensitive, non-RENT assignments survive.  Comments, malformed lines,
    expansions, old secrets and dangerous runtime variables are dropped.  Old
    comments/values are never copied verbatim.
    """
    preserved = {}
    dropped = set()
    for raw in text.split("\n"):
        line = raw.rstrip("\r")
        stripped = line.strip()
        if not stripped:
            continue
        if "\x00" in stripped:
            continue
        if stripped.startswith("#"):
            continue
        if any(ord(ch) < 32 and ch != "\t" for ch in stripped):
            continue
        m = ASSIGN_RE.match(stripped)
        if not m:
            continue
        exported = bool(m.group(1))
        key = m.group(2)
        rhs = m.group(3)
        if key in CONTROLLED_KEYS:
            continue
        if _key_is_forbidden(key):
            dropped.add(key)
            continue
        value = _literal_rhs(rhs)
        if value is None:
            dropped.add(key)
            continue
        leaked = False
        for hint in old_hints:
            if hint and (hint in value or hint in rhs):
                leaked = True
                break
        if leaked:
            dropped.add(key)
            continue
        previous_exported = preserved[key][1] if key in preserved else False
        preserved[key] = (value, exported or previous_exported)
    return preserved, dropped


def render_env(device_id, device_token, preserved):
    lines = [
        "# Managed by factory-credentials.py (CATHE rent-agent). RENT_* credentials are",
        "# rewritten by the credential helper; reconfiguration replaces them atomically.",
        "RENT_DEVICE_ID=" + device_id,
        "RENT_DEVICE_TOKEN=" + device_token,
        "RENT_API_BASE=" + API_BASE,
    ]
    if preserved:
        lines.append("# Preserved non-sensitive settings (literal values only):")
        for key in sorted(preserved.keys()):
            value, exported = preserved[key]
            prefix = "export " if exported else ""
            lines.append(prefix + key + "=" + shlex.quote(value))
    return ("\n".join(lines) + "\n").encode("utf-8")


def parse_rent_fields(text):
    """Parse RENT_* assignments from an env text; None if duplicate/odd."""
    fields = {}
    for raw in text.split("\n"):
        stripped = raw.strip()
        m = ASSIGN_RE.match(stripped)
        if not m:
            continue
        key = m.group(2)
        if not key.startswith("RENT_"):
            continue
        if key in fields:
            return None
        fields[key] = m.group(3)
    return fields


def expected_rent_fields(device_id, device_token):
    return {
        "RENT_DEVICE_ID": device_id,
        "RENT_DEVICE_TOKEN": device_token,
        "RENT_API_BASE": API_BASE,
    }


# ---------------------------------------------------------------------------
# Safe filesystem primitives
# ---------------------------------------------------------------------------

def _read_fd_all(fd, limit):
    chunks = []
    total = 0
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        total += len(chunk)
        if total > limit:
            raise Fatal("env_too_large")
        chunks.append(chunk)
    return b"".join(chunks)


def _read_regular_file(path, limit=MAX_ENV_BYTES):
    """Read a regular, non-symlink file the caller already validated."""
    fd = os.open(path, os.O_RDONLY | O_NOFOLLOW | getattr(os, "O_BINARY", 0))
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise Fatal("unsafe_env_path")
        if IS_POSIX and st.st_uid != os.geteuid():
            raise Fatal("unsafe_env_path")
        if st.st_size > limit:
            raise Fatal("env_too_large")
        return _read_fd_all(fd, limit)
    finally:
        os.close(fd)


def read_env_file(env_path):
    """Return {'exists','bytes','mode'} or raise Fatal (sanitised)."""
    st = _lstat_or_none(env_path)
    if st is None:
        if _lexists(env_path):
            raise Fatal("env_read_failed")
        return {"exists": False, "bytes": None, "mode": None}
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise Fatal("unsafe_env_path")
    if IS_POSIX and st.st_uid != os.geteuid():
        raise Fatal("unsafe_env_path")
    if st.st_size > MAX_ENV_BYTES:
        raise Fatal("env_too_large")
    try:
        data = _read_regular_file(env_path, MAX_ENV_BYTES)
    except Fatal:
        raise
    except FileNotFoundError:
        return {"exists": False, "bytes": None, "mode": None}
    except OSError:
        raise Fatal("env_read_failed")
    return {"exists": True, "bytes": data, "mode": stat.S_IMODE(st.st_mode)}


def _temp_name(directory, base):
    for _ in range(16):
        candidate = os.path.join(directory, "." + base + "." + secrets.token_hex(8) + ".tmp")
        if not _lexists(candidate):
            return candidate
    raise OSError("temporary file name collision")


def atomic_write_private(path, data, mode=0o600):
    """Same-directory temp file (mode 0600) -> fsync -> os.replace -> fsync dir."""
    directory = os.path.dirname(path)
    tmp = _temp_name(directory, os.path.basename(path))
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0) | O_NOFOLLOW
    fd = None
    replaced = False
    try:
        fd = os.open(tmp, flags, mode)
        view = memoryview(data)
        written = 0
        while written < len(view):
            count = os.write(fd, view[written:])
            if count <= 0:
                raise OSError("short write")
            written += count
        os.fsync(fd)
        if IS_POSIX:
            os.fchmod(fd, mode)
        os.close(fd)
        fd = None
        if not IS_POSIX:
            try:
                os.chmod(tmp, mode)
            except OSError:
                pass
        os.replace(tmp, path)
        replaced = True
        _fsync_dir(directory)
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        if not replaced:
            try:
                os.unlink(tmp)
            except OSError:
                pass


def _cleanup_stale_temps(directory, pattern):
    try:
        names = os.listdir(directory)
    except OSError:
        return
    for name in names:
        if not pattern.match(name):
            continue
        path = os.path.join(directory, name)
        try:
            st = os.lstat(path)
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                continue
            if IS_POSIX and st.st_uid != os.geteuid():
                continue
            os.unlink(path)
        except OSError:
            pass


def cleanup_stale_env_temps(env_dir):
    _cleanup_stale_temps(env_dir, ENV_TMP_RE)


def cleanup_stale_backup_temps(backup_dir):
    _cleanup_stale_temps(backup_dir, BACKUP_TMP_RE)


def verify_written_env(env_path, expected_bytes, request):
    """Re-read the file and prove the new values/mode are actually in place."""
    try:
        st = os.lstat(env_path)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            return False
        if IS_POSIX:
            if stat.S_IMODE(st.st_mode) != 0o600:
                return False
            if st.st_uid != os.geteuid():
                return False
        if st.st_size != len(expected_bytes):
            return False
        data = _read_regular_file(env_path, len(expected_bytes) + 1)
        if data != expected_bytes:
            return False
        fields = parse_rent_fields(expected_bytes.decode("utf-8"))
        if fields is None or fields != expected_rent_fields(request["deviceId"], request["deviceToken"]):
            return False
        return True
    except Exception:
        return False


def verify_restored_env(env_path, old_bytes):
    try:
        st = os.lstat(env_path)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            return False
        if IS_POSIX:
            if stat.S_IMODE(st.st_mode) != 0o600:
                return False
            if st.st_uid != os.geteuid():
                return False
        data = _read_regular_file(env_path, len(old_bytes) + 1)
        return data == old_bytes
    except Exception:
        return False


# ---------------------------------------------------------------------------
# Managed backups (opt-in, bounded)
# ---------------------------------------------------------------------------

def _backup_dir(env_dir):
    return os.path.join(env_dir, BACKUP_DIRNAME)


def _validate_backup_dir(bdir, must_exist):
    st = _lstat_or_none(bdir)
    if st is None:
        if must_exist:
            return False
        return True
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        return False
    if IS_POSIX:
        if st.st_uid != os.geteuid():
            return False
        if st.st_mode & 0o022:
            return False
    return True


def _list_managed_backups(env_dir):
    bdir = _backup_dir(env_dir)
    if not _validate_backup_dir(bdir, must_exist=True):
        if _lstat_or_none(bdir) is None:
            return []
        raise Fatal("unsafe_backup_dir")
    result = []
    for name in os.listdir(bdir):
        if not BACKUP_RE.match(name):
            continue
        path = os.path.join(bdir, name)
        try:
            st = os.lstat(path)
        except OSError:
            continue
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            continue
        if IS_POSIX and st.st_uid != os.geteuid():
            continue
        result.append(path)
    return sorted(result)


def create_backup(env_dir, old_bytes):
    bdir = _backup_dir(env_dir)
    st = _lstat_or_none(bdir)
    if st is None:
        os.mkdir(bdir, 0o700)
        if IS_POSIX:
            os.chmod(bdir, 0o700)
        _fsync_dir(env_dir)
    if not _validate_backup_dir(bdir, must_exist=True):
        raise Fatal("unsafe_backup_dir")
    cleanup_stale_backup_temps(bdir)
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    name = "rent-agent.env.bak-" + stamp + "-" + secrets.token_hex(4)
    path = os.path.join(bdir, name)
    try:
        atomic_write_private(path, old_bytes, 0o600)
    except Exception:
        try:
            os.unlink(path)
        except OSError:
            pass
        raise
    return path


def prune_backups(env_dir, keep):
    files = _list_managed_backups(env_dir)
    if keep < 0:
        keep = 0
    excess = len(files) - keep
    if excess <= 0:
        return
    for path in files[:excess]:
        os.unlink(path)


def purge_managed_backups(env_dir):
    """Remove every helper-managed backup (and stale backup temps).

    Only strict managed-name files inside <env-dir>/backups are touched; other
    files/directories there are left alone.
    """
    bdir = _backup_dir(env_dir)
    st = _lstat_or_none(bdir)
    if st is None:
        return
    if not _validate_backup_dir(bdir, must_exist=True):
        raise Fatal("unsafe_backup_dir")
    cleanup_stale_backup_temps(bdir)
    names = os.listdir(bdir)
    for name in names:
        if not BACKUP_RE.match(name):
            continue
        path = os.path.join(bdir, name)
        lst = os.lstat(path)
        if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode):
            continue
        if IS_POSIX and lst.st_uid != os.geteuid():
            continue
        os.unlink(path)
    try:
        if not os.listdir(bdir):
            os.rmdir(bdir)
    except OSError:
        pass


# ---------------------------------------------------------------------------
# Runtime lock and status file
# ---------------------------------------------------------------------------

def _lock_path(env_dir):
    return os.path.join(env_dir, LOCK_BASENAME)


def acquire_lock(lock_path, timeout):
    """Exclusive per-env lock, held across read -> write -> report -> rollback.

    flock on POSIX; msvcrt byte-range lock on Windows.  The lock file is never
    unlinked (unlinking a lock file introduces a classic lock-inode race).
    """
    flags = os.O_RDWR | os.O_CREAT | O_NOFOLLOW | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(lock_path, flags, 0o600)
    except OSError:
        raise Fatal("lock_failed")
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise Fatal("unsafe_lock_file")
        if IS_POSIX:
            if st.st_uid != os.geteuid():
                raise Fatal("unsafe_lock_file")
            try:
                os.fchmod(fd, 0o600)
            except OSError:
                pass
            deadline = time.monotonic() + max(0, timeout)
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    return fd
                except OSError:
                    if time.monotonic() >= deadline:
                        raise Busy()
                    time.sleep(0.05)
        else:
            if msvcrt is None:
                raise Fatal("lock_failed")
            if os.fstat(fd).st_size == 0:
                os.write(fd, b"\x00")
            deadline = time.monotonic() + max(0, timeout)
            while True:
                try:
                    os.lseek(fd, 0, os.SEEK_SET)
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                    return fd
                except OSError:
                    if time.monotonic() >= deadline:
                        raise Busy()
                    time.sleep(0.05)
    except Exception:
        try:
            os.close(fd)
        except OSError:
            pass
        raise


def release_lock(fd):
    if fd is None:
        return
    try:
        if IS_POSIX:
            fcntl.flock(fd, fcntl.LOCK_UN)
        elif msvcrt is not None:
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
    except OSError:
        pass
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def _validate_status_path(path, opts):
    """Ensure status file cannot equal the env/script/lock and lives in a safe dir."""
    env_path = opts["env_file"]
    script = opts["script"]
    env_dir = os.path.dirname(env_path)
    if not path or _has_control(path):
        raise Fatal("invalid_status_path")
    abspath = os.path.abspath(path)
    if abspath == os.path.abspath(env_path) or abspath == os.path.abspath(script):
        raise Fatal("invalid_status_path")
    if abspath == os.path.abspath(_lock_path(env_dir)):
        raise Fatal("invalid_status_path")
    if os.path.realpath(abspath) == os.path.realpath(env_path):
        raise Fatal("invalid_status_path")

    st = _lstat_or_none(abspath)
    if st is not None:
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            raise Fatal("unsafe_status_path")
        if IS_POSIX and st.st_uid != os.geteuid():
            raise Fatal("unsafe_status_path")

    parent = os.path.dirname(abspath)
    current = parent
    while True:
        pst = _lstat_or_none(current)
        if pst is not None:
            if stat.S_ISLNK(pst.st_mode) or not stat.S_ISDIR(pst.st_mode):
                raise Fatal("unsafe_status_path")
            if IS_POSIX:
                if pst.st_uid != os.geteuid():
                    raise Fatal("unsafe_status_path")
                if pst.st_mode & 0o022:
                    raise Fatal("unsafe_status_path")
            if not os.access(current, os.W_OK | os.X_OK):
                raise Fatal("unsafe_status_path")
            return
        upper = os.path.dirname(current)
        if upper == current:
            raise Fatal("unsafe_status_path")
        current = upper


def _write_status(path, result, opts):
    try:
        _validate_status_path(path, opts)
        parent = os.path.dirname(path)
        if _lstat_or_none(parent) is None:
            os.makedirs(parent, mode=0o700, exist_ok=True)
        _validate_status_path(path, opts)
        data = (_json_line(result) + "\n").encode("utf-8")
        atomic_write_private(path, data, 0o600)
        return True
    except Exception:
        return False


# ---------------------------------------------------------------------------
# Runtime preflight
# ---------------------------------------------------------------------------

def _resolve_bash(override):
    candidates = []
    if override:
        candidate = override
        if os.sep not in candidate and not (os.altsep and os.altsep in candidate):
            found = shutil.which(candidate)
            candidate = found or candidate
        candidates.append(os.path.abspath(candidate))
    else:
        if os.path.isfile("/bin/bash") and os.access("/bin/bash", os.X_OK):
            candidates.append("/bin/bash")
        else:
            found = shutil.which("bash")
            if found:
                candidates.append(found)
    for candidate in candidates:
        try:
            if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
                return candidate
        except OSError:
            pass
    return None


def validate_runtime(opts):
    """Preflight checks for report-check.  No writes, no network."""
    env_path = opts["env_file"]
    env_dir = os.path.dirname(env_path)
    script = opts["script"]
    home = opts["home"]

    if os.path.basename(env_path) != ENV_BASENAME:
        raise Fatal("invalid_env_file")
    if os.path.basename(script) != SCRIPT_BASENAME:
        raise Fatal("invalid_script_path")
    if os.path.realpath(env_dir) != os.path.realpath(os.path.dirname(script)):
        raise Fatal("script_not_sibling_to_env")

    st = _lstat_or_none(env_dir)
    if st is None:
        raise Fatal("runtime_dir_missing")
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise Fatal("unsafe_env_dir")
    if IS_POSIX:
        if st.st_uid != os.geteuid():
            raise Fatal("unsafe_env_dir")
        if st.st_mode & 0o022:
            raise Fatal("unsafe_env_dir")
    if not os.access(env_dir, os.W_OK | os.X_OK):
        raise Fatal("env_dir_not_writable")

    sst = _lstat_or_none(script)
    if sst is None:
        raise Fatal("script_missing")
    if stat.S_ISLNK(sst.st_mode) or not stat.S_ISREG(sst.st_mode):
        raise Fatal("unsafe_script")
    if IS_POSIX:
        if sst.st_uid != os.geteuid():
            raise Fatal("unsafe_script")
        if sst.st_mode & 0o022:
            raise Fatal("unsafe_script")
    if not os.access(script, os.R_OK):
        raise Fatal("script_unreadable")

    bash = _resolve_bash(opts.get("bash"))
    if not bash:
        raise Fatal("bash_missing")
    opts["resolved_bash"] = bash

    est = _lstat_or_none(env_path)
    if est is not None:
        if stat.S_ISLNK(est.st_mode) or not stat.S_ISREG(est.st_mode):
            raise Fatal("unsafe_env_path")
        if IS_POSIX and est.st_uid != os.geteuid():
            raise Fatal("unsafe_env_path")
        if est.st_size > MAX_ENV_BYTES:
            raise Fatal("env_too_large")

    if not home or not os.path.isdir(home):
        raise Fatal("home_unavailable")

    _validate_status_path(opts["status_file"], opts)


# ---------------------------------------------------------------------------
# Report invocation (exit code only; stdout/stderr never read or relayed)
# ---------------------------------------------------------------------------

def _report_environment(home):
    env = {}
    allow = ("USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TERM")
    if not IS_POSIX:
        allow += (
            "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP",
            "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMFILES",
            "PROGRAMFILES(X86)", "PROGRAMDATA", "OS", "NUMBER_OF_PROCESSORS",
            "PROCESSOR_ARCHITECTURE", "HOMEDRIVE", "HOMEPATH",
        )
    for key in allow:
        value = os.environ.get(key)
        if value is not None:
            env[key] = value
    env["HOME"] = home
    if IS_POSIX:
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    else:
        env["PATH"] = os.environ.get("PATH") or "/usr/bin:/bin"
    return env


def _terminate_report_process(proc):
    if IS_POSIX:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            try:
                proc.terminate()
            except OSError:
                pass
        try:
            proc.wait(timeout=2)
            return
        except subprocess.TimeoutExpired:
            pass
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            try:
                proc.kill()
            except OSError:
                pass
        try:
            proc.wait(timeout=2)
        except Exception:
            pass
    else:
        try:
            proc.terminate()
        except OSError:
            pass
        try:
            proc.wait(timeout=1.5)
            return
        except subprocess.TimeoutExpired:
            pass
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
            )
        except Exception:
            try:
                proc.kill()
            except OSError:
                pass
        try:
            proc.wait(timeout=2)
        except Exception:
            pass


def run_report_once(bash, script, env_dir, home, timeout):
    """Run rent-agent.sh once; return {'ran','exit_code','reason'}.

    stdin/stdout/stderr are all os.devnull.  Nothing printed by the script is
    captured, retained, or relayed.  Only the exit code is inspected.
    """
    if _INTERRUPTED:
        return {"ran": False, "exit_code": None, "reason": "interrupted"}
    kwargs = {
        "cwd": env_dir,
        "env": _report_environment(home),
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
    }
    if IS_POSIX:
        kwargs["start_new_session"] = True
    else:
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    try:
        proc = subprocess.Popen([bash, script], **kwargs)
    except Exception:
        return {"ran": False, "exit_code": None, "reason": "report_spawn_failed"}

    deadline = time.monotonic() + timeout
    reason = None
    while True:
        code = proc.poll()
        if code is not None:
            return {"ran": True, "exit_code": code, "reason": None}
        if _INTERRUPTED:
            reason = "interrupted"
            break
        if time.monotonic() >= deadline:
            reason = "report_timeout"
            break
        time.sleep(0.05)
    _terminate_report_process(proc)
    return {"ran": True, "exit_code": None, "reason": reason}


# ---------------------------------------------------------------------------
# Rollback and locked transaction body
# ---------------------------------------------------------------------------

def _remove_backup_created(tx):
    path = tx.get("backup_created")
    if not path:
        return True
    try:
        if _lexists(path):
            st = os.lstat(path)
            if stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode):
                return False
            os.unlink(path)
        tx["backup_created"] = None
        return True
    except OSError:
        return False


def _rollback(tx, opts):
    """Restore previous state after a failure.  Returns {performed, action}."""
    env_path = tx["env_path"]
    env_dir = os.path.dirname(env_path)
    if opts["discard_old"]:
        # From-scratch semantics: never restore or keep old material.
        try:
            if _lexists(env_path):
                st = os.lstat(env_path)
                if stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode):
                    return {"performed": False, "action": "failed"}
                os.unlink(env_path)
                _fsync_dir(env_dir)
            purge_managed_backups(env_dir)
            cleanup_stale_env_temps(env_dir)
            return {"performed": True, "action": "removed"}
        except Exception:
            return {"performed": False, "action": "failed"}

    if tx["old_exists"] and tx["restore_bytes"] is not None:
        if not tx["replaced"]:
            if not _remove_backup_created(tx):
                return {"performed": False, "action": "failed"}
            return {"performed": False, "action": "none"}
        try:
            atomic_write_private(env_path, tx["restore_bytes"], 0o600)
            if not verify_restored_env(env_path, tx["restore_bytes"]):
                return {"performed": False, "action": "failed"}
            if not _remove_backup_created(tx):
                return {"performed": False, "action": "failed"}
            return {"performed": True, "action": "restored"}
        except Exception:
            return {"performed": False, "action": "failed"}

    # No previous env: rollback means removing the new env (if we wrote it).
    try:
        if tx["replaced"]:
            if _lexists(env_path):
                st = os.lstat(env_path)
                if stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode):
                    return {"performed": False, "action": "failed"}
                os.unlink(env_path)
                _fsync_dir(env_dir)
            if not _remove_backup_created(tx):
                return {"performed": False, "action": "failed"}
            return {"performed": True, "action": "removed"}
        if not _remove_backup_created(tx):
            return {"performed": False, "action": "failed"}
        return {"performed": False, "action": "none"}
    except Exception:
        return {"performed": False, "action": "failed"}


def _fail(tx, opts, base, reason, stage_hint, token_accepted=None, exit_code=None, ran=False):
    rb = _rollback(tx, opts)
    if rb["action"] == "failed":
        stage = "rollback_failed"
    elif rb["performed"] or stage_hint == "rolled_back":
        stage = "rolled_back"
    else:
        stage = stage_hint
    base.update(
        ok=False,
        stage=stage,
        configured=False,
        verified=False,
        tokenAccepted=token_accepted,
        exitCode=exit_code,
        reportRan=ran,
        reason=reason,
        rollback=rb,
    )
    return base


def _locked_attempt(request, opts, base, tx):
    env_path = tx["env_path"]
    env_dir = os.path.dirname(env_path)
    device_id = request["deviceId"]
    device_token = request["deviceToken"]
    try:
        cleanup_stale_env_temps(env_dir)
        old = read_env_file(env_path)
        tx["old_exists"] = old["exists"]
        old_text = ""
        hints = set()
        if old["exists"]:
            old_text = old["bytes"].decode("utf-8", "replace")
            hints = _extract_old_rent_hints(old_text)
            if not opts["discard_old"]:
                tx["restore_bytes"] = old["bytes"]

        preserved, dropped = parse_preserved_settings(old_text, hints)
        base["preservedKeys"] = sorted(preserved.keys())
        base["droppedKeys"] = sorted(dropped)
        new_bytes = render_env(device_id, device_token, preserved)

        # Belt-and-braces: no old token may survive in the new env.
        for hint in hints:
            if hint and hint != device_token and hint.encode("utf-8") in new_bytes:
                return _fail(tx, opts, base, "old_credential_retained", "rejected")

        if _INTERRUPTED:
            return _fail(tx, opts, base, "interrupted", "interrupted")

        # Optional persistent backup, only when the env actually changes.
        if opts["backup"] and old["exists"] and old["bytes"] != new_bytes:
            try:
                tx["backup_created"] = create_backup(env_dir, old["bytes"])
                prune_backups(env_dir, opts["backup_keep"])
            except Exception:
                return _fail(tx, opts, base, "backup_failed", "write_failed")

        # Atomic replace (or just mode repair when content is already identical).
        try:
            if old["exists"] and old["bytes"] == new_bytes:
                if IS_POSIX:
                    st = os.lstat(env_path)
                    if stat.S_IMODE(st.st_mode) != 0o600:
                        os.chmod(env_path, 0o600)
            else:
                atomic_write_private(env_path, new_bytes, 0o600)
                tx["replaced"] = True
        except Exception:
            return _fail(tx, opts, base, "write_failed", "write_failed")

        if not verify_written_env(env_path, new_bytes, request):
            return _fail(tx, opts, base, "verify_failed", "write_failed")
        if _INTERRUPTED:
            return _fail(tx, opts, base, "interrupted", "interrupted")

        # Real verification: run the existing script once, exit code only.
        rep = run_report_once(
            opts["resolved_bash"],
            opts["script"],
            env_dir,
            opts["home"],
            opts["report_timeout"],
        )
        if rep["reason"] == "interrupted" or _INTERRUPTED:
            return _fail(tx, opts, base, "interrupted", "rolled_back", ran=rep["ran"])
        if rep["reason"] is not None:
            return _fail(tx, opts, base, rep["reason"], "rolled_back", ran=rep["ran"])

        code = rep["exit_code"]
        if code == 0:
            if not verify_written_env(env_path, new_bytes, request):
                return _fail(tx, opts, base, "verify_failed", "rolled_back", exit_code=0, ran=True)
        elif code == 2:
            return _fail(tx, opts, base, "token_rejected", "rolled_back",
                         token_accepted=False, exit_code=2, ran=True)
        else:
            return _fail(tx, opts, base, "report_failed", "rolled_back",
                         token_accepted=None, exit_code=code, ran=True)

        # Success: commit and post-commit backup housekeeping.
        base.update(
            ok=True,
            stage="configured",
            configured=True,
            verified=True,
            tokenAccepted=True,
            exitCode=0,
            reportRan=True,
            reason="ok",
            rollback={"performed": False, "action": "none"},
        )
        try:
            if opts["discard_old"]:
                purge_managed_backups(env_dir)
            else:
                prune_backups(env_dir, opts["backup_keep"])
            cleanup_stale_env_temps(env_dir)
        except Exception:
            base.update(ok=False, stage="cleanup_failed", reason="backup_cleanup_failed")
        return base

    except Fatal as exc:
        return _fail(tx, opts, base, exc.reason,
                     "interrupted" if exc.reason == "interrupted" else "rejected")
    except Exception:
        return _fail(tx, opts, base, "internal_error", "rejected")


# ---------------------------------------------------------------------------
# Result finalisation and operation entry points
# ---------------------------------------------------------------------------

def _finish(result, opts, allow_status):
    """Timestamp, optionally write the protected status copy, print one JSON line."""
    stamp, epoch_ms = _now_utc()
    result["timestamp"] = stamp
    result["timestampEpochMs"] = epoch_ms
    result["statusWritten"] = False
    if allow_status and opts.get("mode") == "report_check" and opts.get("status_file"):
        result["statusWritten"] = True  # written into the status copy itself
        if not _write_status(opts["status_file"], result, opts):
            result["statusWritten"] = False
            if result.get("ok"):
                result["ok"] = False
                result["stage"] = "status_failed"
                result["reason"] = "status_write_failed"
    text = _json_line(result)
    try:
        sys.stdout.write(text + "\n")
        sys.stdout.flush()
    except Exception:
        pass
    return _exit_code_for(result)


def run_validate_only(request, opts, base):
    base.update(ok=True, stage="validated", verified=False, configured=False,
                tokenAccepted=None, exitCode=None, reportRan=False, reason="ok")
    return base


def run_report_check(request, opts, base):
    global _INTERRUPTED
    _INTERRUPTED = False
    previous_handlers = _install_signal_handlers()
    try:
        try:
            validate_runtime(opts)
        except Fatal as exc:
            base.update(stage="rejected", reason=exc.reason)
            return _finish(base, opts, True)

        lock_path = _lock_path(os.path.dirname(opts["env_file"]))
        lock_fd = None
        try:
            try:
                lock_fd = acquire_lock(lock_path, opts["lock_timeout"])
            except Busy:
                base.update(stage="busy", reason="lock_timeout")
                return _finish(base, opts, False)
            except Fatal as exc:
                base.update(stage="rejected", reason=exc.reason)
                return _finish(base, opts, True)

            # Crash-safety marker: once we hold the lock and are about to touch
            # credentials, publish an in-progress record (no secrets).  If this
            # process is hard-killed (SIGKILL/power loss) before the final
            # status is written, a finalizer sees ok=false/in_progress rather
            # than a stale success.  Normal failures are overwritten below by
            # the final result.
            try:
                in_progress = dict(base)
                in_progress.update(
                    ok=False,
                    stage="in_progress",
                    configured=False,
                    verified=False,
                    tokenAccepted=None,
                    exitCode=None,
                    reportRan=False,
                    reason="in_progress",
                    rollback={"performed": False, "action": "none"},
                    statusWritten=True,
                )
                stamp, epoch_ms = _now_utc()
                in_progress["timestamp"] = stamp
                in_progress["timestampEpochMs"] = epoch_ms
                if not _write_status(opts["status_file"], in_progress, opts):
                    base.update(stage="rejected", reason="status_write_failed")
                    return _finish(base, opts, False)
            except Exception:
                base.update(stage="rejected", reason="status_write_failed")
                return _finish(base, opts, False)

            tx = {
                "env_path": opts["env_file"],
                "old_exists": False,
                "restore_bytes": None,
                "replaced": False,
                "backup_created": None,
            }
            result = _locked_attempt(request, opts, base, tx)
            # Status write happens while the lock is still held so concurrent
            # configurations cannot reorder their result/publication.
            return _finish(result, opts, True)
        finally:
            if lock_fd is not None:
                release_lock(lock_fd)
    finally:
        _restore_signal_handlers(previous_handlers)


def _emit_early_failure(base, opts, reason, allow_status):
    base.update(stage="rejected", reason=reason)
    return _finish(base, opts, allow_status)


def main(argv):
    opts, parse_error = parse_cli(argv)
    if opts.get("help"):
        sys.stdout.write(USAGE)
        sys.stdout.flush()
        return EXIT_OK
    if opts.get("version"):
        sys.stdout.write("factory-credentials.py %s\n" % HELPER_VERSION)
        sys.stdout.flush()
        return EXIT_OK

    try:
        _resolve_paths(opts)
    except Fatal as exc:
        # No paths resolved: never echo argv.  Build a minimal safe result.
        opts.setdefault("env_file", None)
        base = _build_base(opts)
        return _emit_early_failure(base, opts, exc.reason, False)

    base = _build_base(opts)
    allow_status = opts["mode"] == "report_check"

    if parse_error is not None:
        base["runId"] = opts.get("run_id")
        return _emit_early_failure(base, opts, parse_error, allow_status)

    if not opts["from_stdin"]:
        base["runId"] = opts.get("run_id")
        return _emit_early_failure(base, opts, "missing_from_stdin", allow_status)

    try:
        stdin = sys.stdin
        if stdin is None:
            raise Fatal("stdin_unavailable")
        try:
            if stdin.isatty():
                raise Fatal("stdin_is_terminal")
        except (AttributeError, ValueError, OSError):
            pass
        try:
            data = stdin.buffer.read(MAX_INPUT_BYTES + 1)
        except Exception:
            raise Fatal("stdin_read_failed")
    except Fatal as exc:
        base["runId"] = opts.get("run_id")
        return _emit_early_failure(base, opts, exc.reason, allow_status)

    try:
        request = parse_request(data, opts.get("run_id"))
    except Fatal as exc:
        # On an ambiguous run-id mismatch, attribute the failure to neither run.
        base["runId"] = None if exc.reason == "run_id_mismatch" else opts.get("run_id")
        return _emit_early_failure(base, opts, exc.reason, allow_status)

    base["deviceId"] = request["deviceId"]
    base["runId"] = request["runId"]

    if opts["mode"] == "validate_only":
        # Format-only validation: no disk writes, no status file, no runtime
        # checks, no network.  Never report this as "configured/accepted".
        result = run_validate_only(request, opts, base)
        return _finish(result, opts, False)

    return run_report_check(request, opts, base)


def _entry():
    try:
        return main(sys.argv[1:])
    except SystemExit:
        raise
    except BaseException:
        # Last-resort sanitised response; never print exception text (it could
        # contain values from the request in a bug scenario).
        fallback = {
            "schemaVersion": SCHEMA_VERSION,
            "helperVersion": HELPER_VERSION,
            "ok": False,
            "stage": "rejected",
            "configured": False,
            "verified": False,
            "deviceId": None,
            "tokenAccepted": None,
            "exitCode": None,
            "reportRan": False,
            "mode": "reconfigure",
            "verification": "report_check",
            "rollback": {"performed": False, "action": "none"},
            "reason": "internal_error",
            "runId": None,
            "envFile": None,
            "preservedKeys": [],
            "droppedKeys": [],
            "timestamp": None,
            "timestampEpochMs": None,
            "statusWritten": False,
        }
        try:
            sys.stdout.write(_json_line(fallback) + "\n")
            sys.stdout.flush()
        except Exception:
            pass
        return EXIT_FAIL


if __name__ == "__main__":
    sys.exit(_entry())
