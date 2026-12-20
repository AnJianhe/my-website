#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Isolated tests for factory-credentials.py.

Everything runs under a fresh temporary HOME; the real ~/.rent-agent is never
read or written.  All tokens in this file are fake hex fixtures.

Run:
  python3 factory-credentials-test.py -v
  # optional, POSIX/macOS only: FACTORY_CREDENTIALS_TEST_SH=1 python3 factory-credentials-test.py -v

The fake rent-agent.sh is a local bash script run through git-bash on Windows
(tests are skipped if no usable bash is found).  It never touches the network.
POSIX permission/ownership and real SIGTERM assertions run only on POSIX.
"""

import importlib.util
import io
import json
import os
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
HELPER = os.path.join(HERE, "factory-credentials.py")
IS_POSIX = os.name == "posix"

# Fake fixture tokens (hex only; 64 chars each).
TOKEN_OLD = "deadbeef" * 8
TOKEN_A = "a1b2c3d4" * 8
TOKEN_B = "0123456789abcdef" * 4
TOKEN_C = "f0e1d2c3" * 8
TOKEN_BAD = "bad0bad0" * 8
PASSWORD_SENTINEL = "GUI-PASSWORD-SENTINEL-9f3a"
PARENT_TOKEN_SENTINEL = "cafebabe" * 8

FAKE_RUNNER_TEMPLATE = r"""#!/bin/bash
set -uo pipefail
D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CTRL='__CTRL__'
[[ -f "$D/rent-agent.env" ]] || { printf 'no-env\n' >> "$CTRL/runner.log"; exit 1; }
# shellcheck disable=SC1090
source "$D/rent-agent.env" || exit 1
tokmatch=0; idmatch=0
[[ -f "$CTRL/expected_token" && "$RENT_DEVICE_TOKEN" == "$(cat "$CTRL/expected_token")" ]] && tokmatch=1
[[ -f "$CTRL/expected_id" && "$RENT_DEVICE_ID" == "$(cat "$CTRL/expected_id")" ]] && idmatch=1
printf 'run id=%s toklen=%s api=%s tokmatch=%s idmatch=%s\n' \
  "$RENT_DEVICE_ID" "${#RENT_DEVICE_TOKEN}" "$RENT_API_BASE" "$tokmatch" "$idmatch" >> "$CTRL/runner.log"
