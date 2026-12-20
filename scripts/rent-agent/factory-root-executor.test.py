#!/usr/bin/env python3
"""Isolated tests for root-owned bootstrap installer + fixed-action admin layer.

Windows-safe: no real /Library or /Users writes; installer runs --test-fixture in a temp
root; AF_UNIX is unavailable on Windows so daemon/client protocol is tested via the
test-only --stdio transport plus in-process AdminService tests. Real socket peer creds,
chown, launchctl, root execution and macOS installers remain Mac acceptance items.

Run: python -B factory-root-executor.test.py
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = Path(__file__).resolve().parent
PY = sys.executable
INSTALLER = HERE / "factory-install.py"
DAEMON = HERE / "factory-admind.py"
CLIENT = HERE / "factory-adminctl.py"
RUN_ID = "20261220T130000Z-deadbeef"
PLAN_ID = "a" * 64
PLAN_ID_2 = "b" * 64
SECRET = "SHOULD-NOT-APPEAR-9f8e7d6c5b4a"

spec = importlib.util.spec_from_file_location("factory_install", str(INSTALLER))
fi = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fi)
spec2 = importlib.util.spec_from_file_location("factory_admind", str(DAEMON))
ad = importlib.util.module_from_spec(spec2)
spec2.loader.exec_module(ad)
spec3 = importlib.util.spec_from_file_location("factory_reset", str(HERE / "factory-reset.py"))
fr = importlib.util.module_from_spec(spec3)
spec3.loader.exec_module(fr)


def write(path, text, mode=0o644):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")
    try:
        os.chmod(str(path), mode)
    except OSError:
        pass


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def make_source(base):
    src = Path(base) / "source"
    rent = src / "rent-agent"
    rent.mkdir(parents=True, exist_ok=True)
    for rel in fi.ASSISTANT_FILES:
        shutil.copyfile(HERE / rel, rent / rel)
    manifest = ("FORMAT=1\nARCH=arm64\nNODE_VERSION=24.24.0\nDSH_VERSION=0.3.0-rc.2\n"
                "CODEX_CLI_VERSION=0.177.4\nCLAUDE_CLI_VERSION=2.1.347\nHAS_DSH_DESKTOP=1\n"
                "NPM_REGISTRY=https://registry.npmjs.org\nBUNDLE_ID=fixture-bundle-0001\n"
                "BUILT_AT=2026-12-20T00:00:00Z\n")
    payload_files = {
        "manifest.env": manifest,
        "npm-cache.tar.gz": "fixture npm cache",
        "node/node-v24.24.0-darwin-arm64.tar.gz": "fixture node tar",
        "node/SHASUMS256.txt": "fixture node shasums",
        "desktop/DSH-arm64.dmg": "fixture DSH dmg",
        "desktop/Codex-arm64.dmg": "fixture Codex dmg",
        "desktop/Claude-Desktop.dmg": "fixture Claude dmg",
        "fixture-extra.txt": "fixture extra",
    }
    sums = []
    for rel, content in payload_files.items():
        write(src / "payload" / rel, content)
        sums.append("%s  %s" % (hashlib.sha256(content.encode()).hexdigest(), rel))
    write(src / "payload" / "SHA256SUMS", "\n".join(sums) + "\n")
    write(src / "install-ai-tools.sh", "#!/bin/bash\n# fixture installer\n", 0o755)
    write(src / "install-antigravity.command", "#!/bin/bash\n# fixture antigravity\n", 0o755)
    write(src / "antigravity" / "Antigravity-IDE-arm64.dmg", "fixture ide dmg")
    write(src / "antigravity" / "Antigravity-Desktop-arm64.dmg", "fixture desktop dmg")
    console = src / "rent-agent" / "mac-console"
    write(console / "build-app.command", "#!/bin/bash\n# fixture build\n", 0o755)
    write(console / "install-console.command", "#!/bin/bash\n# fixture install\n", 0o755)
    write(console / "Info.plist", "<plist/>")
    write(console / "RentConsoleApp.swift", "// fixture\n")
    write(console / "ConsoleRuntime.swift", "// fixture\n")
    write(console / "ManagementViews.swift", "// fixture\n")
    write(console / "PrivilegedAuthorization.swift", "// fixture\n")
    write(console / "com.cathe.rentagent.console.plist", "<plist/>")
    return src


def installer_args(base, src, root=None, home=None, sock=None, extra=()):
    base = Path(base)
    root = root or (base / "Library" / "Application Support" / "RentAgent")
    home = home or (base / "Users" / "rent")
    sock = sock or (base / "run" / "factory-admin.sock")
    return ["--test-fixture", "--source", str(src), "--root", str(root), "--home", str(home),
            "--socket", str(sock), "--python", PY] + list(extra)


def run_installer(args):
    proc = subprocess.run([PY, "-B", str(INSTALLER)] + list(args), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180)
    lines = [x for x in proc.stdout.splitlines() if x.strip()]
    try:
        data = json.loads(lines[-1]) if lines else None
    except Exception:
        data = None
    return proc, data


def run_client(args, daemon_config=None):
    proc = subprocess.run([PY, "-B", str(CLIENT)] + list(args), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)
    lines = [x for x in proc.stdout.splitlines() if x.strip()]
    try:
        data = json.loads(lines[-1]) if lines else None
    except Exception:
        data = None
    return proc, data


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory(prefix="factory-root-inst-")
        self.base = Path(self.td.name)
        self.src = make_source(self.base)
        (self.base / "Users" / "rent").mkdir(parents=True, exist_ok=True)
        self.root = self.base / "Library" / "Application Support" / "RentAgent"

    def tearDown(self):
        self.td.cleanup()

    def test_plan_is_read_only_and_apply_installs_root_tree(self):
        args = installer_args(self.base, self.src)
        proc, plan = run_installer(args)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(plan["ok"] and plan["dryRun"] and plan["blockers"] == [])
        self.assertFalse(self.root.exists(), "plan must not write install root")
        self.assertEqual(plan["payloadFiles"], 8)
        proc, data = run_installer(args + ["--apply"])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(data["ok"] and data["passed"] and data["passed"] is True and data["dryRun"] is False, data)
        for rel in ("assistant/factory-reset.py", "assistant/factory-reinstall.py", "assistant/factory-credentials.py",
                    "assistant/tenant-cleanup.py",
                    "assistant/factory-admind.py", "assistant/factory-adminctl.py", "assistant/provision-detect.py",
                    "assistant/extension-baseline.py", "assistant/extension-layouts.catalog.json",
                    "assistant/factory-reset-policy.json", "assistant/FACTORY-ROOT-EXECUTOR.md",
                    "extensions/layout.json", "config/factory-admin.json", "python/bin/python3",
                    "offline-bundle/payload/manifest.env", "offline-bundle/payload/SHA256SUMS",
                    "offline-bundle/rent-agent/mac-console/Info.plist",
                    "offline-bundle/rent-agent/mac-console/ConsoleRuntime.swift",
                    "offline-bundle/rent-agent/mac-console/ManagementViews.swift",
                    "offline-bundle/antigravity/Antigravity-IDE-arm64.dmg",
                    "install-manifest.json", "bin/factory-adminctl",
                    "launchd/com.cathe.rentagent.factory-admin.plist"):
            self.assertTrue((self.root / rel).is_file(), "missing installed file " + rel)
        self.assertFalse((self.root / "offline-bundle" / "rent-agent" / "factory-reset.py").exists())
        self.assertTrue((self.root / "factory-state").is_dir() and (self.root / "factory-baseline").is_dir())

        cfg = json.loads((self.root / "config" / "factory-admin.json").read_text(encoding="utf-8"))
        self.assertEqual(cfg["tenantUid"], 501); self.assertEqual(cfg["tenantGid"], 20)
        self.assertEqual(cfg["home"], str(self.base / "Users" / "rent"))
        self.assertEqual(cfg["root"], str(self.root)); self.assertEqual(cfg["credentialStatusFile"], str(self.base / "Users" / "rent" / ".rent-agent" / "factory" / "credentials-status.json"))
        self.assertEqual(cfg["socket"], str(self.base / "run" / "factory-admin.sock"))
        self.assertEqual(cfg["planTtlSeconds"], 900)
        self.assertNotIn("token", json.dumps(cfg).lower()); self.assertNotIn("password", json.dumps(cfg).lower())
        manifest = json.loads((self.root / "install-manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["payloadSha256Sums"], sha(self.src / "payload" / "SHA256SUMS"))
        self.assertEqual(manifest["configSha256"], sha(self.root / "config" / "factory-admin.json"))
        for rel, meta in manifest["files"].items():
            self.assertEqual(sha(self.root / rel), meta["sha256"], "manifest hash mismatch " + rel)
        plist = (self.root / "launchd" / "com.cathe.rentagent.factory-admin.plist").read_text(encoding="utf-8")
        self.assertIn("com.cathe.rentagent.factory-admin", plist)
        self.assertIn(str(self.root / "assistant" / "factory-admind.py").replace("&", "&amp;"), plist) if "&" in str(self.root) else self.assertIn(str(self.root / "assistant" / "factory-admind.py"), plist)
        self.assertNotIn("planId", "".join(p.name for p in self.root.iterdir()))

    def test_upgrade_preserves_state_baseline_record_and_verified_layout(self):
        args = installer_args(self.base, self.src)
        proc, _ = run_installer(args + ["--apply"])
        self.assertEqual(proc.returncode, 0)
        write(self.root / "factory-state" / "audit" / "marker.txt", "keep-state")
        write(self.root / "factory-baseline" / "manifest.json", "keep-baseline")
        write(self.root / "managed-software.json", '{"keep":true}')
        custom_layout = json.dumps({"kind": "verified-fixture", "marker": True})
        write(self.root / "extensions" / "layout.json", custom_layout)
        proc, data = run_installer(args + ["--apply"])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(data["ok"], data)
        self.assertEqual((self.root / "factory-state" / "audit" / "marker.txt").read_text(), "keep-state")
        self.assertEqual((self.root / "factory-baseline" / "manifest.json").read_text(), "keep-baseline")
        self.assertEqual(json.loads((self.root / "managed-software.json").read_text()), {"keep": True})
        self.assertEqual((self.root / "extensions" / "layout.json").read_text(), custom_layout, "upgrade must not downgrade verified layout")
        self.assertTrue(data["backup"] and Path(data["backup"]).is_dir())

    def test_payload_hash_tamper_blocks_and_writes_nothing(self):
        write(self.src / "payload" / "npm-cache.tar.gz", "tampered after SHA256SUMS")
        proc, data = run_installer(installer_args(self.base, self.src) + ["--apply"])
        self.assertEqual(proc.returncode, 1)
        self.assertFalse(data["ok"])
        self.assertIn("payload-hash-mismatch:npm-cache.tar.gz", data["blockers"], data["blockers"])
        self.assertFalse(self.root.exists(), "blocked install must not write root")

    def test_missing_required_bundle_file_blocks(self):
        (self.src / "antigravity" / "Antigravity-Desktop-arm64.dmg").unlink()
        proc, data = run_installer(installer_args(self.base, self.src))
        self.assertEqual(proc.returncode, 1)
        self.assertIn("bundle-required-missing:antigravity/Antigravity-Desktop-arm64.dmg", data["blockers"])

    def test_bad_layout_and_missing_python_block(self):
        bad = self.base / "bad-layout.json"; bad.write_text("{not json", encoding="utf-8")
        proc, data = run_installer(installer_args(self.base, self.src, extra=["--layout", str(bad)]))
        self.assertEqual(proc.returncode, 1); self.assertIn("layout-file-missing-or-invalid", data["blockers"])
        if os.name == "nt":
            proc, data = run_installer(installer_args(self.base, self.src, extra=["--python", str(self.base / "no-python.exe")]))
            self.assertEqual(proc.returncode, 1)
            self.assertIn("PYTHON_RUNTIME_MISSING", data["blockers"])
            self.assertTrue(any("xcode-select" in w or "python.org" in w for w in data["warnings"]), data["warnings"])
        self.assertFalse(self.root.exists())

    def test_production_mode_refuses_non_mac_non_root_temp_root(self):
        proc, data = run_installer(["--source", str(self.src), "--root", str(self.root), "--home", str(self.base / "Users" / "rent"), "--apply"])
        self.assertEqual(proc.returncode, 1)
        self.assertFalse(data["ok"])
        if sys.platform != "darwin":
            self.assertIn("installer-production-only-supports-macos", data["blockers"])
        self.assertIn("production-root-must-be-/Library/Application Support/RentAgent", data["blockers"])
        self.assertFalse(self.root.exists())

    def test_source_symlink_rejected(self):
        if os.name == "nt":
            self.skipTest("creating symlinks requires privileges on this Windows host")
        link = self.src / "payload" / "fixture-extra.txt"
        link.unlink(); link.symlink_to(self.src / "payload" / "manifest.env")
        proc, data = run_installer(installer_args(self.base, self.src))
        self.assertEqual(proc.returncode, 1)
        self.assertTrue(any("not-regular" in b or "symlink" in b for b in data["blockers"]), data["blockers"])

    def test_apply_rejects_root_inside_home(self):
        # only test-mode guard is path relationship; production also refuses any non-default root
        proc, data = run_installer(installer_args(self.base, self.src, root=self.base / "Users" / "rent" / "factory-root"))
        self.assertEqual(proc.returncode, 1)
        self.assertIn("unsafe-root-home-relationship", data["blockers"])


class ServiceTests(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory(prefix="factory-root-svc-")
        self.base = Path(self.td.name)
        self.home = self.base / "Users" / "rent"; self.home.mkdir(parents=True)
        self.root = self.base / "Library" / "Application Support" / "RentAgent"
        for d in ("assistant", "offline-bundle", "extensions", "factory-state", "factory-baseline", "config"):
            (self.root / d).mkdir(parents=True, exist_ok=True)
        self.cfg_path = self.root / "config" / "factory-admin.json"
        self.config = {
            "schemaVersion": 1, "kind": ad.CONFIG_KIND, "root": str(self.root), "account": "rent",
            "tenantUid": 501, "tenantGid": 20, "home": str(self.home),
            "python": str(self.root / "python" / "bin" / "python3"),
            "assistantDir": str(self.root / "assistant"), "bundle": str(self.root / "offline-bundle"),
            "layout": str(self.root / "extensions" / "layout.json"), "policy": str(self.root / "assistant" / "factory-reset-policy.json"),
            "baselineStore": str(self.root / "factory-baseline"), "stateDir": str(self.root / "factory-state"),
            "reinstallHelper": str(self.root / "assistant" / "factory-reinstall.py"),
            "credentialsHelper": str(self.root / "assistant" / "factory-credentials.py"),
            "credentialStatusFile": str(self.home / ".rent-agent" / "factory" / "credentials-status.json"),
            "socket": str(self.base / "run" / "admin.sock"), "planTtlSeconds": 900, "maxPendingPlans": 8,
        }
        write(self.cfg_path, json.dumps(self.config, indent=2), 0o600)
        self.calls = []
        self.state = {"plan_counter": 0, "plan_id": PLAN_ID}

    def tearDown(self):
        self.td.cleanup()

    def fake_runner(self, argv, timeout):
        self.calls.append(list(argv))
        # argv ends with the fixed action; options are fixed config paths.
        action = None
        for a in ("plan", "apply", "resume", "finalize", "status"):
            if a in argv:
                action = a
        if action == "plan":
            self.state["plan_counter"] += 1
            self.state["plan_id"] = ("%064x" % self.state["plan_counter"])[-64:]
            payload = {"ok": True, "passed": True, "canApply": True, "dryRun": True, "planId": self.state["plan_id"],
                       "blockers": [], "stages": {}, "fullReprovision": True}
            return 0, json.dumps(payload) + "\n", ""
        if action == "apply":
            # create run state for later resume/finalize
            rd = self.root / "factory-state" / "runs" / RUN_ID
            rd.mkdir(parents=True, exist_ok=True)
            write(rd / "run.json", '{"status":"awaiting-configuration"}')
            payload = {"ok": True, "passed": False, "awaitingConfiguration": True, "runId": RUN_ID,
                       "credentialStatusFile": self.config["credentialStatusFile"], "blockers": []}
            return 0, json.dumps(payload) + "\n", ""
        return 0, json.dumps({"ok": True, "passed": True, "runId": RUN_ID, "stages": {}}) + "\n", ""

    def service(self, runner=None, now=None, test_mode=True):
        return ad.AdminService(self.config, test_mode=test_mode, runner=runner or self.fake_runner, now=now)

    def test_peer_auth_rejects_other_uids_and_never_runs(self):
        svc = self.service()
        for uid in (502, 1000, None):
            r = svc.handle({"action": "plan"}, uid)
            self.assertFalse(r["ok"]); self.assertEqual(r["error"]["code"], "UNAUTHORIZED_PEER"); self.assertEqual(r["exitCode"], 1)
        self.assertEqual(self.calls, [])
        r = svc.handle({"action": "plan"}, 501); self.assertTrue(r["ok"])
        r = svc.handle({"action": "plan"}, 0); self.assertTrue(r["ok"])

    def test_allowlist_rejects_injection_fields_and_never_echoes_secret_values(self):
        svc = self.service()
        bad = [
            {"action": "plan", "home": "/tmp/evil"}, {"action": "plan", "bundle": "/tmp/evil"},
            {"action": "plan", "command": "id"}, {"action": "plan", "argv": ["id"]},
            {"action": "plan", "token": SECRET}, {"action": "apply", "planId": PLAN_ID, "confirmFromZero": True, "credentialStatus": "/tmp/x"},
            {"action": "shell", "cmd": "id"}, {"action": "plan' ; id #"},
        ]
        for req in bad:
            r = svc.handle(req, 501)
            self.assertFalse(r["ok"], req)
            self.assertIn(r["error"]["code"], ("INVALID_FIELD", "UNKNOWN_ACTION"), r)
            self.assertNotIn(SECRET, json.dumps(r, ensure_ascii=False))
        self.assertEqual(self.calls, [], "invalid requests must not reach worker")
        audit_text = (self.root / "factory-state" / "audit" / "factory-admin.jsonl").read_text(encoding="utf-8")
        self.assertNotIn(SECRET, audit_text)
        self.assertNotIn("/tmp/evil", audit_text)

    def test_confirm_required_and_plan_format_validation(self):
        svc = self.service()
        r = svc.handle({"action": "apply", "planId": PLAN_ID, "confirmFromZero": False}, 501)
        self.assertEqual(r["error"]["code"], "CONFIRMATION_REQUIRED")
        r = svc.handle({"action": "apply", "planId": "../../etc", "confirmFromZero": True}, 501)
        self.assertEqual(r["error"]["code"], "INVALID_PLANID")
        r = svc.handle({"action": "resume", "runId": "../x", "confirmFromZero": True}, 501)
        self.assertEqual(r["error"]["code"], "INVALID_RUNID")
        r = svc.handle({"action": "apply", "planId": PLAN_ID, "confirmFromZero": True}, 501)
        self.assertEqual(r["error"]["code"], "PLAN_UNKNOWN")
        self.assertEqual(self.calls, [])

    def test_plan_ttl_one_time_replay_and_busy(self):
        clock = {"t": 1000000.0}
        svc = self.service(now=lambda: clock["t"])
        p = svc.handle({"action": "plan"}, 501)
        self.assertTrue(p["ok"]); pid = p["planId"]; self.assertRegex(pid, r"^[0-9a-f]{64}$")
        # apply without confirm rejected and plan stays usable
        r = svc.handle({"action": "apply", "planId": pid, "confirmFromZero": False}, 501)
        self.assertEqual(r["error"]["code"], "CONFIRMATION_REQUIRED")
        r = svc.handle({"action": "apply", "planId": pid, "confirmFromZero": True}, 501)
        self.assertTrue(r["ok"] and r["awaitingConfiguration"] and r["runId"] == RUN_ID, r)
        apply_calls = [c for c in self.calls if "apply" in c]
        self.assertEqual(len(apply_calls), 1)
        self.assertIn("--plan-id", apply_calls[0]); self.assertIn(pid, apply_calls[0])
        self.assertIn("--confirm-from-zero", apply_calls[0])
        self.assertIn(str(self.home), apply_calls[0]); self.assertIn(str(self.root / "offline-bundle"), apply_calls[0])
        # replay -> rejected, worker not called again
        r = svc.handle({"action": "apply", "planId": pid, "confirmFromZero": True}, 501)
        self.assertEqual(r["error"]["code"], "PLAN_ALREADY_USED"); self.assertEqual(r["exitCode"], 2)
        self.assertEqual(len([c for c in self.calls if "apply" in c]), 1)
        # expired plan
        p = svc.handle({"action": "plan"}, 501); pid2 = p["planId"]
        clock["t"] += 1000
        r = svc.handle({"action": "apply", "planId": pid2, "confirmFromZero": True}, 501)
        self.assertEqual(r["error"]["code"], "PLAN_EXPIRED"); self.assertEqual(r["exitCode"], 2)
        self.assertEqual(len([c for c in self.calls if "apply" in c]), 1)
        # replay after expiry still not allowed as used
        r = svc.handle({"action": "apply", "planId": pid2, "confirmFromZero": True}, 501)
        self.assertEqual(r["error"]["code"], "PLAN_EXPIRED")

    def test_busy_is_rejected_not_queued(self):
        started = threading.Event(); release = threading.Event()
        def slow(argv, timeout):
            if "apply" in argv:
                started.set(); release.wait(3)
                return 0, json.dumps({"ok": True, "passed": True, "runId": RUN_ID, "planId": PLAN_ID}) + "\n", ""
            n = len([c for c in self.calls if "plan" in c])
            return 0, json.dumps({"ok": True, "passed": True, "planId": ("%064x" % (n + 1))}) + "\n", ""
        svc = self.service(runner=slow)
        p = svc.handle({"action": "plan"}, 501); pid = p["planId"]
        out = {}
        t = threading.Thread(target=lambda: out.setdefault("r", svc.handle({"action": "apply", "planId": pid, "confirmFromZero": True}, 501)))
        t.start(); self.assertTrue(started.wait(2))
        r2 = svc.handle({"action": "plan"}, 501)  # plan allowed while mutating (read-only)
        self.assertTrue(r2["ok"])
        r3 = svc.handle({"action": "resume", "runId": RUN_ID, "confirmFromZero": True}, 501)
        self.assertEqual(r3["error"]["code"], "BUSY"); self.assertEqual(r3["exitCode"], 75)
        release.set(); t.join(3)
        self.assertTrue(out["r"]["ok"])

    def test_resume_finalize_require_existing_run_and_use_fixed_paths(self):
        svc = self.service()
        r = svc.handle({"action": "resume", "runId": RUN_ID, "confirmFromZero": True}, 501)
        self.assertEqual(r["error"]["code"], "RUN_UNKNOWN"); self.assertEqual(self.calls, [])
        rd = self.root / "factory-state" / "runs" / RUN_ID; rd.mkdir(parents=True, exist_ok=True)
        write(rd / "run.json", '{"status":"failed"}')
        r = svc.handle({"action": "resume", "runId": RUN_ID, "confirmFromZero": True}, 501)
        self.assertTrue(r["ok"], r)
        argv = self.calls[-1]
        self.assertIn("resume", argv)
        idx = argv.index("resume"); self.assertIn("--run-id", argv[idx:]); self.assertIn(RUN_ID, argv)
        self.assertIn("--state-dir", argv); self.assertIn(str(self.root / "factory-state"), argv)
        r = svc.handle({"action": "finalize", "runId": RUN_ID}, 501)
        self.assertTrue(r["ok"], r)
        argv = self.calls[-1]
        self.assertIn("finalize", argv); self.assertIn("--credential-status", argv)
        self.assertIn(self.config["credentialStatusFile"], argv)
        self.assertNotIn("--test-fixture", argv)

    def test_status_and_ping(self):
        svc = self.service()
        self.assertTrue(svc.handle({"action": "ping"}, 501)["ok"])
        self.assertTrue(svc.handle({"action": "status"}, 501)["ok"])
        self.assertTrue(svc.handle({"action": "status", "runId": RUN_ID}, 501)["ok"])
        # unknown field on status rejected
        self.assertEqual(svc.handle({"action": "status", "home": "/x"}, 501)["error"]["code"], "INVALID_FIELD")

    def test_error_payload_has_no_worker_stderr_or_secret(self):
        def noisy(argv, timeout):
            return 1, "not-json token=%s\n" % SECRET, "stderr token=%s" % SECRET
        svc = self.service(runner=noisy)
        r = svc.handle({"action": "plan"}, 501)
        self.assertFalse(r["ok"]); self.assertEqual(r["error"]["code"], "WORKER_NO_JSON")
        self.assertNotIn(SECRET, json.dumps(r)); self.assertNotIn("not-json", json.dumps(r))
        self.assertEqual([p.name for p in (self.root / "factory-state" / "audit").iterdir()], ["factory-admin.jsonl"])
        self.assertNotIn(SECRET, (self.root / "factory-state" / "audit" / "factory-admin.jsonl").read_text())


class ClientStdioTests(unittest.TestCase):
    """End-to-end client -> daemon stdio -> fake root-owned factory-reset.py (fixed argv)."""

    def setUp(self):
        self.td = tempfile.TemporaryDirectory(prefix="factory-root-cli-")
        self.base = Path(self.td.name)
        self.root = self.base / "root"; self.home = self.base / "Users" / "rent"; self.home.mkdir(parents=True)
        self.assistant = self.root / "assistant"; self.assistant.mkdir(parents=True)
        self.state = self.root / "factory-state"; self.state.mkdir(parents=True)
        self.log = self.base / "fake-calls.jsonl"
        self.counter = self.base / "counter.txt"; self.counter.write_text("0", encoding="utf-8")
        fake = self.assistant / "factory-reset.py"
        fake.write_text(r'''#!/usr/bin/env python3
import json, os, sys, time
from pathlib import Path
args = sys.argv[1:]
action = next((a for a in ("plan", "apply", "resume", "finalize", "status") if a in args), args[-1] if args else "")
log = Path(os.environ.get("FAKE_LOG", ""))
# test runner sets env? no; use sibling path derived from script
log = Path(__file__).with_name("fake-calls.jsonl")
with open(str(log), "a", encoding="utf-8") as f:
    f.write(json.dumps(args) + "\n")
cnt = Path(__file__).with_name("counter.txt")
n = int(cnt.read_text()) + 1
cnt.write_text(str(n))
if action == "plan":
    pid = ("%064x" % n)
    print(json.dumps({"ok": True, "passed": True, "canApply": True, "planId": pid, "blockers": []}))
elif action == "apply":
    run = "20261220T130000Z-deadbeef"
    rd = Path(args[args.index("--state-dir") + 1]) / "runs" / run
    rd.mkdir(parents=True, exist_ok=True)
    (rd / "run.json").write_text("{}")
    print(json.dumps({"ok": True, "passed": False, "awaitingConfiguration": True, "runId": run, "credentialStatusFile": args[args.index("--credential-status") + 1]}))
elif action == "status":
    print(json.dumps({"ok": True, "passed": True, "status": "ok"}))
else:
    print(json.dumps({"ok": True, "passed": True, "runId": "20261220T130000Z-deadbeef"}))
''', encoding="utf-8")
        shutil.copyfile(HERE / "factory-admind.py", self.assistant / "factory-admind.py")
        # counter/log paths next to fake script:
        (self.assistant / "fake-calls.jsonl").write_text("", encoding="utf-8")
        (self.assistant / "counter.txt").write_text("0", encoding="utf-8")
        self.config = {
            "schemaVersion": 1, "kind": ad.CONFIG_KIND, "root": str(self.root), "account": "rent",
            "tenantUid": 501, "tenantGid": 20, "home": str(self.home), "python": PY,
            "assistantDir": str(self.assistant), "bundle": str(self.root / "offline-bundle"),
            "layout": str(self.root / "layout.json"), "policy": str(self.assistant / "policy.json"),
            "baselineStore": str(self.root / "factory-baseline"), "stateDir": str(self.state),
            "reinstallHelper": str(self.assistant / "factory-reinstall.py"),
            "credentialsHelper": str(self.assistant / "factory-credentials.py"),
            "credentialStatusFile": str(self.home / ".rent-agent" / "factory" / "credentials-status.json"),
            "socket": str(self.base / "run" / "admin.sock"), "planTtlSeconds": 900, "maxPendingPlans": 8,
        }
        write(self.root / "config.json", json.dumps(self.config), 0o600)

    def tearDown(self):
        self.td.cleanup()

    def ctl(self, *args, peer=501):
        return run_client([*args, "--test-fixture", "--daemon-script", str(self.assistant / "factory-admind.py"),
                           "--daemon-config", str(self.root / "config.json"), "--peer-uid", str(peer)])

    def calls(self):
        return [json.loads(x) for x in (self.assistant / "fake-calls.jsonl").read_text(encoding="utf-8").splitlines() if x.strip()]

    def test_cli_plan_apply_replay_finalize_and_fixed_argv(self):
        proc, plan = self.ctl("plan")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(plan["ok"]); pid = plan["planId"]; self.assertRegex(pid, r"^[0-9a-f]{64}$")
        c = self.calls()[-1]
        self.assertEqual(c[0], "--home"); self.assertIn("plan", c)
        self.assertIn("--home", c); self.assertIn(str(self.home), c)
        self.assertIn("--bundle", c); self.assertIn(str(self.root / "offline-bundle"), c)
        self.assertIn("--account", c); self.assertIn("rent", c)
        self.assertNotIn("--test-fixture", c)
        proc, r = self.ctl("apply", "--plan-id", pid, "--confirm-from-zero")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(r["ok"] and r["awaitingConfiguration"] and r["runId"] == RUN_ID, r)
        c = self.calls()[-1]
        self.assertIn("apply", c); self.assertIn("--plan-id", c); self.assertIn(pid, c); self.assertIn("--confirm-from-zero", c)
        proc, r2 = self.ctl("apply", "--plan-id", pid, "--confirm-from-zero")
        self.assertEqual(proc.returncode, 2); self.assertEqual(r2["error"]["code"], "PLAN_ALREADY_USED")
        self.assertEqual(len([x for x in self.calls() if "apply" in x]), 1, "replay must not run worker")
        proc, r = self.ctl("finalize", "--run-id", RUN_ID)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        c = self.calls()[-1]; self.assertIn("finalize", c)
        self.assertEqual(c[c.index("--credential-status") + 1], self.config["credentialStatusFile"])

    def test_cli_unauthorized_peer_invalid_args_and_no_secret_fields(self):
        proc, r = self.ctl("plan", peer=502)
        self.assertEqual(proc.returncode, 1); self.assertEqual(r["error"]["code"], "UNAUTHORIZED_PEER")
        self.assertEqual(self.calls(), [])
        proc, r = self.ctl("apply", "--plan-id", PLAN_ID)
        self.assertEqual(proc.returncode, 2); self.assertEqual(r["error"]["code"], "CONFIRMATION_REQUIRED")
        self.assertEqual(self.calls(), [], "missing confirm must not run worker")
        proc, r = self.ctl("apply", "--plan-id", "../../evil", "--confirm-from-zero")
        self.assertEqual(proc.returncode, 2); self.assertEqual(r["error"]["code"], "USAGE")
        self.assertEqual(self.calls(), [])
        # client has no token/password option
        proc, r = run_client(["plan", "--test-fixture", "--daemon-script", str(self.assistant / "factory-admind.py"),
                              "--daemon-config", str(self.root / "config.json"), "--peer-uid", "501", "--token", SECRET])
        self.assertNotEqual(proc.returncode, 0)

    def test_client_production_daemon_unavailable_is_failure_json(self):
        # Production client tries /var/run socket; on this Windows host it is unavailable -> fail-closed JSON.
        proc, r = run_client(["plan"])
        self.assertNotEqual(proc.returncode, 0)
        self.assertIsInstance(r, dict); self.assertFalse(r["ok"])
        self.assertEqual(r["error"]["code"], "DAEMON_UNAVAILABLE")

    def test_repo_ships_every_runtime_dependency_and_console_source(self):
        # Regression: PR #226 copied the helpers into git but omitted tenant-cleanup.py,
        # which factory-reset.py imports at startup, and the two newer Swift files
        # required by build-app.command. A test run from the development bundle could
        # mask the omission; these assertions must pass from a clean git checkout.
        for rel in fi.ASSISTANT_FILES:
            self.assertTrue((HERE / rel).is_file(), "repo missing assistant runtime dependency: " + rel)
        self.assertIn("tenant-cleanup.py", fi.ASSISTANT_FILES)
        for rel in ("RentConsoleApp.swift", "ConsoleRuntime.swift", "ManagementViews.swift"):
            self.assertIn("rent-agent/mac-console/" + rel, fi.BUNDLE_REQUIRED, "installer bundle check omits GUI source " + rel)
            self.assertTrue((HERE / "mac-console" / rel).is_file(), "repo missing GUI source " + rel)


class AuthorizationFixesTests(unittest.TestCase):
    def test_hardcoded_doc_blockers_removed_real_checks_present(self):
        src = (HERE / "factory-reset.py").read_text(encoding="utf-8")
        for code in ("process-quiescence-stop-apps-browsers-tenants-not-implemented",
                     "full-disk-access-and-tcc-not-verified",
                     "keychain-service-logout-not-implemented",
                     "shared-temp-trash-and-external-volume-cleanup-not-implemented",
                     "in-place-home-wipe-not-equivalent-to-account-rebuild",
                     "credential-finalize-root-trust-not-implemented"):
            self.assertNotIn(code, src, "hardcoded blocker must be removed: " + code)
        for fn in ("def select_quiesce_targets", "def quiesce_tenant_processes", "def tcc_fda_probe",
                   "def cleanup_outside_home", "PREFLIGHT_FAILED", "wipePreflight"):
            self.assertIn(fn, src)
        self.assertIn("credential-status-not-tenant-owned", src)
        self.assertIn("rent-agent-env-not-tenant-owned", src)
        daemon = (HERE / "factory-admind.py").read_text(encoding="utf-8")
        self.assertIn("CREDENTIAL_STATUS_UNTRUSTED", daemon)
        inst = (HERE / "factory-install.py").read_text(encoding="utf-8")
        for token in ("--admin-authorized", "--bridge", "--assistant-source", "adminAuthorized", "runtime_layout"):
            self.assertIn(token, inst)

    def test_quiesce_selection_protects_assistant_and_root(self):
        ps = "\n".join([
            "    0     1 /sbin/launchd",
            "    0   222 /usr/bin/osascript -e foo",
            "  501   100 /usr/bin/osascript -e do shell script",
            "  501   101 /Applications/CATHE RENTAL.app/Contents/MacOS/RentConsole",
            "  501   102 /System/Library/CoreServices/Finder.app/Contents/MacOS/Finder",
            "  501   103 /Applications/Safari.app/Contents/MacOS/Safari",
            "  501   104 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "  501   105 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness",
            "  501   106 /Users/rent/.dsh/dsh-runtimes/dsh-primary-runtime/node /Users/rent/x.js",
            "  501   107 /Applications/Claude.app/Contents/MacOS/Claude",
            "  501   108 /Library/Application Support/RentAgent/bin/factory-adminctl plan",
            "  501   109 /bin/bash /Users/rent/.rent-agent/rent-agent.sh",
            "  777   110 /Applications/Safari.app/Contents/MacOS/Safari-other-user",
        ])
        targets = fr.select_quiesce_targets(ps, 501)
        pids = {t["pid"] for t in targets}
        self.assertTrue({103, 104, 105, 106, 107}.issubset(pids), targets)
        self.assertFalse({1, 100, 101, 102, 108, 109, 110} & pids, targets)

    def test_tcc_probe_actually_creates_deletes_probe(self):
        td = tempfile.TemporaryDirectory(prefix="factory-auth-tcc-"); self.addCleanup(td.cleanup)
        home = Path(td.name) / "Users" / "rent"
        write(home / "Library" / "Containers" / "com.apple.Safari" / "Data" / "Library" / "Cookies" / "Cookies.binarycookies", "not-read")
        write(home / "Library" / "Safari" / "History.db", "x")
        write(home / "Library" / "Preferences" / "a.plist", "x")
        write(home / "Library" / "Keychains" / "login.keychain-db", "x")
        r = fr.tcc_fda_probe({"testFixture": False, "home": str(home)})
        self.assertTrue(r["ok"], r)
        self.assertGreaterEqual(r["probes"], 4, r)
        leftovers = list(home.rglob(".rent-agent-tcc-probe-*"))
        self.assertEqual(leftovers, [], leftovers)

    def test_outside_cleanup_removes_shared_tmp_but_not_home(self):
        td = tempfile.TemporaryDirectory(prefix="factory-auth-out-"); self.addCleanup(td.cleanup)
        base = Path(td.name); home = base / "Users" / "rent"
        write(home / "Documents" / "keep.txt", "home-data")
        write(base / "Users" / "Shared" / "old-leftover.txt", "x")
        write(base / "tmp" / "old-temp-dir" / "f", "x")
        r = fr.cleanup_outside_home({"testFixture": True, "home": str(home), "systemPrefix": str(base)})
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["errors"], [])
        self.assertFalse((base / "Users" / "Shared" / "old-leftover.txt").exists())
        self.assertFalse((base / "tmp" / "old-temp-dir").exists())
        self.assertEqual((home / "Documents" / "keep.txt").read_text(), "home-data")

    def test_installer_bridge_mode_exits_zero_with_failure_json(self):
        td = tempfile.TemporaryDirectory(prefix="factory-auth-bridge-"); self.addCleanup(td.cleanup)
        base = Path(td.name); src = make_source(base); (base / "Users" / "rent").mkdir(parents=True)
        (src / "payload" / "npm-cache.tar.gz").write_text("tampered", encoding="utf-8")
        proc, data = run_installer(installer_args(base, src, extra=["--bridge"]) + ["--apply"])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(data["ok"] is False and data["exitCode"] == 1, data)
        self.assertIn("payload-hash-mismatch:npm-cache.tar.gz", data["blockers"])
        self.assertFalse((base / "Library" / "Application Support" / "RentAgent").exists())

    def test_admin_authorized_flag_nonroot_is_rejected(self):
        td = tempfile.TemporaryDirectory(prefix="factory-auth-flag-"); self.addCleanup(td.cleanup)
        base = Path(td.name); src = make_source(base); (base / "Users" / "rent").mkdir(parents=True)
        if os.name != "nt" and hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("running as root")
        proc, data = run_installer(["--source", str(src), "--root", str(base / "Library" / "Application Support" / "RentAgent"),
                                    "--home", str(base / "Users" / "rent"), "--apply", "--admin-authorized"])
        self.assertEqual(proc.returncode, 1)
        self.assertIn("ADMIN_AUTHORIZATION_REQUIRED", data["blockers"], data["blockers"])

    def test_installer_fixture_manifest_records_authorization_audit(self):
        td = tempfile.TemporaryDirectory(prefix="factory-auth-audit-"); self.addCleanup(td.cleanup)
        base = Path(td.name); src = make_source(base); (base / "Users" / "rent").mkdir(parents=True)
        proc, data = run_installer(installer_args(base, src) + ["--apply"])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        root = base / "Library" / "Application Support" / "RentAgent"
        manifest = json.loads((root / "install-manifest.json").read_text(encoding="utf-8"))
        self.assertIn("adminAuthorized", manifest)
        self.assertIn("runtimeLayout", manifest)
        audit = (root / "factory-state" / "audit" / "factory-install.jsonl").read_text(encoding="utf-8").splitlines()
        event = json.loads(audit[-1])
        self.assertEqual(event["event"], "factory.install.completed")
        for key in ("ts", "installerVersion", "euid", "adminAuthorized", "source", "assistantSource",
                    "sourceDigest", "payloadSha256Sums", "configSha256", "filesInstalled"):
            self.assertIn(key, event)
        self.assertNotIn("token", json.dumps(event).lower()); self.assertNotIn("password", json.dumps(event).lower())


if __name__ == "__main__":
    unittest.main(verbosity=2)
