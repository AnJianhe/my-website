#!/usr/bin/env python3
"""CATHE Rental from-zero root admin daemon (prototype).

最小认证调用层：
- 只监听 Unix domain socket；生产通过 getpeereid/SO_PEERCRED 取对端 uid，仅允许
  安装时配置的租客 uid（或 root）。不信任请求里自报的 uid。
- 只接受固定动作 ping/plan/apply/resume/finalize/status；不接受任意路径、命令、环境变量、
  token/password 字段。所有实际参数来自 root-owned config。
- planId 为一次性 nonce（由 factory-reset.py 生成），TTL 内有效、apply 一次即作废；
  apply/resume/finalize 由单实例锁串行化；超时杀整个子进程组，返回 timeout，不假成功。
- 只调用 root-owned assistant/factory-reset.py（固定 argv）；输出只转发其无秘密 JSON，并追加
  root-owned audit JSONL（不含请求中的敏感值；本层也不接收任何 token/password）。
- 生产不启用以 --test-fixture；测试可用 --stdio 单请求模式在无 AF_UNIX 的 Windows 上验证协议。

本文件不代替 factory-reset.py 的清理/安全校验：状态/策略/bundle/layout root-owned 与
其余审计 blockers 仍由 factory-reset.py 决定。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import socket
import struct
import subprocess
import sys
import threading
import time

VERSION = "factory-admind-0.1-prototype"
CONFIG_KIND = "rent-agent-factory-admin-config"
DEFAULT_SOCKET = "/var/run/com.cathe.rentagent.factory-admin.sock"
MAX_REQUEST_BYTES = 16384
PLAN_ID_RE = re.compile(r"^[0-9a-f]{64}$")
RUN_ID_RE = re.compile(r"^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$")
ACTIONS = ("ping", "plan", "apply", "resume", "finalize", "status")
MUTATING = {"apply", "resume", "finalize"}
REQUIRED_FIELDS = {
    "ping": set(),
    "plan": set(),
    "apply": {"planId", "confirmFromZero"},
    "resume": {"runId", "confirmFromZero"},
    "finalize": {"runId"},
    "status": set(),
}
OPTIONAL_FIELDS = {"status": {"runId"}}


def utc_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def die(text, code=2):
    print(json.dumps({"ok": False, "error": {"code": "daemon_start_failed", "message": text}, "exitCode": code}, ensure_ascii=False), file=sys.stderr)
    raise SystemExit(code)


def error_response(code, message, exit_code=2, blockers=None):
    items = list(blockers or [code])
    return {"ok": False, "passed": False, "exitCode": int(exit_code), "dryRun": False,
            "error": {"code": code, "message": message},
            "errorCode": code, "blockers": items, "failures": items}


def _abs_no_dotdot(value, name, allow_windows=False):
    ok_abs = isinstance(value, str) and (value.startswith("/") or (allow_windows and os.path.isabs(value)))
    if not ok_abs or "\x00" in value:
        raise ValueError(name + " must be an absolute path")
    parts = value.split("/")
    if ".." in parts or "." in parts:
        raise ValueError(name + " must be normalized")
    return value


def _lstat_trust(path, want_dir=False, allow_user_owned=False):
    try:
        st = os.lstat(str(path))
    except OSError as exc:
        return "missing:" + str(exc.errno)
    if os.path.islink(str(path)):
        return "symlink"
    import stat as _stat
    if want_dir and not _stat.S_ISDIR(st.st_mode):
        return "not-directory"
    if not want_dir and not _stat.S_ISREG(st.st_mode):
        return "not-regular-file"
    if not allow_user_owned and (st.st_uid != 0 or (st.st_mode & 0o022)):
        return "must-be-root-owned-not-writable"
    return None


def load_config(path, test_mode=False):
    path = Path(path)
    err = _lstat_trust(path, False, allow_user_owned=test_mode)
    if err:
        raise ValueError("config: " + err)
    raw = path.read_bytes()
    if len(raw) > 65536:
        raise ValueError("config too large")
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict) or data.get("schemaVersion") != 1 or data.get("kind") != CONFIG_KIND:
        raise ValueError("unsupported admin config schema")
    required = [
        "root", "account", "tenantUid", "tenantGid", "home", "python", "assistantDir", "bundle",
        "layout", "policy", "baselineStore", "stateDir", "reinstallHelper", "credentialsHelper",
        "credentialStatusFile", "socket", "planTtlSeconds",
    ]
    for key in required:
        if key not in data:
            raise ValueError("config missing " + key)
    if not isinstance(data["tenantUid"], int) or data["tenantUid"] <= 0 or not isinstance(data["tenantGid"], int):
        raise ValueError("invalid tenant uid/gid")
    if not isinstance(data["account"], str) or not re.match(r"^[A-Za-z0-9._-]{1,64}$", data["account"]):
        raise ValueError("invalid account")
    for key in ("root", "home", "python", "assistantDir", "bundle", "layout", "policy", "baselineStore",
                "stateDir", "reinstallHelper", "credentialsHelper", "credentialStatusFile", "socket"):
        _abs_no_dotdot(data[key], key, allow_windows=test_mode)
    root = Path(data["root"]).resolve()
    home = Path(data["home"]).resolve()
    if root == home or home == Path("/") or home == Path("/Users"):
        raise ValueError("unsafe root/home")
    for key in ("assistantDir", "bundle", "layout", "policy", "baselineStore", "stateDir", "reinstallHelper",
                "credentialsHelper"):
        p = Path(data[key]).resolve()
        try:
            p.relative_to(root)
        except Exception:
            raise ValueError(key + " must be under root")
    if not test_mode:
        checks = [("assistantDir", data["assistantDir"], True), ("bundle", data["bundle"], True),
                  ("layout", data["layout"], False), ("policy", data["policy"], False),
                  ("reinstallHelper", data["reinstallHelper"], False), ("credentialsHelper", data["credentialsHelper"], False),
                  ("python", data["python"], False)]
        for label, p, is_dir in checks:
            err = _lstat_trust(p, is_dir, allow_user_owned=False)
            if err:
                raise ValueError(label + ": " + err)
        for label, p in (("baselineStore", data["baselineStore"]), ("stateDir", data["stateDir"])):
            if Path(p).exists():
                err = _lstat_trust(p, True, allow_user_owned=False)
                if err:
                    raise ValueError(label + ": " + err)
        err = _lstat_trust(data["root"], True, allow_user_owned=False)
        if err:
            raise ValueError("root: " + err)
    ttl = data["planTtlSeconds"]
    if not isinstance(ttl, int) or ttl < 30 or ttl > 3600:
        raise ValueError("planTtlSeconds must be 30..3600")
    return data


def peer_uid_of_socket(conn):
    """Return authenticated peer uid or None. Never trusts request content."""
    try:
        if hasattr(conn, "getpeereid"):
            uid, _gid = conn.getpeereid()
            return int(uid)
    except Exception:
        pass
    if hasattr(socket, "SO_PEERCRED"):
        try:
            raw = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
            _pid, uid, _gid = struct.unpack("3i", raw)
            return int(uid)
        except Exception:
            return None
    return None


class AdminService:
    def __init__(self, config, test_mode=False, runner=None, now=None):
        self.config = config
        self.test_mode = bool(test_mode)
        self.runner = runner or self._subprocess_runner
        self.now = now or time.time
        self.tenant_uid = int(config["tenantUid"])
        self.allowed_uids = {self.tenant_uid, 0}
        self.issued_plans = {}
        self.used_plans = set()
        self.expired_plans = set()
        self._mutating_lock = threading.Lock()
        self.audit_path = Path(config["stateDir"]) / "audit" / "factory-admin.jsonl"
        # stdio test transport spawns one process per call; persist test-only plan table so
        # one-time/TTL semantics can be exercised without AF_UNIX. Production keeps this in memory.
        self._test_state_path = (Path(config["stateDir"]) / "test-admin-state.json") if self.test_mode else None
        if self._test_state_path and self._test_state_path.is_file():
            try:
                saved = json.loads(self._test_state_path.read_text(encoding="utf-8"))
                self.issued_plans = dict(saved.get("issued") or {})
                self.used_plans = set(saved.get("used") or [])
                self.expired_plans = set(saved.get("expired") or [])
            except Exception:
                self.issued_plans = {}; self.used_plans = set(); self.expired_plans = set()

    def _persist_test_state(self):
        if not self._test_state_path:
            return
        try:
            self._test_state_path.parent.mkdir(parents=True, exist_ok=True)
            self._test_state_path.write_text(json.dumps({"issued": self.issued_plans, "used": sorted(self.used_plans),
                                                         "expired": sorted(self.expired_plans)}), encoding="utf-8")
        except Exception:
            pass

    # ---------- fixed command construction (no client-supplied paths) ----------
    def base_args(self):
        c = self.config
        return [
            "factory-reset-daemon-call",
            "--home", c["home"], "--bundle", c["bundle"], "--layout", c["layout"],
            "--baseline-store", c["baselineStore"], "--assistant-dir", c["assistantDir"],
            "--state-dir", c["stateDir"], "--policy", c["policy"],
            "--reinstall-helper", c["reinstallHelper"], "--credentials-helper", c["credentialsHelper"],
            "--credential-status", c["credentialStatusFile"], "--account", c["account"],
        ]

    def server_args(self):
        c = self.config
        p = Path(c["assistantDir"]) / "factory-reset.py"
        args = [c["python"], str(p), *self.base_args()[1:]]
        if c.get("reinstallAdminHelper"):
            args += ["--reinstall-admin-helper", c["reinstallAdminHelper"]]
        return args

    def build_argv(self, action, request):
        if action == "plan":
            return self.server_args() + ["plan"]
        if action == "apply":
            return self.server_args() + ["apply", "--plan-id", request["planId"], "--confirm-from-zero"]
        if action == "resume":
            return self.server_args() + ["resume", "--run-id", request["runId"], "--state-dir", self.config["stateDir"], "--confirm-from-zero"]
        if action == "finalize":
            return self.server_args() + ["finalize", "--state-dir", self.config["stateDir"], "--run-id", request["runId"],
                                         "--credential-status", self.config["credentialStatusFile"]]
        if action == "status":
            args = self.server_args() + ["status", "--state-dir", self.config["stateDir"]]
            if request.get("runId"):
                args += ["--run-id", request["runId"]]
            return args
        return None

    def _timeout_for(self, action):
        defaults = {"plan": 300, "apply": 3600, "resume": 3600, "finalize": 240, "status": 60}
        return int(self.config.get("timeouts", {}).get(action, defaults.get(action, 60)))

    def _sanitized_env(self):
        return {
            "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
            "HOME": self.config["home"],
            "USER": self.config["account"],
            "LOGNAME": self.config["account"],
            "LANG": "en_US.UTF-8",
            "LC_ALL": "en_US.UTF-8",
            "PYTHONUTF8": "1",
            "PYTHONIOENCODING": "utf-8",
            "PYTHONDONTWRITEBYTECODE": "1",
            "TMPDIR": "/private/tmp",
        }

    def _subprocess_runner(self, argv, timeout):
        """Run fixed argv as root without shell; timeout kills process group."""
        cwd = self.config["home"] if os.path.isdir(self.config["home"]) else "/"
        try:
            proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    text=True, encoding="utf-8", errors="replace", cwd=cwd,
                                    env=self._sanitized_env(), start_new_session=True)
        except OSError as exc:
            return 127, "", "spawn-failed:" + type(exc).__name__
        try:
            out, err = proc.communicate(timeout=timeout)
            return int(proc.returncode), out or "", err or ""
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
            try:
                out, err = proc.communicate(timeout=10)
            except Exception:
                out, err = "", ""
            return 124, out or "", (err or "") + "\ntimeout"

    def append_audit(self, event):
        try:
            self.audit_path.parent.mkdir(parents=True, exist_ok=True)
            try:
                os.chmod(str(self.audit_path.parent), 0o700)
            except OSError:
                pass
            line = json.dumps(event, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n"
            fd = os.open(str(self.audit_path), os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0), 0o600)
            try:
                os.write(fd, line.encode("utf-8"))
                os.fsync(fd)
            finally:
                os.close(fd)
            try:
                os.chmod(str(self.audit_path), 0o600)
            except OSError:
                pass
        except Exception:
            pass

    def _audit(self, request, peer_uid, outcome, exit_code, started, plan_id=None, run_id=None, code=None):
        self.append_audit({
            "ts": utc_iso(), "daemonVersion": VERSION, "action": request.get("action") if isinstance(request, dict) else None,
            "peerUid": peer_uid, "planId": plan_id, "runId": run_id,
            "outcome": outcome, "exitCode": exit_code, "code": code,
            "durationMs": int((self.now() - started) * 1000),
        })

    def _decode_worker(self, rc, stdout, stderr):
        lines = [line for line in (stdout or "").splitlines() if line.strip()]
        payload = None
        if lines:
            try:
                payload = json.loads(lines[-1])
            except Exception:
                payload = None
        if not isinstance(payload, dict):
            code = "TIMEOUT" if rc == 124 else "WORKER_NO_JSON"
            resp = error_response(code, "factory-reset.py did not return a valid JSON result", 124 if rc == 124 else 1)
            resp["workerExitCode"] = rc
            return resp, rc
        payload = dict(payload)
        payload.setdefault("exitCode", rc)
        return payload, rc

    def handle(self, request, peer_uid):
        try:
            return self._handle_inner(request, peer_uid)
        finally:
            self._persist_test_state()

    def _handle_inner(self, request, peer_uid):
        started = self.now()
        if not isinstance(request, dict):
            return error_response("INVALID_REQUEST", "request must be a JSON object", 2)
        if peer_uid is None or int(peer_uid) not in self.allowed_uids:
            self._audit({"action": None}, peer_uid, "denied", 1, started, code="unauthorized_peer")
            return error_response("UNAUTHORIZED_PEER", "peer uid is not allowed to control from-zero", 1)
        if self.test_mode:
            request = dict(request)
            request.pop("testPeerUid", None)
        elif "testPeerUid" in request:
            return error_response("INVALID_FIELD", "unknown request field: testPeerUid", 2)
        action = request.get("action")
        if not isinstance(action, str) or action not in ACTIONS:
            self._audit({"action": action}, peer_uid, "rejected", 2, started, code="UNKNOWN_ACTION")
            return error_response("UNKNOWN_ACTION", "action is not in the fixed allowlist", 2)
        unknown = set(request) - {"action"} - REQUIRED_FIELDS[action] - OPTIONAL_FIELDS.get(action, set())
        if unknown:
            # Do not echo unknown values (may be accidentally supplied secrets).
            self._audit({"action": action}, peer_uid, "rejected", 2, started, code="INVALID_FIELD")
            return error_response("INVALID_FIELD", "request contains fields not allowed for this action: " + ",".join(sorted(unknown)), 2)
        missing = REQUIRED_FIELDS[action] - set(request)
        if missing:
            return error_response("MISSING_FIELD", "request missing fields: " + ",".join(sorted(missing)), 2)
        for key, rx in (("planId", PLAN_ID_RE), ("runId", RUN_ID_RE)):
            if key in request and (not isinstance(request[key], str) or not rx.match(request[key])):
                return error_response("INVALID_" + key.upper(), key + " format is invalid", 2)
        if action in ("apply", "resume"):
            if request.get("confirmFromZero") is not True:
                return error_response("CONFIRMATION_REQUIRED", "confirmFromZero must be true after local admin/user confirmation", 2)
        if action == "ping":
            resp = {"ok": True, "passed": False, "exitCode": 0, "action": "ping", "daemonVersion": VERSION,
                    "tenantUid": self.tenant_uid, "socket": self.config["socket"],
                    "allowedActions": list(ACTIONS)}
            self._audit(request, peer_uid, "ok", 0, started)
            return resp

        plan_id = request.get("planId")
        run_id = request.get("runId")
        if action == "plan":
            payload, rc = self._run_worker("plan", request)
            if payload.get("ok") is True and isinstance(payload.get("planId"), str) and PLAN_ID_RE.match(payload["planId"]):
                now = self.now()
                self._prune_plans(now)
                max_pending = int(self.config.get("maxPendingPlans", 8))
                if len(self.issued_plans) >= max_pending:
                    self._audit(request, peer_uid, "rejected", 1, started, code="TOO_MANY_PLANS")
                    return error_response("TOO_MANY_PLANS", "too many unapplied plans; wait for TTL or apply/re-plan", 1)
                self.issued_plans[payload["planId"]] = {"expiresAt": now + int(self.config["planTtlSeconds"]), "createdAt": now}
            self._audit(request, peer_uid, "ok" if rc == 0 else "failed", rc, started, plan_id=payload.get("planId"), code=payload.get("errorCode"))
            return payload

        if action == "apply":
            now = self.now()
            self._prune_plans(now)
            entry = self.issued_plans.get(plan_id)
            if entry is None:
                if plan_id in self.used_plans:
                    code = "PLAN_ALREADY_USED"
                elif plan_id in self.expired_plans:
                    code = "PLAN_EXPIRED"
                else:
                    code = "PLAN_UNKNOWN"
                self._audit(request, peer_uid, "rejected", 2, started, plan_id=plan_id, code=code)
                return error_response(code, "planId is unknown, expired or already used", 2)
            if entry["expiresAt"] <= now:
                self.issued_plans.pop(plan_id, None)
                self.expired_plans.add(plan_id)
                self._audit(request, peer_uid, "rejected", 2, started, plan_id=plan_id, code="PLAN_EXPIRED")
                return error_response("PLAN_EXPIRED", "planId expired; run a new plan", 2)
            if not self._mutating_lock.acquire(blocking=False):
                self._audit(request, peer_uid, "rejected", 75, started, plan_id=plan_id, code="BUSY")
                return error_response("BUSY", "another from-zero operation is running", 75)
            try:
                # 先作废再执行：即使失败/超时也不能重放同一 plan；重试只能走 resume。
                self.issued_plans.pop(plan_id, None)
                self.used_plans.add(plan_id)
                payload, rc = self._run_worker("apply", request)
                payload.setdefault("exitCode", rc)
                self._audit(request, peer_uid, "ok" if rc == 0 and payload.get("awaitingConfiguration") else ("ok" if rc == 0 else "failed"),
                            rc, started, plan_id=plan_id, run_id=payload.get("runId"), code=payload.get("errorCode"))
                return payload
            finally:
                self._mutating_lock.release()

        if not self._mutating_lock.acquire(blocking=False):
            self._audit(request, peer_uid, "rejected", 75, started, run_id=run_id, code="BUSY")
            return error_response("BUSY", "another from-zero operation is running", 75)
        try:
            if action in ("resume", "finalize"):
                run_file = Path(self.config["stateDir"]) / "runs" / run_id / "run.json"
                if not run_file.is_file():
                    self._audit(request, peer_uid, "rejected", 2, started, run_id=run_id, code="RUN_UNKNOWN")
                    return error_response("RUN_UNKNOWN", "runId does not exist in root state", 2)
            if action == "finalize":
                # root 侧读取校验：固定 tenant 路径；存在时必须是租客拥有、非 symlink 的普通 0600 文件。
                sf = Path(self.config["credentialStatusFile"])
                try:
                    st = os.lstat(str(sf))
                    if os.path.islink(str(sf)) or not __import__("stat").S_ISREG(st.st_mode):
                        bad = "credential-status-not-regular"
                    elif not self.test_mode and (st.st_uid != self.tenant_uid or (st.st_mode & 0o077)):
                        bad = "credential-status-untrusted-owner-or-mode"
                    else:
                        bad = None
                except FileNotFoundError:
                    bad = None
                except OSError:
                    bad = "credential-status-unreadable"
                if bad:
                    self._audit(request, peer_uid, "rejected", 2, started, run_id=run_id, code=bad)
                    return error_response("CREDENTIAL_STATUS_UNTRUSTED", bad, 2)
            payload, rc = self._run_worker(action, request)
            payload.setdefault("exitCode", rc)
            self._audit(request, peer_uid, "ok" if rc == 0 else "failed", rc, started, run_id=payload.get("runId"), code=payload.get("errorCode"))
            return payload
        finally:
            self._mutating_lock.release()

    def _prune_plans(self, now):
        for pid in [k for k, v in self.issued_plans.items() if v["expiresAt"] <= now]:
            self.issued_plans.pop(pid, None)
            self.expired_plans.add(pid)
        # Bound used set memory.
        if len(self.used_plans) > 4096:
            self.used_plans = set(list(self.used_plans)[-2048:])
        if len(self.expired_plans) > 4096:
            self.expired_plans = set(list(self.expired_plans)[-2048:])

    def _run_worker(self, action, request):
        argv = self.build_argv(action, request)
        if not argv:
            return error_response("UNKNOWN_ACTION", "no fixed command for action", 2), 2
        rc, out, err = self.runner(argv, self._timeout_for(action))
        payload, rc = self._decode_worker(rc, out, err)
        return payload, rc


def read_limited_line(conn):
    chunks = []
    total = 0
    while True:
        chunk = conn.recv(4096)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_REQUEST_BYTES:
            raise ValueError("request too large")
        chunks.append(chunk)
        if b"\n" in chunk:
            break
    data = b"".join(chunks)
    first = data.split(b"\n", 1)[0]
    return first.decode("utf-8", errors="strict")


def serve(config_path):
    config = load_config(config_path, test_mode=False)
    service = AdminService(config, test_mode=False)
    sock_path = Path(config["socket"])
    parent = sock_path.parent
    parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(str(parent), 0o755)
    except OSError:
        pass
    if os.path.lexists(str(sock_path)):
        st = os.lstat(str(sock_path))
        import stat as _stat
        if _stat.S_ISDIR(st.st_mode) or not _stat.S_ISSOCK(st.st_mode):
            die("socket path exists and is not a socket")
        os.unlink(str(sock_path))
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(str(sock_path))
    os.chmod(str(sock_path), 0o666)  # any local uid may connect, but peer uid must equal tenant/root
    srv.listen(16)

    def cleanup(*_args):
        try:
            srv.close()
        except Exception:
            pass
        try:
            if os.path.lexists(str(sock_path)):
                os.unlink(str(sock_path))
        except OSError:
            pass
        os._exit(0)

    signal.signal(signal.SIGTERM, cleanup)
    signal.signal(signal.SIGINT, cleanup)

    def handle_conn(conn):
        try:
            conn.settimeout(10)
            uid = peer_uid_of_socket(conn)
            try:
                text = read_limited_line(conn)
                request = json.loads(text)
            except Exception:
                request = None
                resp = error_response("INVALID_REQUEST", "request must be one JSON object line <= 16KiB", 2)
            else:
                resp = service.handle(request, uid)
            data = (json.dumps(resp, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
            try:
                conn.sendall(data)
            except OSError:
                pass
        finally:
            try:
                conn.close()
            except OSError:
                pass

    while True:
        try:
            conn, _ = srv.accept()
        except InterruptedError:
            continue
        except OSError:
            break
        threading.Thread(target=handle_conn, args=(conn,), daemon=True).start()


def main():
    parser = argparse.ArgumentParser(description="CATHE from-zero root admin daemon (fixed actions only)")
    parser.add_argument("--config", required=True)
    parser.add_argument("--test-fixture", action="store_true")
    parser.add_argument("--stdio", action="store_true", help="test-only: one request from stdin, one JSON response")
    parser.add_argument("--test-peer-uid", type=int, default=None)
    parser.add_argument("--runner-sleep", type=float, default=0.0, help="test-only artificial delay")
    args = parser.parse_args()
    if args.stdio:
        if not args.test_fixture or args.test_peer_uid is None:
            die("--stdio requires --test-fixture and --test-peer-uid")
        config = load_config(args.config, test_mode=True)
        service = AdminService(config, test_mode=True)
        raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        if len(raw) > MAX_REQUEST_BYTES:
            resp = error_response("INVALID_REQUEST", "request too large", 2)
        else:
            try:
                req = json.loads(raw.decode("utf-8", errors="strict"))
            except Exception:
                req = None
                resp = error_response("INVALID_REQUEST", "request must be a JSON object", 2)
            if req is not None:
                resp = service.handle(req, args.test_peer_uid)
        print(json.dumps(resp, ensure_ascii=False, separators=(",", ":")))
        return 0
    if args.test_fixture:
        die("--test-fixture is only allowed with --stdio")
    try:
        serve(args.config)
    except ValueError as exc:
        die(str(exc))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