printf 'FAKE-STDOUT-LEAK:%s\n' "$RENT_DEVICE_TOKEN"
printf 'FAKE-STDERR-LEAK:%s\n' "$RENT_DEVICE_TOKEN" >&2
printf 'started\n' >> "$CTRL/runner.started"
if [[ -f "$CTRL/runner.sleep" ]]; then sleep "$(cat "$CTRL/runner.sleep")"; fi
printf 'completed\n' >> "$CTRL/runner.completed"
code="$(cat "$CTRL/runner.exit" 2>/dev/null || echo 0)"
exit "$code"
"""


def _bash_for_tests():
    """Return a usable bash path for the fake runner, or None."""
    if not IS_POSIX:
        candidates = []
        for env_key in ("ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"):
            root = os.environ.get(env_key)
            if root:
                candidates.append(os.path.join(root, "Git", "bin", "bash.exe"))
                candidates.append(os.path.join(root, "Git", "usr", "bin", "bash.exe"))
        candidates += [
            r"C:\Program Files\Git\bin\bash.exe",
            r"C:\Program Files\Git\usr\bin\bash.exe",
        ]
        for candidate in candidates:
            if os.path.isfile(candidate):
                return candidate
        return None
    if os.path.isfile("/bin/bash") and os.access("/bin/bash", os.X_OK):
        return None  # helper's default is /bin/bash
    found = shutil.which("bash")
    return found


BASH_OVERRIDE = _bash_for_tests()
HAS_BASH = IS_POSIX or bool(BASH_OVERRIDE)


def _chmod_private_dir(path, mode=0o700):
    os.makedirs(path, exist_ok=True)
    if IS_POSIX:
        os.chmod(path, mode)


def _mode_is_private_file(path):
    return (not IS_POSIX) or (stat.S_IMODE(os.stat(path).st_mode) == 0o600)


def _mode_is_private_dir(path):
    return (not IS_POSIX) or (stat.S_IMODE(os.stat(path).st_mode) == 0o700)


def _read_text(path):
    with open(path, "r", encoding="utf-8", newline="") as handle:
        return handle.read()


def _write_text(path, text):
    with open(path, "w", encoding="utf-8", newline="") as handle:
        handle.write(text)


def _env_values(text):
    """Parse KEY=VALUE lines from the generated env (literal values via shlex)."""
    values = {}
    for line in text.split("\n"):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        match = re.match(r"^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$", line.strip())
        if not match:
            continue
        key, rhs = match.group(1), match.group(2)
        parsed = shlex.split(rhs, comments=False, posix=True)
        values[key] = parsed[0] if parsed else ""
    return values


class HelperTestBase(unittest.TestCase):
    maxDiff = None

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="fcw-test-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.home = os.path.join(self.tmp, "home")
        _chmod_private_dir(self.home)
        self.runtime = os.path.join(self.home, ".rent-agent")
        _chmod_private_dir(self.runtime)
        self.state = os.path.join(self.tmp, "state")
        _chmod_private_dir(self.state)
        self.ctl = os.path.join(self.tmp, "ctl")
        _chmod_private_dir(self.ctl)
        self.env_file = os.path.join(self.runtime, "rent-agent.env")
        self.script = os.path.join(self.runtime, "rent-agent.sh")
        self.status_file = os.path.join(self.state, "credentials-status.json")
        self.marker = os.path.join(self.tmp, "pwned-marker")
        self._make_runner()

    # -- fixture helpers -------------------------------------------------
    def _make_runner(self):
        text = FAKE_RUNNER_TEMPLATE.replace("__CTRL__", self.ctl.replace("\\", "/").replace("'", "'\\''"))
        _write_text(self.script, text)
        if IS_POSIX:
            os.chmod(self.script, 0o700)
        self.set_runner(0)

    def set_runner(self, exit_code=0, sleep_s=None, expected_token=None, expected_id=None):
        _write_text(os.path.join(self.ctl, "runner.exit"), str(exit_code))
        sleep_path = os.path.join(self.ctl, "runner.sleep")
        if sleep_s is None:
            if os.path.exists(sleep_path):
                os.unlink(sleep_path)
        else:
            _write_text(sleep_path, str(sleep_s))
        for name, value in (("expected_token", expected_token), ("expected_id", expected_id)):
            path = os.path.join(self.ctl, name)
            if value is None:
                if os.path.exists(path):
                    os.unlink(path)
            else:
                _write_text(path, value)

    def runner_log_lines(self):
        path = os.path.join(self.ctl, "runner.log")
        if not os.path.exists(path):
            return []
        return [line for line in _read_text(path).splitlines() if line.strip()]

    def reset_runner_log(self):
        for name in ("runner.log", "runner.started", "runner.completed"):
            path = os.path.join(self.ctl, name)
            if os.path.exists(path):
                os.unlink(path)

    def seed_old_env(self, token=TOKEN_OLD, device_id="mini-old-01", extra=None, mode=0o644):
        lines = [
            "# old installer comment; old token " + token + " must never be copied",
            "RENT_DEVICE_ID=" + device_id,
            "RENT_DEVICE_TOKEN=" + token,
            "RENT_API_BASE=https://mycathe.com",
            "RESET_WIPE_USER_DATA=0",
            "RESET_HANDOVER=dry-run",
            "RESET_HANDOVER_NO_REBOOT=1",
            "RESET_TARGET_USER=rent",
            "export RESET_ALLOW_BLOCKED=1",
            "UUYC_CLI=/opt/homebrew/bin/uuyc-cli",
            'RESET_SCRIPT="/Applications/My Tools/reset-macos.sh"',
            "CUSTOM_SETTING=keep-me",
            'CUSTOM_QUOTED="hello world"',
            "CUSTOM_DUP=first",
            "CUSTOM_DUP=second",
            "RESET_TARGET_PASSWORD=" + PASSWORD_SENTINEL,
            "export RESET_TARGET_PASSWORD=" + PASSWORD_SENTINEL,
            "RESET_TARGET_TOKEN=" + token,
            "RENT_LEGACY_EXTRA=stale-rent-setting",
            "SAFE_CONTAINS_OLD=prefix-" + token + "-suffix",
            'EVIL="$(touch ' + self.marker + ')"',
            "BROKEN LINE WITHOUT EQUALS",
        ]
        if extra:
            lines.extend(extra)
        data = "\n".join(lines) + "\n"
        _write_text(self.env_file, data)
        if IS_POSIX:
            os.chmod(self.env_file, mode)
        return data

    def helper_args(self, extra=None, use_paths=True):
        args = [sys.executable, HELPER, "--from-stdin"]
        if use_paths:
            args += ["--env-file", self.env_file, "--script", self.script]
            args += ["--status-file", self.status_file]
        if BASH_OVERRIDE:
            args += ["--bash", BASH_OVERRIDE]
        if extra:
            args += list(extra)
        return args

    def helper_env(self, overrides=None):
        env = dict(os.environ)
        env["HOME"] = self.home
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        env.pop("RENT_DEVICE_ID", None)
        env.pop("RENT_DEVICE_TOKEN", None)
        env.pop("RENT_API_BASE", None)
        if overrides:
            env.update(overrides)
        return env

    def run_helper(self, payload=None, extra=None, use_paths=True, env_overrides=None,
                   raw_input=None, timeout=40):
        args = self.helper_args(extra=extra, use_paths=use_paths)
        if raw_input is not None:
            data = raw_input if isinstance(raw_input, bytes) else raw_input.encode("utf-8")
        elif payload is None:
            data = b""
        elif isinstance(payload, (bytes, str)):
            data = payload if isinstance(payload, bytes) else payload.encode("utf-8")
        else:
            data = json.dumps(payload).encode("utf-8")
        return subprocess.run(
            args,
            input=data,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=self.tmp,
            env=self.helper_env(env_overrides),
            timeout=timeout,
        )

    def parse_out(self, proc):
        stdout = proc.stdout.decode("utf-8", "replace")
        stderr = proc.stderr.decode("utf-8", "replace")
        lines = [line for line in stdout.splitlines() if line.strip()]
        self.assertEqual(stderr, "", "helper wrote to stderr: %r" % stderr[:500])
        self.assertEqual(len(lines), 1, "expected exactly one JSON line, got: %r" % stdout[:1000])
        try:
            result = json.loads(lines[0])
        except Exception as exc:  # pragma: no cover - diagnostic
            self.fail("stdout was not JSON (%s): %r" % (exc, lines[0][:1000]))
        self.assertIsInstance(result, dict)
        return result

    def read_status(self):
        with open(self.status_file, "r", encoding="utf-8") as handle:
            return json.load(handle)

    def assert_no_bytes_contain(self, data, secrets, where="artifact"):
        if isinstance(data, str):
            data = data.encode("utf-8")
        for secret in secrets:
            self.assertNotIn(secret.encode("utf-8"), data,
                             "secret leaked into %s" % where)

    def assert_ok_shape(self, result):
        required = (
            "schemaVersion", "helperVersion", "ok", "stage", "configured", "verified",
            "deviceId", "tokenAccepted", "exitCode", "reportRan", "mode", "verification",
            "rollback", "reason", "runId", "envFile", "preservedKeys", "droppedKeys",
            "timestamp", "timestampEpochMs", "statusWritten",
        )
        for key in required:
            self.assertIn(key, result)
        self.assertIsInstance(result["rollback"], dict)
        self.assertIn("performed", result["rollback"])
        self.assertIn("action", result["rollback"])

    def assert_private_status(self):
        self.assertTrue(os.path.isfile(self.status_file))
        self.assertTrue(_mode_is_private_file(self.status_file))

    def path_contains_secret(self, root, secret, skip=()):
        needle = secret.encode("utf-8")
        hits = []
        for base, dirs, files in os.walk(root):
            for name in files:
                path = os.path.join(base, name)
                if path in skip:
                    continue
                try:
                    with open(path, "rb") as handle:
                        if needle in handle.read():
                            hits.append(path)
                except OSError:
                    pass
        return hits


class TestValidateOnly(HelperTestBase):
    def test_valid_request_is_format_only_no_disk_effects(self):
        # No runtime is needed at all for --validate-only.
        os.unlink(self.script)
        payload = {"schemaVersion": 1, "deviceId": "mini-valid-01",
                   "deviceToken": TOKEN_A, "runId": "run-format-1"}
        proc = self.run_helper(payload, extra=["--validate-only"])
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 0)
        self.assert_ok_shape(result)
        self.assertIs(result["ok"], True)
        self.assertEqual(result["stage"], "validated")
        self.assertIs(result["configured"], False)
        self.assertIs(result["verified"], False)
        self.assertIsNone(result["tokenAccepted"])
        self.assertIsNone(result["exitCode"])
        self.assertIs(result["reportRan"], False)
        self.assertEqual(result["verification"], "format_only")
        self.assertIs(result["statusWritten"], False)
        self.assertEqual(result["deviceId"], "mini-valid-01")
        self.assertEqual(result["runId"], "run-format-1")
        self.assertFalse(os.path.exists(self.status_file))
        self.assertFalse(os.path.exists(self.env_file))
        self.assertEqual(self.runner_log_lines(), [])
        self.assert_no_bytes_contain(proc.stdout, [TOKEN_A])
        self.assert_no_bytes_contain(proc.stderr, [TOKEN_A])

    def test_uppercase_hex_token_is_accepted_and_normalized_nowhere(self):
        token = "ABCDEF0123456789" * 4
        proc = self.run_helper({"deviceId": "mini-valid-02", "deviceToken": token,
                                "runId": "run-format-2"}, extra=["--validate-only"])
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 0)
        self.assertTrue(result["ok"])
        self.assertEqual(result["stage"], "validated")

    def test_bad_requests_rejected_without_secret_echo_or_disk_writes(self):
        cases = []
        # device id constraints: ^[A-Za-z0-9_-]{6,64}$
        for bad_id in ["short", "x" * 65, "bad id", "bad/id", "bad.id", "abc$def",
                       "设备编号abc", "mini-01\nRENT_API_BASE=https://evil.example",
                       "mini-01\r\nX=1"]:
            cases.append(({"deviceId": bad_id, "deviceToken": TOKEN_A}, "invalid_device_id"))
        # token constraints: ^[A-Fa-f0-9]{64}$
        for bad_token in ["a" * 63, "a" * 65, "g" * 64, TOKEN_A + "\n", " " + TOKEN_A,
                          TOKEN_A[:-1] + " ", "a" * 32 + " " + "b" * 31,
                          "$(touch /tmp/x)" + "a" * 48, "deadbeef" * 7 + "zz"]:
            cases.append(({"deviceId": "mini-valid-03", "deviceToken": bad_token},
                          "invalid_device_token"))
        cases += [
            ({}, "missing_device_id"),
            ({"deviceId": "mini-valid-03"}, "missing_device_token"),
            ({"deviceId": 1234567, "deviceToken": TOKEN_A}, "invalid_device_id"),
            ({"deviceId": "mini-valid-03", "deviceToken": ["x"]}, "invalid_device_token"),
            ({"deviceId": "mini-valid-03", "deviceToken": TOKEN_A, "schemaVersion": 2},
             "invalid_schema_version"),
            ({"deviceId": "mini-valid-03", "deviceToken": TOKEN_A, "schemaVersion": True},
             "invalid_schema_version"),
            ({"deviceId": "mini-valid-03", "deviceToken": TOKEN_A,
              "password": PASSWORD_SENTINEL}, "unexpected_field"),
            ({"deviceId": "mini-valid-03", "deviceToken": TOKEN_A,
              "configPassword": PASSWORD_SENTINEL}, "unexpected_field"),
            ({"deviceId": "mini-valid-03", "deviceToken": TOKEN_A,
              "apiBase": "https://evil.example"}, "unexpected_field"),
            ({"deviceId": "mini-valid-03", "deviceToken": TOKEN_A, "runId": "bad run id"},
             "invalid_run_id"),
            ({"deviceId": "mini-valid-03", "deviceToken": TOKEN_A, "runId": "x/y"},
             "invalid_run_id"),
            ({"deviceId": "mini-valid-03", "deviceToken": TOKEN_A, "runId": "x" * 129},
             "invalid_run_id"),
        ]
        for payload, expected_reason in cases:
            with self.subTest(reason=expected_reason, payload=str(payload)[:90]):
                proc = self.run_helper(payload, extra=["--validate-only"])
                result = self.parse_out(proc)
                self.assertEqual(proc.returncode, 1)
                self.assert_ok_shape(result)
                self.assertIs(result["ok"], False)
                self.assertEqual(result["stage"], "rejected")
                self.assertEqual(result["reason"], expected_reason)
                self.assertIs(result["configured"], False)
                self.assertIs(result["verified"], False)
                self.assertIsNone(result["tokenAccepted"])
                self.assertIsNone(result["deviceId"])
                self.assert_no_bytes_contain(proc.stdout, [TOKEN_A, PASSWORD_SENTINEL, TOKEN_OLD])
                self.assert_no_bytes_contain(proc.stderr, [TOKEN_A, PASSWORD_SENTINEL])
                self.assertFalse(os.path.exists(self.status_file))
                self.assertFalse(os.path.exists(self.env_file))
        self.assertEqual(self.runner_log_lines(), [])

    def test_malformed_json_and_duplicate_keys(self):
        raw_cases = [
            (b"", "invalid_json"),
            (b"not json", "invalid_json"),
            (b"[]", "invalid_request"),
            (b'"string"', "invalid_request"),
            (b"null", "invalid_request"),
            (b'{"deviceId":"mini-valid-03","deviceToken":"' + TOKEN_A.encode() +
             b'","deviceToken":"' + TOKEN_B.encode() + b'"}', "invalid_json"),
            (b'{"deviceId":"mini-valid-03","deviceToken":"' + TOKEN_A.encode() +
             b'","x":NaN}', "invalid_json"),
            (b'{"deviceId":"mini-valid-03", "deviceToken":"' + TOKEN_A.encode() +
             b'"} trailing', "invalid_json"),
        ]
        for raw, expected in raw_cases:
            with self.subTest(raw=raw[:60]):
                proc = self.run_helper(raw_input=raw, extra=["--validate-only"])
                result = self.parse_out(proc)
                self.assertEqual(proc.returncode, 1)
                self.assertEqual(result["reason"], expected)
                self.assertIs(result["ok"], False)

        big = ('{"deviceId":"mini-valid-03","deviceToken":"' + TOKEN_A + '","pad":"' +
               "x" * (17 * 1024) + '"}').encode("utf-8")
        proc = self.run_helper(raw_input=big, extra=["--validate-only"])
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(result["reason"], "request_too_large")
        self.assert_no_bytes_contain(proc.stdout, [TOKEN_A])

    def test_validate_only_never_overwrites_existing_status_or_env(self):
        # Seed a prior successful status and a valid env, then call a failing
        # --validate-only with the same --status-file.  Nothing may change.
        self.assertTrue(HAS_BASH, "no usable bash for fake runner")
        old = self.seed_old_env()
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        proc = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_A,
                                "runId": "run-first"}, extra=["--run-id", "run-first"])
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 0, result)
        status_before = open(self.status_file, "rb").read()
        env_before = open(self.env_file, "rb").read()
        proc2 = self.run_helper({"deviceId": "short", "deviceToken": "bad"},
                                extra=["--validate-only", "--run-id", "run-first"])
        result2 = self.parse_out(proc2)
        self.assertEqual(proc2.returncode, 1)
        self.assertEqual(result2["reason"], "invalid_device_id")
        self.assertEqual(open(self.status_file, "rb").read(), status_before)
        self.assertEqual(open(self.env_file, "rb").read(), env_before)

    def test_unknown_cli_option_is_not_echoed(self):
        args = [sys.executable, HELPER, "--from-stdin", "--status-file", self.status_file,
                "--env-file", self.env_file, "--script", self.script,
                "--device-token=" + TOKEN_A]
        proc = subprocess.run(args, input=b"", stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              cwd=self.tmp, env=self.helper_env(), timeout=20)
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(result["reason"], "unknown_option")
        self.assert_no_bytes_contain(proc.stdout, [TOKEN_A])
        self.assert_no_bytes_contain(proc.stderr, [TOKEN_A])
        if os.path.exists(self.status_file):
            self.assert_no_bytes_contain(open(self.status_file, "rb").read(), [TOKEN_A])
        self.assertFalse(os.path.exists(self.env_file))

    def test_missing_from_stdin_and_conflicting_options(self):
        proc = subprocess.run([sys.executable, HELPER, "--status-file", self.status_file,
                               "--env-file", self.env_file, "--script", self.script],
                              input=b"", stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              cwd=self.tmp, env=self.helper_env(), timeout=20)
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(result["reason"], "missing_from_stdin")
        self.assertEqual(result["stage"], "rejected")

        for extra, expected in [
            (["--validate-only", "--discard-old"], "conflicting_options"),
            (["--validate-only", "--backup"], "conflicting_options"),
            (["--discard-old", "--backup"], "conflicting_options"),
            (["--validate-only", "--report-check"], "conflicting_options"),
            (["--report-timeout", "0"], "invalid_option_value"),
            (["--report-timeout", "3601"], "invalid_option_value"),
            (["--lock-timeout", "121"], "invalid_option_value"),
            (["--backup", "--backup-keep", "0"], "invalid_option_value"),
            (["--backup-keep", "11"], "invalid_option_value"),
            (["--run-id", "bad run"], "invalid_run_id"),
        ]:
            with self.subTest(extra=extra):
                proc = self.run_helper({"deviceId": "mini-valid-03", "deviceToken": TOKEN_A},
                                       extra=extra)
                result = self.parse_out(proc)
                self.assertEqual(proc.returncode, 1)
                self.assertEqual(result["reason"], expected)
                self.assertFalse(os.path.exists(self.env_file))

    def test_run_id_must_match_and_is_echoed(self):
        payload = {"deviceId": "mini-valid-03", "deviceToken": TOKEN_A, "runId": "run-aaa"}
        proc = self.run_helper(payload, extra=["--validate-only", "--run-id", "run-bbb"])
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(result["reason"], "run_id_mismatch")
        self.assertIsNone(result["runId"])
        self.assertFalse(os.path.exists(self.status_file))
        proc = self.run_helper(payload, extra=["--validate-only", "--run-id", "run-aaa"])
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(result["runId"], "run-aaa")


class TestReportCheckSuccess(HelperTestBase):
    def setUp(self):
        super().setUp()
        if not HAS_BASH:
            self.skipTest("no usable bash for fake runner")

    def test_reconfigure_success_preserves_safe_settings_and_verifies(self):
        old = self.seed_old_env()
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        payload = {"schemaVersion": 1, "deviceId": "mini-new-02",
                   "deviceToken": TOKEN_A, "runId": "run-success-1"}
        proc = self.run_helper(payload, extra=["--run-id", "run-success-1"],
                               env_overrides={"RENT_DEVICE_ID": "parent-evil",
                                              "RENT_DEVICE_TOKEN": PARENT_TOKEN_SENTINEL,
                                              "RENT_API_BASE": "https://evil.example"})
        result = self.parse_out(proc)
        self.assert_ok_shape(result)
        self.assertEqual(proc.returncode, 0, result)
        self.assertIs(result["ok"], True)
        self.assertEqual(result["stage"], "configured")
        self.assertIs(result["configured"], True)
        self.assertIs(result["verified"], True)
        self.assertIs(result["tokenAccepted"], True)
        self.assertEqual(result["exitCode"], 0)
        self.assertIs(result["reportRan"], True)
        self.assertEqual(result["mode"], "reconfigure")
        self.assertEqual(result["verification"], "report_check")
        self.assertEqual(result["reason"], "ok")
        self.assertEqual(result["rollback"], {"performed": False, "action": "none"})
        self.assertEqual(result["deviceId"], "mini-new-02")
        self.assertEqual(result["runId"], "run-success-1")
        self.assertEqual(result["envFile"], os.path.abspath(self.env_file))
        self.assertIs(result["statusWritten"], True)
        self.assertTrue(result["timestamp"].endswith("Z"))
        self.assertIsInstance(result["timestampEpochMs"], int)
        self.assertEqual(
            result["preservedKeys"],
            ["CUSTOM_DUP", "CUSTOM_QUOTED", "CUSTOM_SETTING", "RESET_ALLOW_BLOCKED",
             "RESET_HANDOVER", "RESET_HANDOVER_NO_REBOOT", "RESET_SCRIPT",
             "RESET_TARGET_USER", "RESET_WIPE_USER_DATA", "UUYC_CLI"],
        )
        for dropped in ("RESET_TARGET_PASSWORD", "RESET_TARGET_TOKEN", "RENT_LEGACY_EXTRA",
                        "SAFE_CONTAINS_OLD", "EVIL"):
            self.assertIn(dropped, result["droppedKeys"])

        text = _read_text(self.env_file)
        self.assertIn("RENT_DEVICE_ID=mini-new-02\n", text)
        self.assertIn("RENT_DEVICE_TOKEN=" + TOKEN_A + "\n", text)
        self.assertIn("RENT_API_BASE=https://mycathe.cn\n", text)
        self.assertNotIn("mycathe.com", text)
        self.assertNotIn("RENT_LEGACY_EXTRA", text)
        self.assertNotIn("RESET_TARGET_PASSWORD", text)
        self.assertNotIn("RESET_TARGET_TOKEN", text)
        self.assertNotIn("SAFE_CONTAINS_OLD", text)
        self.assertNotIn("EVIL", text)
        self.assertNotIn("old installer comment", text)
        values = _env_values(text)
        self.assertEqual(values["RESET_WIPE_USER_DATA"], "0")
        self.assertEqual(values["RESET_HANDOVER"], "dry-run")
        self.assertEqual(values["RESET_HANDOVER_NO_REBOOT"], "1")
        self.assertEqual(values["RESET_TARGET_USER"], "rent")
        self.assertEqual(values["RESET_ALLOW_BLOCKED"], "1")
        self.assertEqual(values["UUYC_CLI"], "/opt/homebrew/bin/uuyc-cli")
        self.assertEqual(values["RESET_SCRIPT"], "/Applications/My Tools/reset-macos.sh")
        self.assertEqual(values["CUSTOM_SETTING"], "keep-me")
        self.assertEqual(values["CUSTOM_QUOTED"], "hello world")
        self.assertEqual(values["CUSTOM_DUP"], "second")
        # The old shell-injection line was never executed by the helper.
        self.assertFalse(os.path.exists(self.marker))
        # Every non-comment non-RENT line is a safe literal assignment.
        for line in text.split("\n"):
            if line and not line.startswith("#") and not line.startswith("RENT_"):
                self.assertNotIn("$(", line)
                self.assertNotIn("`", line)
                self.assertNotIn("touch ", line)
        # Old credentials are gone; no backup/log copy by default.
        self.assertNotIn(TOKEN_OLD, text)
        self.assertFalse(os.path.exists(os.path.join(self.runtime, "backups")))
        self.assertEqual(self.path_contains_secret(self.runtime, TOKEN_OLD), [])
        self.assertEqual(self.path_contains_secret(self.runtime, PARENT_TOKEN_SENTINEL), [])
        self.assertTrue(_mode_is_private_file(self.env_file))
        self.assertTrue(_mode_is_private_dir(self.runtime))
        # The real script ran exactly once, with the new env and no parent RENT_* leak.
        self.assertEqual(len(self.runner_log_lines()), 1)
        self.assertEqual(
            self.runner_log_lines()[0],
            "run id=mini-new-02 toklen=64 api=https://mycathe.cn tokmatch=1 idmatch=1",
        )
        self.assertTrue(os.path.exists(os.path.join(self.ctl, "runner.completed")))
        # stdout/stderr/status never contain secrets or fake script output.
        self.assert_no_bytes_contain(proc.stdout, [TOKEN_A, TOKEN_OLD, PASSWORD_SENTINEL,
                                                   PARENT_TOKEN_SENTINEL, "FAKE-STDOUT-LEAK"])
        self.assert_no_bytes_contain(proc.stderr, [TOKEN_A, TOKEN_OLD, PASSWORD_SENTINEL,
                                                   "FAKE-STDERR-LEAK"])
        status_bytes = open(self.status_file, "rb").read()
        self.assert_no_bytes_contain(status_bytes, [TOKEN_A, TOKEN_OLD, PASSWORD_SENTINEL,
                                                    "FAKE-STDOUT-LEAK"])
        self.assertTrue(_mode_is_private_dir(self.state))
        self.assert_private_status()
        self.assertEqual(self.read_status(), result)
        # No temp files left in the runtime dir.
        leftovers = [name for name in os.listdir(self.runtime) if name.endswith(".tmp")]
        self.assertEqual(leftovers, [])
        # New token only appears where it must (env + our own expected_token fixture).
        hits = self.path_contains_secret(self.home, TOKEN_A)
        self.assertEqual(hits, [os.path.join(self.runtime, "rent-agent.env")])

    def test_idempotent_repeat_same_request(self):
        self.seed_old_env()
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        payload = {"deviceId": "mini-new-02", "deviceToken": TOKEN_A, "runId": "idem-1"}
        proc1 = self.run_helper(payload)
        r1 = self.parse_out(proc1)
        self.assertEqual(proc1.returncode, 0, r1)
        first_bytes = open(self.env_file, "rb").read()
        st1 = os.stat(self.env_file)
        self.reset_runner_log()
        time.sleep(0.02)
        proc2 = self.run_helper(payload)
        r2 = self.parse_out(proc2)
        self.assertEqual(proc2.returncode, 0, r2)
        self.assertTrue(r2["ok"])
        self.assertEqual(open(self.env_file, "rb").read(), first_bytes)
        st2 = os.stat(self.env_file)
        # Identical content must not rewrite the file (mtime/inode stay put).
        self.assertEqual(st1.st_mtime_ns, st2.st_mtime_ns)
        self.assertEqual(st1.st_ino, st2.st_ino)
        self.assertEqual(len(self.runner_log_lines()), 1)
        self.assertFalse(os.path.exists(os.path.join(self.runtime, "backups")))
        self.assertGreaterEqual(r2["timestampEpochMs"], r1["timestampEpochMs"])
        self.assert_private_status()
        self.assertEqual(self.read_status(), r2)

    def test_second_reconfigure_replaces_previous_values(self):
        old = self.seed_old_env()
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        p1 = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_A, "runId": "r1"})
        self.assertEqual(p1.returncode, 0, self.parse_out(p1))
        self.set_runner(0, expected_token=TOKEN_B, expected_id="mini-new-03")
        p2 = self.run_helper({"deviceId": "mini-new-03", "deviceToken": TOKEN_B, "runId": "r2"})
        r2 = self.parse_out(p2)
        self.assertEqual(p2.returncode, 0, r2)
        text = _read_text(self.env_file)
        self.assertIn("RENT_DEVICE_ID=mini-new-03\n", text)
        self.assertIn("RENT_DEVICE_TOKEN=" + TOKEN_B + "\n", text)
        self.assertNotIn(TOKEN_A, text)
        self.assertNotIn("RENT_LEGACY_EXTRA", text)
        self.assertEqual(_env_values(text)["CUSTOM_SETTING"], "keep-me")
        self.assertEqual(_env_values(text)["RESET_WIPE_USER_DATA"], "0")
        # Default reconfigure keeps no persistent copy of the replaced token.
        self.assertEqual(self.path_contains_secret(self.runtime, TOKEN_A), [])
        self.assertEqual(self.path_contains_secret(self.runtime, TOKEN_OLD), [])

    def test_default_paths_are_resolved_under_isolated_home(self):
        # No --env-file/--script/--status-file: everything must resolve under the
        # temporary HOME, and status goes to the default path in that runtime dir.
        self.seed_old_env()
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        args = [sys.executable, HELPER, "--from-stdin"]
        if BASH_OVERRIDE:
            args += ["--bash", BASH_OVERRIDE]
        payload = {"deviceId": "mini-new-02", "deviceToken": TOKEN_A}
        proc = subprocess.run(args, input=json.dumps(payload).encode("utf-8"),
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              cwd=self.tmp, env=self.helper_env(), timeout=40)
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 0, result)
        self.assertEqual(result["envFile"], os.path.abspath(self.env_file))
        self.assertTrue(result["ok"])
        self.assertIn("RENT_DEVICE_TOKEN=" + TOKEN_A, _read_text(self.env_file))
        default_status = os.path.join(self.runtime, "factory-credentials-status.json")
        self.assertTrue(os.path.isfile(default_status))
        self.assertTrue(_mode_is_private_file(default_status))
        with open(default_status, "r", encoding="utf-8") as handle:
            self.assertEqual(json.load(handle), result)
        self.assertEqual(len(self.runner_log_lines()), 1)

    def test_whitespace_and_crlf_old_env_preserved_literals(self):
        data = ("RENT_DEVICE_ID=mini-old-01\r\n"
                "RENT_DEVICE_TOKEN=" + TOKEN_OLD + "\r\n"
                "RENT_API_BASE=https://mycathe.com\r\n"
                "RESET_WIPE_USER_DATA=0\r\n"
                "CUSTOM_SPACED='a b c'\r\n"
                "CUSTOM_EMPTY=\r\n"
                "CUSTOM_EQ=a=b=c\r\n")
        _write_text(self.env_file, data)
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        proc = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_A})
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 0, result)
        values = _env_values(_read_text(self.env_file))
        self.assertEqual(values["RESET_WIPE_USER_DATA"], "0")
        self.assertEqual(values["CUSTOM_SPACED"], "a b c")
        self.assertEqual(values["CUSTOM_EMPTY"], "")
        self.assertEqual(values["CUSTOM_EQ"], "a=b=c")
        self.assertNotIn(TOKEN_OLD, _read_text(self.env_file))

    def test_reconfigure_success_without_previous_env(self):
        self.assertFalse(os.path.exists(self.env_file))
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        proc = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_A,
                                "runId": "fresh-1"})
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 0, result)
        self.assertIs(result["ok"], True)
        self.assertEqual(result["stage"], "configured")
        self.assertEqual(result["mode"], "reconfigure")
        self.assertEqual(result["rollback"], {"performed": False, "action": "none"})
        text = _read_text(self.env_file)
        self.assertIn("RENT_DEVICE_ID=mini-new-02\n", text)
        self.assertIn("RENT_DEVICE_TOKEN=" + TOKEN_A + "\n", text)
        self.assertIn("RENT_API_BASE=https://mycathe.cn\n", text)
        self.assertTrue(_mode_is_private_file(self.env_file))
        self.assertEqual(len(self.runner_log_lines()), 1)
        self.assert_private_status()
        self.assertEqual(self.read_status(), result)

    def test_injection_attempts_are_rejected_before_any_write_or_run(self):
        old = self.seed_old_env()
        bad_payloads = [
            {"deviceId": "mini-01\nRENT_API_BASE=https://evil.example",
             "deviceToken": TOKEN_A},
            {"deviceId": "mini-01; touch " + self.marker, "deviceToken": TOKEN_A},
            {"deviceId": "mini-new-02", "deviceToken": TOKEN_A + "\n"},
            {"deviceId": "mini-new-02", "deviceToken": "a" * 63 + "\n"},
            {"deviceId": "mini-new-02", "deviceToken": "$(touch " + self.marker + ")"},
        ]
        for payload in bad_payloads:
            with self.subTest(payload=str(payload)[:80]):
                proc = self.run_helper(payload)
                result = self.parse_out(proc)
                self.assertEqual(proc.returncode, 1)
                self.assertEqual(result["stage"], "rejected")
                self.assertIn(result["reason"], ("invalid_device_id", "invalid_device_token"))
                self.assertIs(result["configured"], False)
                self.assertIsNone(result["tokenAccepted"])
                self.assertEqual(open(self.env_file, "rb").read(), old.encode("utf-8"))
                self.assertEqual(self.runner_log_lines(), [])
                self.assertFalse(os.path.exists(self.marker))
                self.assert_no_bytes_contain(proc.stdout, [TOKEN_A, TOKEN_BAD])
                self.assert_no_bytes_contain(proc.stderr, [TOKEN_A, TOKEN_BAD])
        self.assert_private_status()
        self.assertEqual(self.read_status()["stage"], "rejected")

    def test_discard_old_success_without_previous_env(self):
        self.assertFalse(os.path.exists(self.env_file))
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        proc = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_A},
                               extra=["--discard-old"])
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 0, result)
        self.assertIs(result["ok"], True)
        self.assertEqual(result["mode"], "discard_old")
        self.assertIn("RENT_DEVICE_TOKEN=" + TOKEN_A, _read_text(self.env_file))
        self.assertEqual(len(self.runner_log_lines()), 1)


class TestReportFailuresAndRollback(HelperTestBase):
    def setUp(self):
        super().setUp()
        if not HAS_BASH:
            self.skipTest("no usable bash for fake runner")

    def test_token_rejected_restores_exact_old_env(self):
        old = self.seed_old_env()
        self.set_runner(2, expected_token=TOKEN_B, expected_id="mini-new-02")
        payload = {"deviceId": "mini-new-02", "deviceToken": TOKEN_B, "runId": "run-reject"}
        proc = self.run_helper(payload, extra=["--run-id", "run-reject"])
        result = self.parse_out(proc)
        self.assert_ok_shape(result)
        self.assertEqual(proc.returncode, 2, result)
        self.assertIs(result["ok"], False)
        self.assertEqual(result["stage"], "rolled_back")
        self.assertIs(result["configured"], False)
        self.assertIs(result["verified"], False)
        self.assertIs(result["tokenAccepted"], False)
        self.assertEqual(result["exitCode"], 2)
        self.assertIs(result["reportRan"], True)
        self.assertEqual(result["reason"], "token_rejected")
        self.assertEqual(result["rollback"], {"performed": True, "action": "restored"})
        self.assertEqual(result["deviceId"], "mini-new-02")
        self.assertEqual(result["runId"], "run-reject")
        self.assertEqual(open(self.env_file, "rb").read(), old.encode("utf-8"))
        self.assertTrue(_mode_is_private_file(self.env_file))
        self.assertEqual(len(self.runner_log_lines()), 1)
        self.assertIn("tokmatch=1", self.runner_log_lines()[0])
        # Failure must be visible to the factory finalizer via the status file.
        self.assert_private_status()
        self.assertEqual(self.read_status(), result)
        # New token must not linger in env, backups, temp files, or status/stdout.
        self.assertEqual(self.path_contains_secret(self.home, TOKEN_B), [])
        self.assert_no_bytes_contain(proc.stdout, [TOKEN_OLD, TOKEN_B, "FAKE-STDERR-LEAK"])
        self.assert_no_bytes_contain(proc.stderr, [TOKEN_OLD, TOKEN_B, "FAKE-STDERR-LEAK"])
        self.assert_no_bytes_contain(open(self.status_file, "rb").read(), [TOKEN_OLD, TOKEN_B])
        leftovers = [name for name in os.listdir(self.runtime) if name.endswith(".tmp")]
        self.assertEqual(leftovers, [])
        self.assertFalse(os.path.exists(os.path.join(self.runtime, "backups")))

    def test_other_report_failure_restores_old_env(self):
        old = self.seed_old_env()
        self.set_runner(1, expected_token=TOKEN_B, expected_id="mini-new-02")
        proc = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_B})
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 1, result)
        self.assertEqual(result["stage"], "rolled_back")
        self.assertEqual(result["reason"], "report_failed")
        self.assertIs(result["tokenAccepted"], None)
        self.assertEqual(result["exitCode"], 1)
        self.assertEqual(result["rollback"], {"performed": True, "action": "restored"})
        self.assertEqual(open(self.env_file, "rb").read(), old.encode("utf-8"))
        self.assert_private_status()
        self.assertEqual(self.read_status(), result)

    def test_auth_rejected_without_old_env_removes_new_env(self):
        self.set_runner(2, expected_token=TOKEN_B, expected_id="mini-new-02")
        proc = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_B})
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 2, result)
        self.assertEqual(result["stage"], "rolled_back")
        self.assertEqual(result["rollback"], {"performed": True, "action": "removed"})
        self.assertIs(result["tokenAccepted"], False)
        self.assertFalse(os.path.exists(self.env_file))
        self.assertEqual(self.path_contains_secret(self.home, TOKEN_B), [])
        self.assert_private_status()
        self.assertEqual(self.read_status(), result)

    def test_report_timeout_kills_runner_and_rolls_back(self):
        old = self.seed_old_env()
        self.set_runner(0, sleep_s=6, expected_token=TOKEN_B, expected_id="mini-new-02")
        started = time.monotonic()
        proc = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_B},
                               extra=["--report-timeout", "1"], timeout=25)
        elapsed = time.monotonic() - started
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 1, result)
        self.assertEqual(result["stage"], "rolled_back")
        self.assertEqual(result["reason"], "report_timeout")
        self.assertIs(result["tokenAccepted"], None)
        self.assertIsNone(result["exitCode"])
        self.assertIs(result["reportRan"], True)
        self.assertEqual(result["rollback"], {"performed": True, "action": "restored"})
        self.assertLess(elapsed, 12, "timeout handling took too long")
        self.assertEqual(open(self.env_file, "rb").read(), old.encode("utf-8"))
        self.assertFalse(os.path.exists(os.path.join(self.ctl, "runner.completed")),
                         "fake runner was not killed before completing")
        self.assert_private_status()
        self.assertEqual(self.read_status(), result)

    def test_discard_old_success_purges_old_credentials_and_backups(self):
        # Create managed backups containing old credentials first.
        self.seed_old_env(token=TOKEN_OLD, device_id="mini-old-01")
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-mid-02")
        p1 = self.run_helper({"deviceId": "mini-mid-02", "deviceToken": TOKEN_A},
                             extra=["--backup"])
        self.assertEqual(p1.returncode, 0, self.parse_out(p1))
        self.set_runner(0, expected_token=TOKEN_B, expected_id="mini-mid-03")
        p2 = self.run_helper({"deviceId": "mini-mid-03", "deviceToken": TOKEN_B},
                             extra=["--backup"])
        self.assertEqual(p2.returncode, 0, self.parse_out(p2))
        bdir = os.path.join(self.runtime, "backups")
        self.assertTrue(os.path.isdir(bdir))
        self.assertGreaterEqual(len([n for n in os.listdir(bdir) if n.startswith("rent-agent.env.bak-")]), 1)
        # Seed stale helper temp files (simulating an earlier hard crash).
        for name, content in [
            (".rent-agent.env.0123456789abcdef.tmp", "RENT_DEVICE_TOKEN=" + TOKEN_OLD + "\n"),
            (os.path.join("backups", ".rent-agent.env.bak-20260101T000000000000Z-abcdef01.0123456789abcdef.tmp"),
             "RENT_DEVICE_TOKEN=" + TOKEN_OLD + "\n"),
        ]:
            with open(os.path.join(self.runtime, name), "w", encoding="utf-8") as handle:
                handle.write(content)
            if IS_POSIX:
                os.chmod(os.path.join(self.runtime, name), 0o600)
        self.set_runner(0, expected_token=TOKEN_C, expected_id="mini-final-04")
        self.reset_runner_log()
        proc = self.run_helper({"deviceId": "mini-final-04", "deviceToken": TOKEN_C},
                               extra=["--discard-old"])
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 0, result)
        self.assertIs(result["ok"], True)
        self.assertEqual(result["stage"], "configured")
        self.assertEqual(result["mode"], "discard_old")
        self.assertIs(result["tokenAccepted"], True)
        self.assertEqual(result["rollback"], {"performed": False, "action": "none"})
        text = _read_text(self.env_file)
        self.assertIn("RENT_DEVICE_TOKEN=" + TOKEN_C, text)
        self.assertIn("RENT_API_BASE=https://mycathe.cn", text)
        self.assertEqual(_env_values(text)["RESET_WIPE_USER_DATA"], "0")
        self.assertNotIn(TOKEN_OLD, text)
        self.assertNotIn(TOKEN_A, text)
        self.assertNotIn(TOKEN_B, text)
        for token in (TOKEN_OLD, TOKEN_A, TOKEN_B, TOKEN_C):
            self.assertEqual(self.path_contains_secret(self.runtime, token),
                             [os.path.join(self.runtime, "rent-agent.env")]
                             if token == TOKEN_C else [],
                             "credential material survived --discard-old")
        self.assertFalse(os.path.exists(bdir) and
                         [n for n in os.listdir(bdir) if n.startswith("rent-agent.env.bak-")])
        self.assertEqual([n for n in os.listdir(self.runtime) if n.endswith(".tmp")], [])
        self.assertEqual(len(self.runner_log_lines()), 1)
        self.assertTrue(result["statusWritten"])
        self.assert_private_status()

    def test_discard_old_failure_removes_env_and_old_backups(self):
        self.seed_old_env(token=TOKEN_OLD, device_id="mini-old-01")
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-mid-02")
        p1 = self.run_helper({"deviceId": "mini-mid-02", "deviceToken": TOKEN_A},
                             extra=["--backup"])
        self.assertEqual(p1.returncode, 0, self.parse_out(p1))
        self.assertIn(TOKEN_OLD, "".join(
            open(os.path.join(self.runtime, "backups", n), "r", encoding="utf-8").read()
            for n in os.listdir(os.path.join(self.runtime, "backups"))))
        self.set_runner(2, expected_token=TOKEN_B, expected_id="mini-new-02")
        proc = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_B},
                               extra=["--discard-old"])
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 2, result)
        self.assertEqual(result["stage"], "rolled_back")
        self.assertEqual(result["reason"], "token_rejected")
        self.assertEqual(result["mode"], "discard_old")
        self.assertEqual(result["rollback"], {"performed": True, "action": "removed"})
        self.assertIs(result["tokenAccepted"], False)
        self.assertFalse(os.path.exists(self.env_file))
        bdir = os.path.join(self.runtime, "backups")
        self.assertFalse(os.path.exists(bdir) and
                         [n for n in os.listdir(bdir) if n.startswith("rent-agent.env.bak-")])
        for token in (TOKEN_OLD, TOKEN_A, TOKEN_B):
            self.assertEqual(self.path_contains_secret(self.runtime, token), [],
                             "credential material survived failed --discard-old")
        self.assert_private_status()
        self.assertEqual(self.read_status(), result)

    def test_backup_rotation_is_bounded_and_0600(self):
        self.seed_old_env(token=TOKEN_OLD, device_id="mini-old-01")
        bdir = os.path.join(self.runtime, "backups")
        # 1st with backup: backup holds old env (TOKEN_OLD).
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        p1 = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_A},
                             extra=["--backup"])
        self.assertEqual(p1.returncode, 0, self.parse_out(p1))
        self.assertTrue(_mode_is_private_dir(bdir))
        backups = sorted(n for n in os.listdir(bdir) if n.startswith("rent-agent.env.bak-"))
        self.assertEqual(len(backups), 1)
        self.assertIn(TOKEN_OLD, _read_text(os.path.join(bdir, backups[0])))
        self.assertTrue(_mode_is_private_file(os.path.join(bdir, backups[0])))
        # 2nd with backup: backup holds TOKEN_A env.
        time.sleep(0.02)
        self.set_runner(0, expected_token=TOKEN_B, expected_id="mini-new-03")
        p2 = self.run_helper({"deviceId": "mini-new-03", "deviceToken": TOKEN_B},
                             extra=["--backup"])
        self.assertEqual(p2.returncode, 0, self.parse_out(p2))
        backups = sorted(n for n in os.listdir(bdir) if n.startswith("rent-agent.env.bak-"))
        self.assertEqual(len(backups), 2)
        self.assertIn(TOKEN_A, _read_text(os.path.join(bdir, backups[-1])))
        # 3rd with backup: keep 2 default -> oldest (TOKEN_OLD) is rotated out.
        time.sleep(0.02)
        self.set_runner(0, expected_token=TOKEN_C, expected_id="mini-new-04")
        p3 = self.run_helper({"deviceId": "mini-new-04", "deviceToken": TOKEN_C},
                             extra=["--backup"])
        self.assertEqual(p3.returncode, 0, self.parse_out(p3))
        backups = sorted(n for n in os.listdir(bdir) if n.startswith("rent-agent.env.bak-"))
        self.assertEqual(len(backups), 2)
        joined = "".join(_read_text(os.path.join(bdir, n)) for n in backups)
        self.assertNotIn(TOKEN_OLD, joined)
        self.assertIn(TOKEN_A, joined)
        self.assertIn(TOKEN_B, joined)
        for name in backups:
            self.assertTrue(_mode_is_private_file(os.path.join(bdir, name)))
        # Default reconfigure (no --backup) adds no backup; still bounded.
        time.sleep(0.02)
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-05")
        p4 = self.run_helper({"deviceId": "mini-new-05", "deviceToken": TOKEN_A})
        self.assertEqual(p4.returncode, 0, self.parse_out(p4))
        backups = sorted(n for n in os.listdir(bdir) if n.startswith("rent-agent.env.bak-"))
        self.assertEqual(len(backups), 2)
        # --backup --backup-keep 1 leaves exactly the newest backup.
        time.sleep(0.02)
        self.set_runner(0, expected_token=TOKEN_B, expected_id="mini-new-06")
        p5 = self.run_helper({"deviceId": "mini-new-06", "deviceToken": TOKEN_B},
                             extra=["--backup", "--backup-keep", "1"])
        self.assertEqual(p5.returncode, 0, self.parse_out(p5))
        backups = sorted(n for n in os.listdir(bdir) if n.startswith("rent-agent.env.bak-"))
        self.assertEqual(len(backups), 1)
        self.assertIn(TOKEN_A, _read_text(os.path.join(bdir, backups[0])))
        self.assertEqual([n for n in os.listdir(self.runtime) if n.endswith(".tmp")], [])
        self.assertEqual([n for n in os.listdir(bdir) if n.endswith(".tmp")], [])

    def test_failed_report_with_backup_removes_new_backup_and_restores_old(self):
        old = self.seed_old_env(token=TOKEN_OLD, device_id="mini-old-01")
        self.set_runner(2, expected_token=TOKEN_A, expected_id="mini-new-02")
        proc = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_A},
                               extra=["--backup"])
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 2, result)
        self.assertEqual(result["stage"], "rolled_back")
        self.assertEqual(result["rollback"], {"performed": True, "action": "restored"})
        self.assertEqual(open(self.env_file, "rb").read(), old.encode("utf-8"))
        bdir = os.path.join(self.runtime, "backups")
        leftovers = []
        if os.path.isdir(bdir):
            leftovers = [n for n in os.listdir(bdir) if n.startswith("rent-agent.env.bak-")]
        self.assertEqual(leftovers, [], "rollback left an extra old-token backup behind")
        self.assertEqual(self.path_contains_secret(self.runtime, TOKEN_A), [])

    def test_script_missing_does_not_write_env_or_run(self):
        old = self.seed_old_env()
        os.unlink(self.script)
        proc = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_A})
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 1, result)
        self.assertEqual(result["stage"], "rejected")
        self.assertEqual(result["reason"], "script_missing")
        self.assertIs(result["configured"], False)
        self.assertEqual(result["rollback"], {"performed": False, "action": "none"})
        self.assertEqual(open(self.env_file, "rb").read(), old.encode("utf-8"))
        self.assertEqual(self.runner_log_lines(), [])
        # report-check attempts publish a failure status for the finalizer.
        self.assert_private_status()
        self.assertEqual(self.read_status(), result)

    def test_invalid_paths_rejected_before_write(self):
        old = self.seed_old_env()
        # Wrong env basename.
        bad_env = os.path.join(self.runtime, "custom.env")
        proc = subprocess.run(
            [sys.executable, HELPER, "--from-stdin", "--env-file", bad_env,
             "--script", self.script, "--status-file", self.status_file] +
            (["--bash", BASH_OVERRIDE] if BASH_OVERRIDE else []),
            input=json.dumps({"deviceId": "mini-new-02", "deviceToken": TOKEN_A}).encode(),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=self.tmp,
            env=self.helper_env(), timeout=20)
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(result["reason"], "invalid_env_file")
        self.assertEqual(open(self.env_file, "rb").read(), old.encode("utf-8"))
        self.assertFalse(os.path.exists(bad_env))
        # Script not a sibling of env.
        other_dir = os.path.join(self.tmp, "elsewhere")
        _chmod_private_dir(other_dir)
        other_script = os.path.join(other_dir, "rent-agent.sh")
        _write_text(other_script, "#!/bin/bash\nexit 0\n")
        if IS_POSIX:
            os.chmod(other_script, 0o700)
        proc = subprocess.run(
            [sys.executable, HELPER, "--from-stdin", "--env-file", self.env_file,
             "--script", other_script, "--status-file", self.status_file] +
            (["--bash", BASH_OVERRIDE] if BASH_OVERRIDE else []),
            input=json.dumps({"deviceId": "mini-new-02", "deviceToken": TOKEN_A}).encode(),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=self.tmp,
            env=self.helper_env(), timeout=20)
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(result["reason"], "script_not_sibling_to_env")
        self.assertEqual(open(self.env_file, "rb").read(), old.encode("utf-8"))
        # status file pointing at the env file must be rejected (never overwrite env).
        proc = subprocess.run(
            [sys.executable, HELPER, "--from-stdin", "--env-file", self.env_file,
             "--script", self.script, "--status-file", self.env_file] +
            (["--bash", BASH_OVERRIDE] if BASH_OVERRIDE else []),
            input=json.dumps({"deviceId": "mini-new-02", "deviceToken": TOKEN_A}).encode(),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=self.tmp,
            env=self.helper_env(), timeout=20)
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(result["reason"], "invalid_status_path")
        self.assertEqual(open(self.env_file, "rb").read(), old.encode("utf-8"))
        self.assertFalse(result["statusWritten"])
        self.assertEqual(self.runner_log_lines(), [])

    def test_missing_runtime_dir_rejected(self):
        shutil.rmtree(self.runtime)
        proc = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_A})
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(result["stage"], "rejected")
        self.assertEqual(result["reason"], "runtime_dir_missing")
        self.assertFalse(os.path.exists(self.runtime))

    def test_world_writable_runtime_dir_rejected_on_posix(self):
        if not IS_POSIX:
            self.skipTest("POSIX mode bits only")
        self.seed_old_env()
        os.chmod(self.runtime, 0o777)
        self.addCleanup(lambda: os.chmod(self.runtime, 0o700))
        proc = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_A})
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(result["reason"], "unsafe_env_dir")
        self.assertEqual(self.runner_log_lines(), [])
        self.assertIn("RENT_DEVICE_TOKEN=" + TOKEN_OLD, _read_text(self.env_file))


class TestConcurrency(HelperTestBase):
    def setUp(self):
        super().setUp()
        if not HAS_BASH:
            self.skipTest("no usable bash for fake runner")

    def _start_helper(self, payload, extra=None):
        args = self.helper_args(extra=extra)
        proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, cwd=self.tmp,
                                env=self.helper_env())
        try:
            proc.stdin.write(json.dumps(payload).encode("utf-8"))
            proc.stdin.close()
        except Exception:
            try:
                proc.kill()
            finally:
                raise
        return proc

    def _wait_for_file(self, path, timeout=10.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if os.path.exists(path):
                return True
            time.sleep(0.02)
        return False

    def _collect(self, proc, timeout=30):
        out = proc.stdout.read()
        err = proc.stderr.read()
        rc = proc.wait(timeout=timeout)
        class P(object):
            pass
        p = P()
        p.returncode = rc
        p.stdout = out
        p.stderr = err
        return p

    def test_two_reconfigurations_serialize_without_corruption(self):
        self.seed_old_env()
        self.set_runner(0, sleep_s=1.4)
        p1 = self._start_helper({"deviceId": "mini-conc-a", "deviceToken": TOKEN_A,
                                 "runId": "conc-a"})
        started = os.path.join(self.ctl, "runner.started")
        self.assertTrue(self._wait_for_file(started), "first helper did not reach the runner")
        p2 = self._start_helper({"deviceId": "mini-conc-b", "deviceToken": TOKEN_B,
                                 "runId": "conc-b"}, extra=["--lock-timeout", "15"])
        a = self._collect(p1)
        b = self._collect(p2)
        r1 = self.parse_out(a)
        r2 = self.parse_out(b)
        self.assertEqual(a.returncode, 0, r1)
        self.assertEqual(b.returncode, 0, r2)
        self.assertTrue(r1["ok"] and r2["ok"])
        # First runs A, second waits, then replaces with B -> final env is B.
        self.assertEqual(r2["runId"], "conc-b")
        text = _read_text(self.env_file)
        self.assertIn("RENT_DEVICE_ID=mini-conc-b\n", text)
        self.assertIn("RENT_DEVICE_TOKEN=" + TOKEN_B + "\n", text)
        self.assertNotIn(TOKEN_A, text)
        self.assertEqual(_env_values(text)["RESET_WIPE_USER_DATA"], "0")
        lines = self.runner_log_lines()
        self.assertEqual(len(lines), 2, lines)
        self.assertTrue(lines[0].startswith("run id=mini-conc-a "), lines)
        self.assertTrue(lines[1].startswith("run id=mini-conc-b "), lines)
        self.assertEqual(self.read_status(), r2)
        self.assertEqual([n for n in os.listdir(self.runtime) if n.endswith(".tmp")], [])
        self.assertEqual(self.path_contains_secret(self.runtime, TOKEN_OLD), [])
        self.assertEqual(self.path_contains_secret(self.runtime, TOKEN_A), [])

    def test_lock_busy_is_rejected_without_touching_env_or_status(self):
        self.seed_old_env()
        self.set_runner(0, sleep_s=2.2)
        # Pre-seed a sentinel status file; a busy rejection must not overwrite it.
        _write_text(self.status_file, '{"marker":"keep-me"}\n')
        if IS_POSIX:
            os.chmod(self.status_file, 0o600)
        p1 = self._start_helper({"deviceId": "mini-conc-a", "deviceToken": TOKEN_A,
                                 "runId": "busy-a"})
        self.assertTrue(self._wait_for_file(os.path.join(self.ctl, "runner.started")))
        # The active helper has already published its in-progress marker.
        status_before_busy = open(self.status_file, "rb").read()
        self.assertEqual(json.loads(status_before_busy.decode("utf-8"))["stage"], "in_progress")
        busy = self.run_helper({"deviceId": "mini-conc-b", "deviceToken": TOKEN_B,
                                "runId": "busy-b"}, extra=["--lock-timeout", "0"])
        busy_result = self.parse_out(busy)
        self.assertEqual(busy.returncode, 1, busy_result)
        self.assertEqual(busy_result["stage"], "busy")
        self.assertEqual(busy_result["reason"], "lock_timeout")
        self.assertIs(busy_result["ok"], False)
        self.assertIs(busy_result["configured"], False)
        self.assertEqual(busy_result["rollback"], {"performed": False, "action": "none"})
        # While the first helper is still running: env is its pending A config, and
        # the busy helper neither wrote/overwrote status nor ran the report.
        self.assertEqual(open(self.status_file, "rb").read(), status_before_busy)
        self.assertEqual(len(self.runner_log_lines()), 1)
        # Let the first helper finish successfully.
        a = self._collect(p1)
        r1 = self.parse_out(a)
        self.assertEqual(a.returncode, 0, r1)
        self.assertTrue(r1["ok"])
        self.assertEqual(r1["runId"], "busy-a")
        text = _read_text(self.env_file)
        self.assertIn("RENT_DEVICE_ID=mini-conc-a\n", text)
        self.assertIn("RENT_DEVICE_TOKEN=" + TOKEN_A + "\n", text)
        self.assertNotIn(TOKEN_B, text)
        self.assertEqual(len(self.runner_log_lines()), 1)
        self.assertEqual(self.read_status(), r1)
        self.assertFalse(os.path.exists(os.path.join(self.runtime, "backups")))


class TestInProcessFailures(HelperTestBase):
    """Deterministic fault injection using the module in-process (same temp HOME)."""

    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("factory_credentials_under_test", HELPER)
        cls.mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.mod)

    def _call_main(self, payload, extra=None, env_overrides=None, swallow_base=False):
        args = self.helper_args(extra=extra)
        args = args[2:]  # drop sys.executable and HELPER; call module.main(argv)
        data = json.dumps(payload).encode("utf-8")
        stdin_wrapper = io.TextIOWrapper(io.BytesIO(data), encoding="utf-8")
        out = io.StringIO()
        old_env = dict(os.environ)
        caught = None
        try:
            os.environ["HOME"] = self.home
            os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
            os.environ.pop("RENT_DEVICE_ID", None)
            os.environ.pop("RENT_DEVICE_TOKEN", None)
            os.environ.pop("RENT_API_BASE", None)
            if env_overrides:
                os.environ.update(env_overrides)
            with mock.patch.object(sys, "stdin", stdin_wrapper), mock.patch.object(sys, "stdout", out):
                try:
                    code = self.mod.main(args)
                except BaseException as exc:
                    if not swallow_base:
                        raise
                    caught = exc
                    code = None
        finally:
            os.environ.clear()
            os.environ.update(old_env)
            try:
                stdin_wrapper.detach()
            except Exception:
                pass
        if swallow_base and caught is not None:
            return caught, out.getvalue()
        text = out.getvalue()
        lines = [line for line in text.splitlines() if line.strip()]
        self.assertEqual(len(lines), 1, "expected one JSON line, got %r" % text[:500])
        return code, json.loads(lines[0])

    def test_atomic_replace_failure_leaves_old_env_and_cleans_temp_and_backup(self):
        old = self.seed_old_env()
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        real_replace = os.replace

        def flaky_replace(src, dst, *args, **kwargs):
            if os.path.abspath(dst) == os.path.abspath(self.env_file):
                raise OSError("simulated replace failure")
            return real_replace(src, dst, *args, **kwargs)

        with mock.patch.object(self.mod.os, "replace", side_effect=flaky_replace):
            code, result = self._call_main(
                {"deviceId": "mini-new-02", "deviceToken": TOKEN_A},
                extra=["--backup"])
        self.assertEqual(code, 1, result)
        self.assertEqual(result["stage"], "write_failed")
        self.assertEqual(result["reason"], "write_failed")
        self.assertIs(result["configured"], False)
        self.assertIsNone(result["tokenAccepted"])
        self.assertEqual(result["rollback"], {"performed": False, "action": "none"})
        self.assertEqual(open(self.env_file, "rb").read(), old.encode("utf-8"))
        self.assertEqual(self.path_contains_secret(self.runtime, TOKEN_A), [])
        self.assertEqual([n for n in os.listdir(self.runtime) if n.endswith(".tmp")], [])
        bdir = os.path.join(self.runtime, "backups")
        if os.path.isdir(bdir):
            self.assertEqual([n for n in os.listdir(bdir) if n.startswith("rent-agent.env.bak-")], [])
            self.assertEqual([n for n in os.listdir(bdir) if n.endswith(".tmp")], [])
        self.assertEqual(len(self.runner_log_lines()), 0)
        self.assertEqual(self.read_status(), result)

    def test_interrupt_signal_flag_during_report_rolls_back_and_kills_runner(self):
        old = self.seed_old_env()
        self.set_runner(0, sleep_s=5, expected_token=TOKEN_A, expected_id="mini-new-02")
        timer = threading.Timer(0.7, lambda: setattr(self.mod, "_INTERRUPTED", True))
        timer.start()
        started = time.monotonic()
        try:
            code, result = self._call_main(
                {"deviceId": "mini-new-02", "deviceToken": TOKEN_A},
                extra=["--report-timeout", "20"])
        finally:
            timer.cancel()
        elapsed = time.monotonic() - started
        self.assertEqual(code, 1, result)
        self.assertEqual(result["stage"], "rolled_back")
        self.assertEqual(result["reason"], "interrupted")
        self.assertIs(result["configured"], False)
        self.assertEqual(result["rollback"], {"performed": True, "action": "restored"})
        self.assertLess(elapsed, 12)
        self.assertEqual(open(self.env_file, "rb").read(), old.encode("utf-8"))
        self.assertFalse(os.path.exists(os.path.join(self.ctl, "runner.completed")))
        self.assertEqual(self.runner_log_lines().__len__(), 1)
        self.assertEqual(self.path_contains_secret(self.runtime, TOKEN_A), [])
        self.assertEqual(self.read_status(), result)

    def test_preliminary_status_write_failure_aborts_before_touching_env(self):
        old = self.seed_old_env()
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        with mock.patch.object(self.mod, "_write_status", return_value=False):
            code, result = self._call_main({"deviceId": "mini-new-02", "deviceToken": TOKEN_A})
        self.assertEqual(code, 1, result)
        self.assertIs(result["ok"], False)
        self.assertEqual(result["stage"], "rejected")
        self.assertEqual(result["reason"], "status_write_failed")
        self.assertIs(result["configured"], False)
        self.assertIsNone(result["tokenAccepted"])
        self.assertIs(result["statusWritten"], False)
        self.assertEqual(open(self.env_file, "rb").read(), old.encode("utf-8"))
        self.assertEqual(len(self.runner_log_lines()), 0)
        self.assertFalse(os.path.exists(self.status_file))
        self.assertEqual(self.path_contains_secret(self.runtime, TOKEN_A), [])

    def test_final_status_write_failure_marks_operation_failed_and_leaves_in_progress(self):
        self.seed_old_env()
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        original_write = self.mod._write_status
        calls = {"n": 0}

        def flaky_status_write(path, result, opts):
            calls["n"] += 1
            if calls["n"] == 1:
                return original_write(path, result, opts)
            return False

        with mock.patch.object(self.mod, "_write_status", side_effect=flaky_status_write):
            code, result = self._call_main({"deviceId": "mini-new-02", "deviceToken": TOKEN_A})
        self.assertEqual(calls["n"], 2)
        self.assertEqual(code, 1, result)
        self.assertIs(result["ok"], False)
        self.assertEqual(result["stage"], "status_failed")
        self.assertEqual(result["reason"], "status_write_failed")
        self.assertIs(result["configured"], True)
        self.assertIs(result["verified"], True)
        self.assertIs(result["tokenAccepted"], True)
        self.assertIs(result["statusWritten"], False)
        # The new configuration stays committed and verified; only the status
        # record failed.  A finalizer that requires ok=true stays blocked.
        text = _read_text(self.env_file)
        self.assertIn("RENT_DEVICE_TOKEN=" + TOKEN_A, text)
        self.assertEqual(len(self.runner_log_lines()), 1)
        # The status on disk is the pre-write in-progress marker, never a stale success.
        self.assertTrue(os.path.exists(self.status_file))
        on_disk = self.read_status()
        self.assertEqual(on_disk["stage"], "in_progress")
        self.assertIs(on_disk["ok"], False)
        self.assertIs(on_disk["configured"], False)
        self.assertIsNone(on_disk["tokenAccepted"])
        self.assertNotIn(TOKEN_A, json.dumps(on_disk))

    def test_hard_crash_after_write_leaves_in_progress_status_and_is_recoverable(self):
        old = self.seed_old_env()
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        payload = {"deviceId": "mini-new-02", "deviceToken": TOKEN_A, "runId": "crash-1"}
        # Simulate a hard kill (uncatchable BaseException) right after the env
        # was replaced and before the report/rollback could happen.
        with mock.patch.object(self.mod, "verify_written_env", side_effect=KeyboardInterrupt()):
            exc, _ = self._call_main(payload, swallow_base=True)
        self.assertIsInstance(exc, KeyboardInterrupt)
        # New env is in place, unverified and not rolled back (like SIGKILL).
        self.assertIn("RENT_DEVICE_TOKEN=" + TOKEN_A, _read_text(self.env_file))
        self.assertEqual(len(self.runner_log_lines()), 0)
        # The only status on disk is the in-progress marker: a finalizer that
        # checks ok && configured && verified && tokenAccepted stays blocked.
        status = self.read_status()
        self.assertEqual(status["stage"], "in_progress")
        self.assertIs(status["ok"], False)
        self.assertIs(status["configured"], False)
        self.assertIs(status["verified"], False)
        self.assertIsNone(status["tokenAccepted"])
        self.assertEqual(status["runId"], "crash-1")
        self.assertNotIn(TOKEN_A, json.dumps(status))
        # A retry is idempotent, verifies the now-identical env and completes the record.
        proc = self.run_helper(payload)
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 0, result)
        self.assertIs(result["ok"], True)
        self.assertEqual(result["stage"], "configured")
        self.assertEqual(self.read_status(), result)
        self.assertEqual(len(self.runner_log_lines()), 1)
        self.assertEqual(self.path_contains_secret(self.runtime, TOKEN_A),
                         [os.path.join(self.runtime, "rent-agent.env")])

    def test_discard_old_write_failure_removes_old_env_and_backups(self):
        self.seed_old_env()
        # Create a managed backup first so we can prove it is purged too.
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-mid-02")
        proc = self.run_helper({"deviceId": "mini-mid-02", "deviceToken": TOKEN_A},
                               extra=["--backup"])
        self.assertEqual(proc.returncode, 0, self.parse_out(proc))
        self.reset_runner_log()
        real_replace = os.replace

        def flaky_replace(src, dst, *args, **kwargs):
            if os.path.abspath(dst) == os.path.abspath(self.env_file):
                raise OSError("simulated replace failure")
            return real_replace(src, dst, *args, **kwargs)

        self.set_runner(0, expected_token=TOKEN_B, expected_id="mini-new-03")
        with mock.patch.object(self.mod.os, "replace", side_effect=flaky_replace):
            code, result = self._call_main(
                {"deviceId": "mini-new-03", "deviceToken": TOKEN_B},
                extra=["--discard-old"])
        self.assertEqual(code, 1, result)
        self.assertEqual(result["stage"], "rolled_back")
        self.assertEqual(result["reason"], "write_failed")
        self.assertEqual(result["mode"], "discard_old")
        self.assertEqual(result["rollback"], {"performed": True, "action": "removed"})
        self.assertIs(result["configured"], False)
        self.assertFalse(os.path.exists(self.env_file))
        for token in (TOKEN_OLD, TOKEN_A, TOKEN_B):
            self.assertEqual(self.path_contains_secret(self.runtime, token), [])
        bdir = os.path.join(self.runtime, "backups")
        self.assertFalse(os.path.isdir(bdir) and [n for n in os.listdir(bdir)
                                                  if n.startswith("rent-agent.env.bak-")])
        self.assertEqual(self.runner_log_lines().__len__(), 0)
        self.assertEqual(self.read_status(), result)

    def test_unexpected_exception_is_sanitised_and_triggers_rollback(self):
        old = self.seed_old_env()
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        # Make the post-write verification raise a secret-bearing exception.
        with mock.patch.object(self.mod, "verify_written_env",
                               side_effect=RuntimeError("boom " + TOKEN_A)):
            code, result = self._call_main({"deviceId": "mini-new-02", "deviceToken": TOKEN_A})
        self.assertEqual(code, 1, result)
        self.assertEqual(result["reason"], "internal_error")
        self.assertEqual(result["stage"], "rolled_back")
        self.assertIs(result["configured"], False)
        self.assertNotIn(TOKEN_A, json.dumps(result))
        self.assertEqual(open(self.env_file, "rb").read(), old.encode("utf-8"))
        self.assertEqual(self.path_contains_secret(self.runtime, TOKEN_A), [])
        self.assertEqual(self.read_status(), result)


@unittest.skipUnless(IS_POSIX, "real SIGTERM delivery is tested on POSIX only")
class TestSignalE2EPosix(HelperTestBase):
    def setUp(self):
        super().setUp()
        if not HAS_BASH:
            self.skipTest("no usable bash for fake runner")

    def test_sigterm_during_report_restores_old_env(self):
        old = self.seed_old_env()
        self.set_runner(0, sleep_s=8, expected_token=TOKEN_A, expected_id="mini-new-02")
        args = self.helper_args()
        proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, cwd=self.tmp, env=self.helper_env())
        proc.stdin.write(json.dumps({"deviceId": "mini-new-02",
                                     "deviceToken": TOKEN_A}).encode("utf-8"))
        proc.stdin.close()
        started = os.path.join(self.ctl, "runner.started")
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and not os.path.exists(started):
            time.sleep(0.02)
        self.assertTrue(os.path.exists(started))
        time.sleep(0.2)
        proc.send_signal(signal.SIGTERM)
        out, err = proc.communicate(timeout=20)
        self.assertEqual(err.decode("utf-8", "replace"), "")
        result = json.loads(out.decode("utf-8").strip())
        self.assertEqual(proc.returncode, 1, result)
        self.assertEqual(result["stage"], "rolled_back")
        self.assertEqual(result["reason"], "interrupted")
        self.assertEqual(result["rollback"], {"performed": True, "action": "restored"})
        self.assertEqual(open(self.env_file, "rb").read(), old.encode("utf-8"))
        self.assertFalse(os.path.exists(os.path.join(self.ctl, "runner.completed")))
        self.assertEqual(self.path_contains_secret(self.runtime, TOKEN_A), [])
        self.assert_private_status()
        self.assertEqual(self.read_status(), result)


@unittest.skipUnless(IS_POSIX, "POSIX symlink/permission hardening is tested on POSIX only")
class TestPosixHardening(HelperTestBase):
    def setUp(self):
        super().setUp()
        if not HAS_BASH:
            self.skipTest("no usable bash for fake runner")

    def test_symlink_env_is_refused_and_target_untouched(self):
        victim = os.path.join(self.tmp, "victim.env")
        victim_text = self.seed_old_env(token=TOKEN_OLD)  # writes runtime env first
        # Move the seeded bytes to a victim and point rent-agent.env at it.
        os.replace(self.env_file, victim)
        os.chmod(victim, 0o600)
        os.symlink(victim, self.env_file)
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        proc = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_A})
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 1, result)
        self.assertEqual(result["stage"], "rejected")
        self.assertEqual(result["reason"], "unsafe_env_path")
        self.assertEqual(_read_text(victim), victim_text)
        self.assertEqual(len(self.runner_log_lines()), 0)
        self.assertTrue(os.path.islink(self.env_file))
        self.assertEqual(self.path_contains_secret(self.tmp, TOKEN_A), [])

    def test_symlink_script_is_refused(self):
        self.seed_old_env()
        victim_script = os.path.join(self.tmp, "victim.sh")
        os.replace(self.script, victim_script)
        os.chmod(victim_script, 0o700)
        os.symlink(victim_script, self.script)
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        proc = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_A})
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 1, result)
        self.assertEqual(result["stage"], "rejected")
        self.assertEqual(result["reason"], "unsafe_script")
        self.assertEqual(len(self.runner_log_lines()), 0)
        self.assertEqual(self.path_contains_secret(self.runtime, TOKEN_A), [])

    def test_status_file_in_world_writable_directory_is_refused(self):
        old = self.seed_old_env()
        bad_state = os.path.join(self.tmp, "bad-state")
        os.mkdir(bad_state, 0o777)
        os.chmod(bad_state, 0o777)
        self.addCleanup(lambda: os.chmod(bad_state, 0o700))
        bad_status = os.path.join(bad_state, "credentials-status.json")
        args = self.helper_args(extra=["--status-file", bad_status])
        # helper_args already put the safe status path first; the later flag wins.
        proc = subprocess.run(args, input=json.dumps(
            {"deviceId": "mini-new-02", "deviceToken": TOKEN_A}).encode("utf-8"),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=self.tmp,
            env=self.helper_env(), timeout=20)
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 1, result)
        self.assertEqual(result["stage"], "rejected")
        self.assertEqual(result["reason"], "unsafe_status_path")
        self.assertEqual(open(self.env_file, "rb").read(), old.encode("utf-8"))
        self.assertEqual(len(self.runner_log_lines()), 0)
        self.assertFalse(os.path.exists(bad_status))

    def test_env_mode_is_tightened_to_600_and_lock_backup_are_private(self):
        self.seed_old_env(mode=0o644)
        self.assertEqual(stat.S_IMODE(os.stat(self.env_file).st_mode), 0o644)
        self.set_runner(0, expected_token=TOKEN_A, expected_id="mini-new-02")
        proc = self.run_helper({"deviceId": "mini-new-02", "deviceToken": TOKEN_A},
                               extra=["--backup"])
        result = self.parse_out(proc)
        self.assertEqual(proc.returncode, 0, result)
        self.assertEqual(stat.S_IMODE(os.stat(self.env_file).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.runtime, ".rent-agent.env.lock")).st_mode), 0o600)
        bdir = os.path.join(self.runtime, "backups")
        self.assertEqual(stat.S_IMODE(os.stat(bdir).st_mode), 0o700)
        for name in os.listdir(bdir):
            if name.startswith("rent-agent.env.bak-"):
                self.assertEqual(stat.S_IMODE(os.stat(os.path.join(bdir, name)).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(self.status_file).st_mode), 0o600)


if __name__ == "__main__":
    unittest.main(verbosity=2)
