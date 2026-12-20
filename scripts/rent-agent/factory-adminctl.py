#!/usr/bin/env python3
"""Tenant-callable client for the fixed-action from-zero admin daemon.

The GUI only needs to run this root-owned executable/script with one of the fixed
actions. It never accepts paths, shell commands, tokens or passwords. The daemon
authenticates the local peer uid, applies the allowlist and nonce/TTL rules, then
calls the root-owned factory-reset.py with a fixed argv.

Output: the daemon's last JSON line on stdout (same contract as factory-reset.py);
process exit code = payload.exitCode (or 1 on failure). No secrets are accepted or
printed. A tenant-callable client is only a transport convenience; authorization
is enforced in the root daemon (peer uid + one-time planId + fixed config).
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys

VERSION = "factory-adminctl-0.1-prototype"
DEFAULT_SOCKET = "/var/run/com.cathe.rentagent.factory-admin.sock"
ACTIONS = ("ping", "plan", "apply", "resume", "finalize", "status")
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
PLAN_ID_RE = re.compile(r"^[0-9a-f]{64}$")
RUN_ID_RE = re.compile(r"^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$")
TIMEOUTS = {"ping": 10, "plan": 340, "apply": 3700, "resume": 3700, "finalize": 280, "status": 90}


def build_request(args):
    action = args.action
    req = {"action": action}
    if action == "apply":
        if not args.plan_id:
            raise SystemExit(_usage("apply requires --plan-id"))
        req["planId"] = args.plan_id
        req["confirmFromZero"] = bool(args.confirm_from_zero)
    elif action == "resume":
        if not args.run_id:
            raise SystemExit(_usage("resume requires --run-id"))
        req["runId"] = args.run_id
        req["confirmFromZero"] = bool(args.confirm_from_zero)
    elif action == "finalize":
        if not args.run_id:
            raise SystemExit(_usage("finalize requires --run-id"))
        req["runId"] = args.run_id
    elif action == "status":
        if args.run_id:
            req["runId"] = args.run_id
    else:
        if args.plan_id or args.run_id or args.confirm_from_zero:
            raise SystemExit(_usage(action + " does not accept plan/run/confirm arguments"))
    if args.plan_id is not None and not PLAN_ID_RE.match(args.plan_id):
        raise SystemExit(_usage("invalid --plan-id"))
    if args.run_id is not None and not RUN_ID_RE.match(args.run_id):
        raise SystemExit(_usage("invalid --run-id"))
    return req


def _usage(message):
    payload = {"ok": False, "passed": False, "exitCode": 2, "error": {"code": "USAGE", "message": message},
               "errorCode": "USAGE", "blockers": ["USAGE"], "failures": ["USAGE"]}
    print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
    return 2


def _last_json(text):
    lines = [line for line in (text or "").splitlines() if line.strip()]
    if not lines:
        return None
    try:
        obj = json.loads(lines[-1])
    except Exception:
        return None
    return obj if isinstance(obj, dict) else None


def _print_and_exit(payload, fallback=1):
    if not isinstance(payload, dict):
        payload = {"ok": False, "passed": False, "exitCode": fallback,
                   "error": {"code": "CLIENT_NO_JSON", "message": "daemon returned no JSON"},
                   "errorCode": "CLIENT_NO_JSON", "blockers": ["CLIENT_NO_JSON"], "failures": ["CLIENT_NO_JSON"]}
    print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
    code = payload.get("exitCode")
    return int(code) if isinstance(code, int) else fallback


def send_unix(sock_path, request, timeout):
    req = (json.dumps(request, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect(sock_path)
        s.sendall(req)
        try:
            s.shutdown(socket.SHUT_WR)
        except OSError:
            pass
        chunks = []
        total = 0
        while True:
            chunk = s.recv(65536)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_RESPONSE_BYTES:
                raise ValueError("response too large")
            chunks.append(chunk)
        return b"".join(chunks).decode("utf-8", errors="replace")
    finally:
        try:
            s.close()
        except OSError:
            pass


def send_stdio(daemon_script, daemon_config, peer_uid, request):
    argv = [sys.executable, "-B", str(daemon_script), "--test-fixture", "--stdio",
            "--test-peer-uid", str(peer_uid), "--config", str(daemon_config)]
    proc = subprocess.run(argv, input=json.dumps(request, ensure_ascii=False), text=True, capture_output=True,
                          encoding="utf-8", errors="replace", timeout=120)
    text = proc.stdout.strip()
    payload = _last_json(text)
    if payload is None:
        payload = _last_json(proc.stderr.strip())
    return payload


def main():
    parser = argparse.ArgumentParser(description="CATHE from-zero fixed-action admin client")
    parser.add_argument("action", choices=ACTIONS)
    parser.add_argument("--plan-id", default=None)
    parser.add_argument("--run-id", default=None)
    parser.add_argument("--confirm-from-zero", action="store_true")
    parser.add_argument("--version", action="version", version=VERSION)
    # Test-only transport: no AF_UNIX on some CI systems (e.g. Windows); production never uses these.
    parser.add_argument("--test-fixture", action="store_true")
    parser.add_argument("--daemon-script", default=None)
    parser.add_argument("--daemon-config", default=None)
    parser.add_argument("--peer-uid", type=int, default=None)
    parser.add_argument("--socket", default=None)
    args = parser.parse_args()

    if args.test_fixture:
        if not args.daemon_script or not args.daemon_config or args.peer_uid is None:
            return _usage("--test-fixture requires --daemon-script, --daemon-config and --peer-uid")
    else:
        if args.daemon_script or args.daemon_config or args.peer_uid is not None or args.socket:
            return _usage("test transport arguments require --test-fixture")

    try:
        request = build_request(args)
    except SystemExit as exc:
        return int(exc.code or 0)

    if args.test_fixture:
        try:
            payload = send_stdio(args.daemon_script, args.daemon_config, args.peer_uid, request)
        except Exception as exc:
            payload = {"ok": False, "passed": False, "exitCode": 1,
                       "error": {"code": "CLIENT_TEST_TRANSPORT_FAILED", "message": type(exc).__name__},
                       "errorCode": "CLIENT_TEST_TRANSPORT_FAILED", "blockers": ["CLIENT_TEST_TRANSPORT_FAILED"],
                       "failures": ["CLIENT_TEST_TRANSPORT_FAILED"]}
        return _print_and_exit(payload)

    sock_path = DEFAULT_SOCKET
    try:
        text = send_unix(sock_path, request, TIMEOUTS.get(args.action, 60))
    except Exception as exc:
        payload = {"ok": False, "passed": False, "exitCode": 1,
                   "error": {"code": "DAEMON_UNAVAILABLE",
                             "message": "from-zero root daemon is not installed/running (" + type(exc).__name__ + ")"},
                   "errorCode": "DAEMON_UNAVAILABLE", "blockers": ["DAEMON_UNAVAILABLE"], "failures": ["DAEMON_UNAVAILABLE"]}
        return _print_and_exit(payload)
    payload = _last_json(text)
    return _print_and_exit(payload)


if __name__ == "__main__":
    raise SystemExit(main())
