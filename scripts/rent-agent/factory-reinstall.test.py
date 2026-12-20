#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Isolated tests for factory-reinstall.py (stdlib unittest; no real Mac changes).

Run:
    python factory-reinstall.test.py -v
    python factory-reinstall.test.py FactoryReinstallTests.test_apply_all_reinstalls_in_order_and_verifies

Everything happens in a temporary directory with a FakeSystem that records commands and
simulates the effect of the bundled installers.  No real installer, codesign, launchctl,
osascript, registry or credential is touched.  Create/delete only inside tempfile dirs.
"""

import hashlib
import importlib.util
import io
import json
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
MODULE_PATH = HERE / "factory-reinstall.py"
# Deployment bundle keeps installers one level above rent-agent/; the git
# checkout keeps them side-by-side under scripts/rent-agent/. Pick whichever
# contains the real installer so the read-only consistency test works in both.
REAL_BUNDLE = HERE if (HERE / "install-ai-tools.sh").is_file() else HERE.parent


def _load_module():
    spec = importlib.util.spec_from_file_location("factory_reinstall", str(MODULE_PATH))
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


fr = _load_module()

VERSIONS = {
    "dsh": "0.3.0-rc.2",
    "codex": "0.177.4",
    "claude": "2.1.347",
    "node": "24.24.0",
}

AI_APP_DEFS = {
    "dsh": ("DeepSeek Harness.app", "NAN929V4UM", "ai.deepseek.fixture", "DeepSeek Harness"),
    "codex": ("ChatGPT.app", "2DC432GLL2", "com.openai.fixture", "ChatGPT"),
    "claude": ("Claude.app", "Q6L2SF6YDW", "com.anthropic.fixture", "Claude"),
}
ANTI_APP_DEFS = [
    ("Antigravity IDE.app", "EQHXZ8M8AV", "com.google.antigravity.ide.fixture", "Antigravity IDE"),
    ("Antigravity.app", "EQHXZ8M8AV", "com.google.antigravity.fixture", "Antigravity"),
]
CONSOLE_DEF = ("CATHE RENTAL.app", None, "com.cathe.rentagent.console", "RentConsole")


def sha256_text(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def write_file(path, data, mode=None):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(data, bytes):
        path.write_bytes(data)
    else:
        path.write_text(data, encoding="utf-8", newline="\n")
    if mode is not None and os.name != "nt":
        os.chmod(path, mode)
    return path


def snapshot_tree(root):
    """Map relative path -> sha256/content marker for every file and directory."""
    root = Path(root)
    snap = {}
    for p in sorted(root.rglob("*")):
        rel = str(p.relative_to(root))
        if p.is_dir():
            snap[rel] = "DIR"
        else:
            try:
                snap[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
            except OSError:
                snap[rel] = "UNREADABLE"
    return snap


class Fixture:
    """A small fake deployment package plus tenant HOME/Applications/usr-local tree."""

    def __init__(self, root):
        self.root = Path(root)
        self.home = self.root / "home" / "rent"
        self.apps = self.root / "Applications"
        self.sroot = self.root / "usr" / "local" / "lib" / "rent-agent-ai-tools"
        self.sbin = self.root / "usr" / "local" / "bin"
        self.bundle_dir = self.root / "bundle"
        self.payload = self.bundle_dir / "payload"
        self.console_dir = self.bundle_dir / "rent-agent" / "mac-console"
        self.launch_agents = self.home / "Library" / "LaunchAgents"
        self.install_record = self.root / "Library" / "Application Support" / "RentAgent" / "managed-software.json"
        for d in (self.home, self.apps, self.sbin, self.launch_agents,
                  self.payload / "desktop", self.payload / "node",
                  self.bundle_dir / "antigravity", self.console_dir):
            d.mkdir(parents=True, exist_ok=True)

        manifest = (
            "FORMAT=1\n"
            "ARCH=arm64\n"
            "NODE_VERSION=%s\n"
            "DSH_VERSION=%s\n"
            "CODEX_CLI_VERSION=%s\n"
            "CLAUDE_CLI_VERSION=%s\n"
            "HAS_DSH_DESKTOP=1\n"
            "NPM_REGISTRY=https://registry.npmjs.org\n"
            "BUNDLE_ID=fixture-bundle-0001\n"
            "BUILT_AT=2026-12-20T00:00:00Z\n"
        ) % (VERSIONS["node"], VERSIONS["dsh"], VERSIONS["codex"], VERSIONS["claude"])
        payload_files = {
            "manifest.env": manifest,
            "npm-cache.tar.gz": "fixture npm cache",
            "node/node-v24.24.0-darwin-arm64.tar.gz": "fixture node tar",
            "node/SHASUMS256.txt": "fixture node shasums",
            "desktop/DSH-arm64.dmg": "fixture DSH dmg",
            "desktop/Codex-arm64.dmg": "fixture Codex dmg",
            "desktop/Claude-Desktop.dmg": "fixture Claude dmg",
        }
        sums = []
        for rel, content in payload_files.items():
            write_file(self.payload / rel, content)
            sums.append("%s  %s" % (sha256_text(content), rel))
        write_file(self.payload / "SHA256SUMS", "\n".join(sums) + "\n")

        for item in fr.ANTIGRAVITY:
            write_file(self.bundle_dir / item["dmg"], "fixture " + item["artifact"])

        write_file(self.bundle_dir / "install-ai-tools.sh", "#!/bin/bash\n# fixture installer - never executed for real\n")
        write_file(self.bundle_dir / "install-antigravity.command", "#!/bin/bash\n# fixture antigravity installer\n")

        info = {
            "CFBundleIdentifier": "com.cathe.rentagent.console",
            "CFBundleExecutable": "RentConsole",
            "CFBundleShortVersionString": "0.2.0",
            "CFBundleName": "CATHE RENTAL",
        }
        write_file(self.console_dir / "Info.plist", plistlib.dumps(info))
        for name in ("build-app.command", "install-console.command", "RentConsoleApp.swift",
                     "com.cathe.rentagent.console.plist"):
            write_file(self.console_dir / name, "fixture %s\n" % name)

    def paths(self):
        return fr.Paths(
            bundle=self.bundle_dir,
            home=self.home,
            apps_dir=self.apps,
            system_root=self.sroot,
            system_bin=self.sbin,
            state_dir=self.home / ".rent-agent",
            launch_agents_dir=self.launch_agents,
            state_file=self.home / ".rent-agent" / "factory-reinstall-state.json",
            console_dir=self.console_dir,
            install_record=self.install_record,
        )


class FakeSystem(fr.RealSystem):
    """Simulated macOS: real files under the fixture, scripted process results."""

    enforce_trust = False

    def __init__(self, fx):
        super().__init__(home=fx.home, platform_name="Darwin", arch="arm64", uid=501, euid=501)
        self.fx = fx
        self.events = []          # ("admin"|"admin-helper"|"exec", argv, env-or-None)
        self.admin_rc = 0
        self.fail_map = {}        # substring -> rc
        self.raise_map = {}       # substring -> exception text
        self.loaded_labels = set()
        self.processes = set()
        self.versions = {
            "dsh": VERSIONS["dsh"],
            "codex": "codex-cli " + VERSIONS["codex"],
            "claude": VERSIONS["claude"] + " (Claude Code)",
        }
        self.swiftc = None
        self.antigravity_hashes = {}
        self.noisy_output = ""
        self.bundle_trust_result = None
        self.helper_trust_result = None
        self.record_trust_result = None
        self.tenant_owner = None
        self.bundle = fr.load_bundle(self, fx.bundle_dir)

    def home_owner(self, home_path):
        if self.tenant_owner is not None:
            return self.tenant_owner
        return super().home_owner(home_path)

    # --- trust hooks (tests can turn enforce_trust on and inject failures) ---
    def bundle_trust(self, bundle_root):
        if self.bundle_trust_result is not None:
            return dict(self.bundle_trust_result)
        return {"ok": True, "skipped": False, "errors": [], "filesChecked": 0}

    def admin_helper_trust(self, helper, sha256_expected=None):
        if self.helper_trust_result is not None:
            return dict(self.helper_trust_result)
        if not helper:
            return {"ok": False, "errors": ["trusted-admin-helper-not-provided"], "sha256": None}
        if self.is_executable(helper):
            return {"ok": True, "errors": [], "sha256": None}
        return {"ok": False, "errors": ["admin-helper-missing:%s" % helper], "sha256": None}

    def install_record_trust(self, record_path):
        if self.record_trust_result is not None:
            return dict(self.record_trust_result)
        return {"ok": True, "skipped": False, "present": os.path.lexists(str(record_path)), "errors": []}

    def write_install_record(self, record_path, payload_bytes):
        p = Path(record_path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(payload_bytes)
        return True, None

    # --- fake probes ---
    def reset_events(self):
        self.events = []

    def sha256(self, p):
        p = str(p)
        for item in fr.ANTIGRAVITY:
            if p == str(self.fx.bundle_dir / item["dmg"]):
                return self.antigravity_hashes.get(item["dmg"], item["sha256"])
        return super().sha256(p)

    def which(self, name):
        if name == "swiftc":
            return self.swiftc
        return super().which(name)

    def codesign_info(self, app_path):
        app = Path(app_path)
        out = {"available": True, "valid": False, "teamId": None, "identifier": None,
               "signature": None, "error": None}
        plist = self.read_plist(app / "Contents" / "Info.plist") if self.is_file(app / "Contents" / "Info.plist") else None
        if not isinstance(plist, dict):
            out["error"] = "fixture: info plist missing"
            return out
        exe = plist.get("CFBundleExecutable")
        valid = bool(exe and self.is_file(app / "Contents" / "MacOS" / exe)
                     and self.is_file(app / "Contents" / "_CodeSignature" / "CodeResources"))
        team = None
        team_file = app / "Contents" / "_TeamIdentifier"
        if self.is_file(team_file):
            team = (self.read_text(team_file) or "").strip() or None
        out.update({
            "valid": valid,
            "teamId": team,
            "identifier": plist.get("CFBundleIdentifier"),
            "signature": "developer-id" if team else "adhoc",
            "error": None if valid else "fixture: signature invalid",
        })
        return out

    def launchctl_loaded(self, label):
        return label in self.loaded_labels

    def process_running(self, pattern):
        return fr.CONSOLE_EXE in pattern and fr.CONSOLE_EXE in self.processes

    # --- fake command execution ---
    def run(self, argv, env=None, cwd=None, timeout=None, input_text=None, run_as=None):
        cargv = [str(a) for a in argv]
        if "--version" in cargv:
            name = Path(cargv[0]).name
            if name in self.versions:
                return fr.RunResult(cargv, 0, self.versions[name], "", 1)
            return fr.RunResult(cargv, 127, "", "fixture: version not configured", 1)
        if run_as:
            self.events.append(("exec-as-tenant", cargv, dict(env or {}), dict(run_as)))
        else:
            self.events.append(("exec", cargv, dict(env or {})))
        joined = " ".join(cargv)
        for needle, msg in self.raise_map.items():
            if needle in joined:
                raise RuntimeError(msg)
        for needle, rc in self.fail_map.items():
            if needle in joined:
                err = self.noisy_output or ("injected failure for " + needle)
                return fr.RunResult(cargv, rc, self.noisy_output, err, 2)
        script = cargv[1] if len(cargv) > 1 else ""
        if script.endswith("install-ai-tools.sh"):
            sel = cargv[cargv.index("--select") + 1].split(",") if "--select" in cargv else []
            if "--cli-only" in cargv:
                self.install_cli(sel)
            if "--desktop-only" in cargv:
                self.install_desktop(sel)
        elif script.endswith("install-antigravity.command"):
            self.install_antigravity()
        elif script.endswith("build-app.command"):
            self.build_console()
        elif script.endswith("install-console.command"):
            self.install_console()
        return fr.RunResult(cargv, 0, "", self.noisy_output, 3)

    def admin_run(self, argv, env=None, timeout=300):
        cargv = [str(a) for a in argv]
        if self.admin_helper:
            self.events.append(("admin-helper", [self.admin_helper] + cargv, None))
        else:
            self.events.append(("admin", cargv, None))
        if self.admin_rc != 0:
            return fr.RunResult(cargv, self.admin_rc, "", "User canceled. (-128)", 1)
        if cargv[:3] == ["/bin/rm", "-rf", "--"]:
            for raw in cargv[3:]:
                p = Path(raw)
                if p.is_dir() and not p.is_symlink():
                    shutil.rmtree(p)
                elif p.exists() or p.is_symlink():
                    p.unlink()
        return fr.RunResult(cargv, 0, "", "", 1)

    # --- simulated installer effects ---
    def _write_app_at(self, base_dir, name, team, bundle_id, exe, version="1.0"):
        app = Path(base_dir) / name
        (app / "Contents" / "MacOS").mkdir(parents=True, exist_ok=True)
        (app / "Contents" / "_CodeSignature").mkdir(parents=True, exist_ok=True)
        plist = {
            "CFBundleIdentifier": bundle_id,
            "CFBundleExecutable": exe,
            "CFBundleShortVersionString": version,
            "CFBundleName": name,
        }
        (app / "Contents" / "Info.plist").write_bytes(plistlib.dumps(plist))
        exe_path = app / "Contents" / "MacOS" / exe
        exe_path.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        (app / "Contents" / "_CodeSignature" / "CodeResources").write_text("fixture", encoding="utf-8")
        if team:
            write_file(app / "Contents" / "_TeamIdentifier", team)
        return app

    def write_app(self, name, team, bundle_id, exe, version="1.0"):
        return self._write_app_at(self.fx.apps, name, team, bundle_id, exe, version)

    def install_cli(self, families):
        share = self.fx.sroot / "share" / "rent-agent-ai-tools" / "node" / "bin"
        share.mkdir(parents=True, exist_ok=True)
        for name in families:
            if name not in fr.AI_FAMILIES:
                continue
            target = self.fx.sroot / "bin" / name
            write_file(target, "#!/bin/sh\n# fixture managed target\nexit 0\n", 0o755)
            wrapper = (
                "#!/bin/sh\n"
                "# rent-agent-managed-cli\n"
                'export PATH=%s/share/rent-agent-ai-tools/node/bin:"$PATH"\n'
                'exec %s/bin/%s "$@"\n' % (self.fx.sroot, self.fx.sroot, name)
            )
            write_file(self.fx.sbin / name, wrapper, 0o755)

    def install_desktop(self, families):
        for fam in families:
            if fam in AI_APP_DEFS:
                self.write_app(*AI_APP_DEFS[fam])

    def install_antigravity(self):
        for name, team, bid, exe in ANTI_APP_DEFS:
            self.write_app(name, team, bid, exe)

    def build_console(self):
        self._write_app_at(self.fx.console_dir, *CONSOLE_DEF, version="0.2.0")

    def install_console(self):
        self.write_app(*CONSOLE_DEF, version="0.2.0")
        write_file(self.fx.launch_agents / (fr.CONSOLE_LABEL + ".plist"), "<plist version=\"1.0\"><dict/></plist>")
        self.loaded_labels.add(fr.CONSOLE_LABEL)
        self.processes.add(fr.CONSOLE_EXE)

    def install_full_managed(self):
        self.install_cli(list(fr.AI_FAMILIES))
        self.install_desktop(list(fr.AI_FAMILIES))
        self.install_antigravity()
        self.install_console()
        self._write_seed_record()
        self.reset_events()

    def _write_seed_record(self):
        inv = fr.build_inventory(self, self.fx.paths(), self.bundle, list(fr.FAMILIES), adopt_verified=True)
        rec = fr.build_install_record(self, self.fx.paths(), self.bundle, inv, run_id="fixture-seed")
        self.write_install_record(self.fx.install_record,
                                  (json.dumps(rec, ensure_ascii=False, indent=1) + "\n").encode("utf-8"))


class FactoryReinstallTests(unittest.TestCase):
    maxDiff = None

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="factory-reinstall-test-")
        self.root = Path(self.tmp)
        self.fx = Fixture(self.root / "fx")
        self.fake = FakeSystem(self.fx)
        self.bundle = fr.load_bundle(self.fake, self.fx.bundle_dir)
        self.assertEqual(self.bundle.errors, [])
        self.assertEqual(self.bundle.missing_files, [])
        self.sel4 = ["dsh", "codex", "claude", "antigravity"]

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    # --- helpers ---
    def inventory(self, select=None):
        return fr.build_inventory(self.fake, self.fx.paths(), self.bundle, select or fr.FAMILIES)

    def apply(self, **kw):
        select = kw.pop("select", self.sel4)
        kw.setdefault("run_id", "run-test")
        return fr.run_apply(self.fake, self.fx.paths(), self.bundle, select=select, **kw)

    def cli(self, argv, system=None):
        out, err = io.StringIO(), io.StringIO()
        rc = fr.main(argv, system=system or self.fake, stdout=out, stderr=err)
        text = out.getvalue()
        lines = [ln for ln in text.splitlines() if ln.strip()]
        data = json.loads(lines[-1]) if lines else None
        return rc, data, err.getvalue(), text

    def base_args(self):
        return [
            "--bundle", str(self.fx.bundle_dir),
            "--home", str(self.fx.home),
            "--apps-dir", str(self.fx.apps),
            "--system-root", str(self.fx.sroot),
            "--system-bin", str(self.fx.sbin),
            "--install-record", str(self.fx.install_record),
            "--state-file", str(self.fx.home / ".rent-agent" / "factory-reinstall-state.json"),
        ]

    def sentinel_files(self):
        files = {
            self.fx.home / ".rent-agent" / "rent-agent.env": "RENT_DEVICE_ID=fixture-device\nRENT_DEVICE_TOKEN=SENTINEL-DO-NOT-TOUCH\n",
            self.fx.home / ".rent-agent" / "extension-baseline.json": '{"manifest":"SENTINEL-BASELINE"}\n',
            self.fx.home / ".codex" / "config.toml": 'model = "sentinel"\n',
            self.fx.home / ".claude" / "settings.json": '{"theme":"sentinel"}\n',
            self.fx.home / ".agents" / "skills" / "mine" / "SKILL.md": "sentinel skill\n",
        }
        for path, content in files.items():
            write_file(path, content)
        return {str(p): p.read_bytes() for p in files}

    def assert_sentinels(self, before):
        for path, content in before.items():
            self.assertTrue(Path(path).is_file(), "sentinel disappeared: %s" % path)
            self.assertEqual(Path(path).read_bytes(), content, "sentinel changed: %s" % path)

    # --- inspect ---
    def test_inspect_empty_machine_is_read_only_and_missing(self):
        rc, data, _, text = self.cli(["inspect"] + self.base_args())
        self.assertEqual(rc, 0)
        self.assertEqual(data["mode"], "inspect")
        self.assertTrue(data["ok"])
        self.assertFalse(data["installed"])
        self.assertFalse(data["healthy"])
        self.assertFalse(data["managed"])
        self.assertEqual(data["missing"], list(fr.FAMILIES))
        self.assertEqual(data["blockers"], [])
        for comp in data["components"]:
            self.assertEqual(comp["health"], "missing")
        self.assertEqual(self.fake.events, [])
        self.assertFalse((self.fx.home / ".rent-agent").exists(), "inspect must not create state dirs")
        self.assertEqual(len(text.strip().splitlines()), 1)
        self.assertIsInstance(json.loads(text.strip()), dict)

    def test_inspect_fully_managed(self):
        self.fake.install_full_managed()
        inv = self.inventory()
        self.assertTrue(inv["installed"])
        self.assertTrue(inv["healthy"])
        self.assertTrue(inv["managed"])
        tools = {t["id"]: t for t in inv["tools"]}
        self.assertTrue(tools["dsh"]["managed"])
        self.assertEqual(tools["dsh"]["version"], VERSIONS["dsh"])
        self.assertEqual(tools["codex"]["version"], "codex-cli " + VERSIONS["codex"])
        self.assertEqual(tools["claude"]["version"], VERSIONS["claude"] + " (Claude Code)")
        apps = {a["id"]: a for a in inv["apps"]}
        self.assertEqual(apps["dsh-desktop"]["teamId"], "NAN929V4UM")
        self.assertEqual(apps["antigravity-ide"]["teamId"], "EQHXZ8M8AV")
        self.assertTrue(apps["console"]["managed"])
        self.assertTrue(apps["console"]["service"]["loaded"])
        self.assertTrue(apps["console"]["service"]["processRunning"])
        self.assertEqual(self.fake.events, [])
        rc, data, _, _ = self.cli(["inspect"] + self.base_args())
        self.assertEqual(rc, 0)
        self.assertTrue(data["ok"])
        self.assertTrue(data["installed"])

    # --- plan / dry-run ---
    def test_plan_dry_run_makes_no_changes(self):
        self.fake.install_full_managed()
        before = snapshot_tree(self.root)
        rc, plan, _, _ = self.cli(["plan"] + self.base_args() + ["--select", ",".join(self.sel4)])
        self.assertEqual(rc, 0, plan.get("blockers") if plan else None)
        self.assertEqual(plan["mode"], "dry-run")
        self.assertTrue(plan["dryRun"])
        self.assertFalse(plan["changed"])
        self.assertEqual(plan["status"], "planned")
        self.assertTrue(plan["ok"])
        ids = [st["id"] for st in plan["steps"]]
        self.assertEqual(ids, ["uninstall-managed-artifacts", "reinstall-ai-cli",
                               "reinstall-ai-desktop", "reinstall-antigravity", "verify-managed-software"])
        self.assertTrue(plan["adminRequired"])
        self.assertEqual(self.fake.events, [], "dry-run must not execute any admin/installer command")
        self.assertEqual(before, snapshot_tree(self.root), "dry-run must not modify any file")
        self.assertFalse((self.fx.home / ".rent-agent" / "factory-reinstall-state.json").exists())
        self.assertFalse((self.fx.home / ".rent-agent" / "factory-reinstall-last.json").exists())
        self.assertEqual(plan["cliPlan"]["installFamilies"], ["dsh", "codex", "claude"])
        self.assertEqual(plan["steps"][0]["argv"][:3], ["/bin/rm", "-rf", "--"])
        self.assertIn(str(self.fx.sroot), plan["steps"][0]["argv"])

    # --- apply: full happy path ---
    def test_apply_all_reinstalls_in_order_and_verifies(self):
        self.fake.install_full_managed()
        before = snapshot_tree(self.root)
        report = self.root / "report-all.json"
        res = self.apply(select=self.sel4, run_id="run-all-1", report_path=report)
        self.assertTrue(res["ok"], res["blockers"] or res["failures"])
        self.assertEqual(res["status"], "success")
        self.assertEqual(res["exitCode"], 0)
        self.assertEqual(res["failures"], [])
        self.assertEqual(res["blockers"], [])
        self.assertTrue(res["verify"]["ok"])
        self.assertEqual(res["installed"], self.sel4)
        self.assertEqual(res["changed"], True)
        self.assertEqual(len(res["commands"]), 4)
        self.assertEqual([c["stage"] for c in res["commands"]], ["uninstall", "reinstall", "reinstall", "reinstall"])
        self.assertEqual([c["rc"] for c in res["commands"]], [0, 0, 0, 0])

        kinds = [e[0] for e in self.fake.events]
        self.assertEqual(kinds, ["admin", "exec", "exec", "exec"], "uninstall must run before any installer")
        admin_argv = self.fake.events[0][1]
        removed_planned = set(admin_argv[3:])
        expected_removed = {str(self.fx.sbin / n) for n in fr.AI_FAMILIES} | {str(self.fx.sroot)}
        expected_removed |= {str(self.fx.apps / d[0]) for d in AI_APP_DEFS.values()}
        expected_removed |= {str(self.fx.apps / d[0]) for d in ANTI_APP_DEFS}
        self.assertEqual(removed_planned, expected_removed)
        self.assertEqual(set(res["removed"]), expected_removed)

        cli_cmd, cli_env = self.fake.events[1][1], self.fake.events[1][2]
        self.assertTrue(cli_cmd[1].endswith("install-ai-tools.sh"))
        for token in ("--offline", "--apply", "--reinstall", "--cli-only"):
            self.assertIn(token, cli_cmd)
        self.assertEqual(cli_cmd[cli_cmd.index("--bundle") + 1], str(self.fx.payload))
        self.assertEqual(cli_cmd[cli_cmd.index("--select") + 1], "dsh,codex,claude")
        self.assertEqual(cli_env["AI_TOOLS_SYSTEM_INSTALL"], "1")
        self.assertEqual(cli_env["AI_TOOLS_SYSTEM_ROOT"], str(self.fx.sroot))
        self.assertEqual(cli_env["AI_TOOLS_SYSTEM_BIN_DIR"], str(self.fx.sbin))
        self.assertEqual(cli_env["AI_TOOLS_APPS_DIR"], str(self.fx.apps))
        self.assertEqual(cli_env["HOME"], str(self.fx.home))
        self.assertFalse(cli_env["AI_TOOLS_STATE_DIR"].startswith(str(self.fx.home)),
                         "installer staging must live outside the tenant HOME")
        self.assertFalse(os.path.exists(cli_env["AI_TOOLS_STATE_DIR"]),
                         "installer scratch dir is removed after a successful run")

        desk_cmd = self.fake.events[2][1]
        self.assertIn("--desktop-only", desk_cmd)
        self.assertEqual(desk_cmd[desk_cmd.index("--select") + 1], "dsh,codex,claude")
        anti_cmd = self.fake.events[3][1]
        self.assertTrue(anti_cmd[1].endswith("install-antigravity.command"))

        state = json.loads((self.fx.home / ".rent-agent" / "factory-reinstall-state.json").read_text(encoding="utf-8"))
        self.assertEqual(state["runs"]["run-all-1"]["completed"], self.sel4)
        self.assertTrue(report.is_file())
        rep = json.loads(report.read_text(encoding="utf-8"))
        self.assertEqual(rep["status"], "success")
        self.assertEqual(rep["reportPath"], str(report))
        # console was not selected: it must be untouched
        self.assertTrue((self.fx.apps / "CATHE RENTAL.app").is_dir())
        self.assertFalse((self.fx.sbin / "cathe").exists())

    # --- idempotency + sentinels ---
    def test_repeat_same_run_id_is_noop_and_never_touches_config(self):
        self.fake.install_full_managed()
        sentinels = self.sentinel_files()
        first = self.apply(select=self.sel4, run_id="run-idem")
        self.assertTrue(first["ok"])
        self.assertEqual(first["status"], "success")
        self.assert_sentinels(sentinels)

        self.fake.reset_events()
        second = self.apply(select=self.sel4, run_id="run-idem")
        self.assertTrue(second["ok"], second["blockers"] or second["failures"])
        self.assertEqual(second["status"], "noop")
        self.assertEqual(second["commands"], [])
        self.assertEqual(second["removed"], [])
        self.assertFalse(second["changed"])
        self.assertEqual(self.fake.events, [], "idempotent repeat must not run admin/installers")
        self.assertTrue(second["verify"]["ok"])
        self.assert_sentinels(sentinels)

        rc, plan, _, _ = self.cli(["plan"] + self.base_args() + ["--select", ",".join(self.sel4), "--run-id", "run-idem"])
        self.assertEqual(rc, 0)
        self.assertEqual(plan["status"], "noop")
        self.assertTrue(plan["ok"])
        self.assertFalse([st for st in plan["steps"] if st["action"] in ("remove", "install", "replace", "build")])

        self.fake.reset_events()
        third = self.apply(select=self.sel4, run_id="run-idem-2")
        self.assertTrue(third["ok"])
        self.assertEqual(third["status"], "success")
        self.assertTrue(self.fake.events, "a new run id must perform a real reinstall")
        self.assert_sentinels(sentinels)

    # --- split stages ---
    def test_split_uninstall_reinstall_verify_stages(self):
        self.fake.install_full_managed()
        self.fake.reset_events()
        res_u = self.apply(select=self.sel4, stage="uninstall", run_id="run-split")
        self.assertTrue(res_u["ok"], res_u["blockers"] or res_u["failures"])
        self.assertEqual(res_u["status"], "success")
        self.assertEqual(res_u["installed"], [])
        self.assertFalse(res_u["verify"]["ok"], "after uninstall verify is expected to be missing")
        self.assertEqual([e[0] for e in self.fake.events], ["admin"])
        self.assertTrue(res_u["removed"])
        for p in res_u["removed"]:
            self.assertFalse(Path(p).exists())
        self.assertTrue((self.fx.apps / "CATHE RENTAL.app").is_dir(), "console was not selected and must stay untouched")
        state_path = self.fx.home / ".rent-agent" / "factory-reinstall-state.json"
        if state_path.exists():
            st = json.loads(state_path.read_text(encoding="utf-8"))
            self.assertNotIn("run-split", st.get("runs", {}))

        self.fake.reset_events()
        res_r = self.apply(select=self.sel4, stage="reinstall", run_id="run-split")
        self.assertTrue(res_r["ok"], res_r["blockers"] or res_r["failures"])
        self.assertEqual(res_r["status"], "success")
        self.assertEqual(res_r["installed"], self.sel4)
        self.assertTrue(res_r["verify"]["ok"])
        self.assertEqual([e[0] for e in self.fake.events], ["exec", "exec", "exec"])
        self.assertEqual([c["stage"] for c in res_r["commands"]], ["reinstall", "reinstall", "reinstall"])

        self.fake.reset_events()
        state_bytes = state_path.read_bytes()
        res_v = self.apply(select=self.sel4, stage="verify", run_id="run-split")
        self.assertTrue(res_v["ok"], res_v["blockers"] or res_v["failures"])
        self.assertEqual(res_v["status"], "success")
        self.assertEqual(self.fake.events, [])
        self.assertEqual(state_bytes, state_path.read_bytes(), "verify must not write state")
        self.assertEqual(res_v["commands"], [])

        shutil.rmtree(self.fx.apps / "Claude.app")
        res_bad = self.apply(select=self.sel4, stage="verify", run_id="run-split")
        self.assertFalse(res_bad["ok"])
        self.assertEqual(res_bad["status"], "blocked")
        self.assertEqual(res_bad["exitCode"], 2)
        self.assertEqual(self.fake.events, [])
        self.assertIn("verification_failed", [f["code"] for f in res_bad["failures"]])

    # --- only managed artifacts are touched ---
    def test_unmanaged_app_is_not_deleted_and_blocks_only_its_family(self):
        self.fake.install_full_managed()
        shutil.rmtree(self.fx.apps / "Claude.app")
        self.fake.write_app("Claude.app", "EVILTEAM", "com.evil.claude", "Claude")
        evil_plist = (self.fx.apps / "Claude.app" / "Contents" / "Info.plist").read_bytes()
        self.fake.reset_events()
        res = self.apply(select=["dsh", "claude"], run_id="run-unmanaged-app")
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "blocked")
        codes = {b["code"] for b in res["blockers"]}
        self.assertIn("unmanaged_app_at_managed_path", codes)
        self.assertIn("claude", [c for b in res["blockers"] if b["code"] == "unmanaged_app_at_managed_path" for c in b["components"]])
        self.assertEqual(res["failures"], [])
        self.assertEqual(res["installed"], ["dsh"])
        admin_argv = self.fake.events[0][1]
        self.assertNotIn(str(self.fx.apps / "Claude.app"), admin_argv[3:])
        self.assertTrue((self.fx.apps / "Claude.app").is_dir())
        self.assertEqual((self.fx.apps / "Claude.app" / "Contents" / "Info.plist").read_bytes(), evil_plist)
        # unmanaged app was not replaced, but the dsh family was fully reinstalled
        cli_sel = self.fake.events[1][1][self.fake.events[1][1].index("--select") + 1]
        self.assertEqual(cli_sel, "dsh,codex,claude", "shared CLI tree forces managed wrappers to be reinstalled together")
        desk_sel = self.fake.events[2][1][self.fake.events[2][1].index("--select") + 1]
        self.assertEqual(desk_sel, "dsh")

    def test_unmanaged_cli_wrapper_referencing_managed_root_blocks_cli_tree(self):
        self.fake.install_full_managed()
        codex_wrapper = self.fx.sbin / "codex"
        write_file(codex_wrapper, "#!/bin/sh\nexec %s/bin/codex \"$@\"\n" % self.fx.sroot, 0o755)
        before_root = snapshot_tree(self.fx.sroot)
        self.fake.reset_events()
        res = self.apply(select=["dsh", "codex"], run_id="run-unmanaged-cli")
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "blocked")
        codes = {b["code"] for b in res["blockers"]}
        self.assertIn("unmanaged_cli_wrapper", codes)
        self.assertIn("cli_root_dependency_unverified", codes)
        self.assertTrue(self.fx.sroot.is_dir())
        self.assertEqual(snapshot_tree(self.fx.sroot), before_root)
        for n in fr.AI_FAMILIES:
            self.assertTrue((self.fx.sbin / n).exists(), "CLI wrapper must not be removed: %s" % n)
        self.assertEqual(codex_wrapper.read_text(encoding="utf-8"),
                         "#!/bin/sh\nexec %s/bin/codex \"$@\"\n" % self.fx.sroot)
        admin_argv = self.fake.events[0][1]
        self.assertNotIn(str(self.fx.sroot), admin_argv[3:])
        for n in fr.AI_FAMILIES:
            self.assertNotIn(str(self.fx.sbin / n), admin_argv[3:])
        # managed desktop apps may still be replaced, the unmanaged CLI wrapper is untouched
        self.assertIn(str(self.fx.apps / "DeepSeek Harness.app"), admin_argv[3:])
        self.assertIn(str(self.fx.apps / "ChatGPT.app"), admin_argv[3:])
        self.assertEqual(res["installed"], ["dsh"])

    # --- payload integrity / missing files: fail closed ---
    def test_missing_payload_blocks_uninstall_and_apply(self):
        self.fake.install_full_managed()
        (self.fx.bundle_dir / "antigravity" / "Antigravity-IDE-arm64.dmg").unlink()
        (self.fx.payload / "desktop" / "DSH-arm64.dmg").unlink()
        self.fake.reset_events()
        rc, plan, _, _ = self.cli(["plan"] + self.base_args() + ["--select", "dsh,antigravity"])
        self.assertEqual(rc, 2)
        self.assertFalse(plan["ok"])
        self.assertEqual(plan["status"], "blocked")
        codes = {b["code"] for b in plan["blockers"]}
        self.assertIn("offline_payload_missing", codes)
        # plan must not remove apps whose offline payload is missing
        rm_step = next(st for st in plan["steps"] if st["id"] == "uninstall-managed-artifacts")
        rm_paths = set(rm_step["argv"][3:])
        self.assertNotIn(str(self.fx.apps / "DeepSeek Harness.app"), rm_paths)
        self.assertNotIn(str(self.fx.apps / "Antigravity IDE.app"), rm_paths)
        self.assertNotIn(str(self.fx.apps / "Antigravity.app"), rm_paths)
        self.assertIn(str(self.fx.sroot), rm_paths, "CLI payload is intact, so CLI can still be reinstalled")
        self.assertEqual(self.fake.events, [])

        # apply performs full hash verification first: missing files block everything before any rm
        apps_before = snapshot_tree(self.fx.apps)
        root_before = snapshot_tree(self.fx.sroot)
        self.fake.reset_events()
        res = self.apply(select=["dsh", "antigravity"], run_id="run-missing")
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "blocked")
        self.assertIn("payload_integrity_failed", {b["code"] for b in res["blockers"]})
        self.assertEqual(self.fake.events, [])
        self.assertEqual(res["removed"], [])
        self.assertEqual(snapshot_tree(self.fx.apps), apps_before)
        self.assertEqual(snapshot_tree(self.fx.sroot), root_before)

    def test_corrupted_payload_detected_on_apply_before_changes(self):
        self.fake.install_full_managed()
        victim = self.fx.payload / "desktop" / "Claude-Desktop.dmg"
        victim.write_text("corrupted after SHA256SUMS was built", encoding="utf-8")
        self.fake.reset_events()
        rc, plan, _, _ = self.cli(["plan"] + self.base_args() + ["--select", "claude"])
        self.assertEqual(rc, 0, "quick plan defers full hash verification to apply")
        self.assertTrue(plan["payloadIntegrity"]["ok"])
        apps_before = snapshot_tree(self.fx.apps)
        res = self.apply(select=["claude"], run_id="run-corrupt")
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "blocked")
        self.assertFalse(res["payloadIntegrity"]["ok"])
        self.assertTrue(res["payloadIntegrity"]["mismatches"])
        self.assertIn("payload_integrity_failed", {b["code"] for b in res["blockers"]})
        self.assertEqual(self.fake.events, [])
        self.assertEqual(res["removed"], [])
        self.assertEqual(snapshot_tree(self.fx.apps), apps_before)

    # --- admin / installer failures are recorded and retryable ---
    def test_admin_failure_is_recorded_and_retry_completes(self):
        self.fake.install_full_managed()
        self.fake.admin_rc = -128
        self.fake.reset_events()
        res = self.apply(select=self.sel4, run_id="run-auth")
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "failed")
        self.assertEqual(res["exitCode"], 2)
        self.assertEqual([f["code"] for f in res["failures"]], ["admin_authorization_failed"])
        self.assertEqual([e[0] for e in self.fake.events], ["admin"], "must stop before any installer after auth failure")
        self.assertEqual(res["removed"], [])
        if res.get("installerScratchDir"):
            shutil.rmtree(res["installerScratchDir"], ignore_errors=True)
        self.assertTrue((self.fx.sroot).is_dir())
        self.assertTrue((self.fx.apps / "DeepSeek Harness.app").is_dir())
        state_path = self.fx.home / ".rent-agent" / "factory-reinstall-state.json"
        if state_path.exists():
            st = json.loads(state_path.read_text(encoding="utf-8"))
            self.assertNotIn("run-auth", st.get("runs", {}), "failed run must not be recorded as completed")

        self.fake.admin_rc = 0
        self.fake.reset_events()
        retry = self.apply(select=self.sel4, run_id="run-auth")
        self.assertTrue(retry["ok"], retry["blockers"] or retry["failures"])
        self.assertEqual(retry["status"], "success")
        self.assertEqual([e[0] for e in self.fake.events], ["admin", "exec", "exec", "exec"])

    def test_installer_failure_stops_and_retry_resumes(self):
        self.fake.install_full_managed()
        self.fake.fail_map = {"install-antigravity.command": 1}
        self.fake.reset_events()
        res = self.apply(select=self.sel4, run_id="run-fail")
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "failed")
        self.assertEqual([f["code"] for f in res["failures"]], ["antigravity_install_failed"])
        self.assertEqual([e[0] for e in self.fake.events], ["admin", "exec", "exec", "exec"])
        self.assertEqual(res["installed"], ["dsh", "codex", "claude"])
        self.assertFalse((self.fx.apps / "Antigravity IDE.app").exists())
        self.assertTrue(res.get("installerScratchDir"), "failed run keeps the scratch dir for diagnosis")
        shutil.rmtree(res["installerScratchDir"], ignore_errors=True)
        state = json.loads((self.fx.home / ".rent-agent" / "factory-reinstall-state.json").read_text(encoding="utf-8"))
        self.assertEqual(state["runs"]["run-fail"]["completed"], ["dsh", "codex", "claude"])

        self.fake.fail_map = {}
        self.fake.reset_events()
        retry = self.apply(select=self.sel4, run_id="run-fail")
        self.assertTrue(retry["ok"], retry["blockers"] or retry["failures"])
        self.assertEqual(retry["status"], "success")
        self.assertEqual(retry["installed"], self.sel4)
        self.assertEqual([e[0] for e in self.fake.events], ["exec"], "completed components are skipped; only Antigravity is retried")
        self.assertTrue(self.fake.events[0][1][1].endswith("install-antigravity.command"))
        state = json.loads((self.fx.home / ".rent-agent" / "factory-reinstall-state.json").read_text(encoding="utf-8"))
        self.assertEqual(state["runs"]["run-fail"]["completed"], self.sel4)

    def test_command_exception_is_recorded_not_swallowed(self):
        self.fake.install_full_managed()
        self.fake.raise_map = {"install-ai-tools.sh": "boom-from-fake"}
        self.fake.reset_events()
        rc, data, _, _ = self.cli(["apply", "--stage", "all"] + self.base_args()
                                  + ["--select", ",".join(self.sel4), "--run-id", "run-exc",
                                     "--report", str(self.root / "report-exc.json")])
        self.assertEqual(rc, 2)
        self.assertFalse(data["ok"])
        self.assertEqual(data["status"], "failed")
        self.assertEqual(data["failures"][0]["code"], "command_exception")
        self.assertEqual(data["failures"][0]["exception"], "RuntimeError")
        self.assertIn("boom-from-fake", data["failures"][0]["message"])
        if data.get("installerScratchDir"):
            shutil.rmtree(data["installerScratchDir"], ignore_errors=True)
        kinds = [e[0] for e in self.fake.events]
        self.assertEqual(kinds, ["admin", "exec"], "no further step may run after an exception")
        self.assertFalse((self.fx.sroot).is_dir())

    def test_internal_error_still_emits_json(self):
        with mock.patch.object(fr, "build_inventory", side_effect=RuntimeError("unexpected-internal")):
            rc, data, err, _ = self.cli(["inspect"] + self.base_args())
        self.assertEqual(rc, 2)
        self.assertEqual(data["error"]["code"], "internal_error")
        self.assertIn("RuntimeError", data["error"]["type"])
        self.assertFalse(data["ok"])

    # --- console ---
    def test_console_selected_without_external_is_blocked_and_does_not_retouch(self):
        self.fake.install_full_managed()
        self.fake.reset_events()
        rc, plan, _, _ = self.cli(["plan"] + self.base_args() + ["--run-id", "run-console"])
        self.assertEqual(rc, 2)
        self.assertEqual(plan["status"], "blocked")
        self.assertIn("console_self_replacement_requires_external_orchestrator", {b["code"] for b in plan["blockers"]})

        res = self.apply(select=list(fr.FAMILIES), run_id="run-console")
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "blocked")
        self.assertEqual(res["installed"], list(fr.FAMILIES), "old healthy console still exists")
        self.assertIn("console_self_replacement_requires_external_orchestrator", {b["code"] for b in res["blockers"]})
        self.assertTrue((self.fx.apps / "CATHE RENTAL.app").is_dir(), "blocked console must not be removed")
        self.assertEqual(len(res["commands"]), 4, "AI + Antigravity are still reinstalled")
        state = json.loads((self.fx.home / ".rent-agent" / "factory-reinstall-state.json").read_text(encoding="utf-8"))
        self.assertEqual(state["runs"]["run-console"]["completed"], self.sel4, "blocked console must not be marked completed")

        self.fake.reset_events()
        again = self.apply(select=list(fr.FAMILIES), run_id="run-console")
        self.assertFalse(again["ok"])
        self.assertEqual(again["status"], "blocked")
        self.assertEqual(again["commands"], [])
        self.assertEqual(self.fake.events, [], "AI tools completed earlier must not be reinstalled again for the same run id")
        self.assertTrue((self.fx.apps / "CATHE RENTAL.app").is_dir())

        ok = self.apply(select=self.sel4, run_id="run-console-2")
        self.assertTrue(ok["ok"], ok["blockers"] or ok["failures"])
        self.assertEqual(ok["status"], "success")

    def test_console_missing_or_no_toolchain_is_blocked(self):
        # fresh machine, console not installed, no prebuilt app, no swiftc: default select is blocked
        rc, plan, _, _ = self.cli(["plan"] + self.base_args())
        self.assertEqual(rc, 2)
        codes = {b["code"] for b in plan["blockers"]}
        self.assertIn("console_build_toolchain_missing", codes)
        self.assertIn("console_self_replacement_requires_external_orchestrator", codes)
        # explicitly select AI only -> plan succeeds
        rc2, plan2, _, _ = self.cli(["plan"] + self.base_args() + ["--select", ",".join(self.sel4)])
        self.assertEqual(rc2, 0, plan2.get("blockers"))
        self.assertEqual(plan2["status"], "planned")

    def test_console_external_with_prebuilt_app_installs(self):
        # console absent, but bundle carries a valid prebuilt CATHE RENTAL.app
        self.fake.build_console()
        agent = self.fx.home / ".rent-agent"
        write_file(agent / "rent-agent.sh", "#!/bin/bash\n# fixture agent\n")
        write_file(agent / "rent-agent.env", "RENT_DEVICE_ID=fixture\n")
        self.fake.install_full_managed()
        shutil.rmtree(self.fx.apps / "CATHE RENTAL.app")
        self.fx.launch_agents.joinpath(fr.CONSOLE_LABEL + ".plist").unlink()
        self.fake.loaded_labels.discard(fr.CONSOLE_LABEL)
        self.fake.processes.discard(fr.CONSOLE_EXE)
        self.fake.reset_events()
        # without the explicit external confirmation: blocked, nothing executed
        blocked = self.apply(select=["console"], run_id="run-console-blocked")
        self.assertFalse(blocked["ok"])
        self.assertIn("console_self_replacement_requires_external_orchestrator", {b["code"] for b in blocked["blockers"]})
        self.assertEqual(self.fake.events, [])
        # with --console-external: install-console.command runs and verification passes
        self.fake.reset_events()
        res = self.apply(select=["console"], run_id="run-console-ext", console_external=True)
        self.assertTrue(res["ok"], res["blockers"] or res["failures"])
        self.assertEqual(res["status"], "success")
        self.assertEqual(len(self.fake.events), 1)
        self.assertTrue(self.fake.events[0][1][1].endswith("install-console.command"))
        self.assertTrue((self.fx.apps / "CATHE RENTAL.app").is_dir())
        self.assertIn("console", res["installed"])

    def test_console_external_with_swiftc_builds_then_installs(self):
        agent = self.fx.home / ".rent-agent"
        write_file(agent / "rent-agent.sh", "#!/bin/bash\n# fixture agent\n")
        write_file(agent / "rent-agent.env", "RENT_DEVICE_ID=fixture\n")
        self.fake.swiftc = "/usr/bin/swiftc"
        self.fake.reset_events()
        res = self.apply(select=["console"], run_id="run-console-build", console_external=True)
        self.assertTrue(res["ok"], res["blockers"] or res["failures"])
        self.assertEqual(res["status"], "success")
        self.assertEqual([Path(e[1][1]).name for e in self.fake.events],
                         ["build-app.command", "install-console.command"])
        self.assertEqual([c["stage"] for c in res["commands"]], ["reinstall", "reinstall"])

    # --- admin helper context ---
    def test_admin_helper_is_used_for_removals(self):
        self.fake.install_full_managed()
        helper = self.root / "authorized-helper"
        write_file(helper, "#!/bin/sh\n# fixture already-authorized helper\n", 0o755)
        self.fake.reset_events()
        rc, plan, _, _ = self.cli(["plan"] + self.base_args() + ["--select", ",".join(self.sel4), "--admin-helper", str(helper)])
        self.assertEqual(rc, 0, plan.get("blockers"))
        self.assertEqual(plan["adminTransport"], "caller-helper")
        self.assertEqual(plan["steps"][0]["admin"], "caller-helper")
        res = self.apply(select=self.sel4, run_id="run-helper", admin_helper=str(helper))
        self.assertTrue(res["ok"], res["blockers"] or res["failures"])
        self.assertEqual(res["adminTransport"], "caller-helper")
        first = self.fake.events[0]
        self.assertEqual(first[0], "admin-helper")
        self.assertEqual(first[1][0], str(helper))
        self.assertEqual(first[1][1:4], ["/bin/rm", "-rf", "--"])
        self.assertEqual(self.fake.admin_helper, str(helper))

    def test_missing_admin_helper_blocks_before_changes(self):
        self.fake.install_full_managed()
        missing = self.root / "no-such-helper"
        self.fake.reset_events()
        res = self.apply(select=self.sel4, run_id="run-helper-missing", admin_helper=str(missing))
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "blocked")
        self.assertIn("admin_helper_missing", {b["code"] for b in res["blockers"]})
        self.assertEqual(self.fake.events, [])
        self.assertTrue((self.fx.sroot).is_dir())

    # --- secret handling ---
    def test_secrets_are_not_leaked_to_output_env_or_report(self):
        self.fake.install_full_managed()
        secret = "TOPSECRET-RENT-TOKEN-1234567890"
        password = "hunter2-super-secret"
        old = {k: os.environ.get(k) for k in ("RENT_DEVICE_TOKEN", "RESET_TARGET_PASSWORD", "CLAUDE_API_KEY")}
        os.environ["RENT_DEVICE_TOKEN"] = secret
        os.environ["RESET_TARGET_PASSWORD"] = password
        os.environ["CLAUDE_API_KEY"] = "sk-ant-SHOULD-NOT-LEAK-123456789"
        self.fake.noisy_output = "RENT_DEVICE_TOKEN=%s password=%s\ninstalled ok" % (secret, password)
        report = self.root / "report-secret.json"
        try:
            rc, data, stderr, raw = self.cli(["apply", "--stage", "all"] + self.base_args()
                                             + ["--select", ",".join(self.sel4), "--run-id", "run-secret",
                                                "--report", str(report)])
        finally:
            for k, v in old.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        self.assertEqual(rc, 0, data.get("failures"))
        self.assertTrue(data["ok"])
        report_text = report.read_text(encoding="utf-8")
        for blob in (raw, stderr, report_text, json.dumps(data, ensure_ascii=False)):
            self.assertNotIn(secret, blob)
            self.assertNotIn(password, blob)
            self.assertNotIn("SHOULD-NOT-LEAK", blob)
        self.assertIn("REDACTED", json.dumps(data.get("commands", [])))
        exec_envs = [e[2] for e in self.fake.events if e[0] == "exec"]
        self.assertTrue(exec_envs)
        for env in exec_envs:
            self.assertNotIn("RENT_DEVICE_TOKEN", env)
            self.assertNotIn("RESET_TARGET_PASSWORD", env)
            self.assertNotIn("CLAUDE_API_KEY", env)
            self.assertTrue(all(k in ("PATH", "HOME", "TMPDIR", "LANG", "LC_ALL") or k.startswith("AI_TOOLS_")
                                for k in env), "unexpected env keys passed to installer: %r" % sorted(env.keys()))
        admin_envs = [e[2] for e in self.fake.events if e[0] == "admin"]
        for env in admin_envs:
            self.assertIsNone(env)

    # --- CLI usage / fixture mode / non-Darwin fail-closed ---
    def test_usage_errors_are_json_with_exit_code_3(self):
        rc, data, _, _ = self.cli(["inspect"] + self.base_args() + ["--select", "nope"])
        self.assertEqual(rc, 3)
        self.assertEqual(data["error"]["code"], "usage_error")
        rc, data, _, _ = self.cli(self.base_args() + ["--simulate-root", str(self.root)])
        self.assertEqual(rc, 3)
        self.assertEqual(data["error"]["code"], "usage_error")
        rc, data, _, _ = self.cli(["inspect", "--apply"] + self.base_args())
        self.assertEqual(rc, 3)
        rc, data, _, _ = self.cli(["apply"] + self.base_args() + ["--test-fixture"])
        self.assertEqual(rc, 2)
        self.assertFalse(data["ok"])
        self.assertEqual(data["blockers"][0]["code"], "test_fixture_apply_unsupported")

    def test_cli_fixture_mode_inspect_and_plan(self):
        sim = self.root / "sim"
        home = sim / "Users" / "rent"
        sbin = sim / "usr" / "local" / "bin"
        sroot = sim / "usr" / "local" / "lib" / "rent-agent-ai-tools"
        apps = sim / "Applications"
        for d in (home, sbin, sroot / "bin", sroot / "share" / "rent-agent-ai-tools" / "node" / "bin", apps):
            d.mkdir(parents=True, exist_ok=True)
        # managed CLI: dsh only
        write_file(sroot / "bin" / "dsh", "#!/bin/sh\nexit 0\n", 0o755)
        wrapper = sbin / "dsh"
        write_file(wrapper, "#!/bin/sh\n# rent-agent-managed-cli\nexec %s/bin/dsh \"$@\"\n" % sroot, 0o755)
        # managed app: DSH desktop signed by expected team
        app = apps / "DeepSeek Harness.app"
        write_file(app / "Contents" / "Info.plist", plistlib.dumps({
            "CFBundleIdentifier": "ai.deepseek.fixture", "CFBundleExecutable": "DeepSeek Harness",
            "CFBundleShortVersionString": "1.2.3"}))
        write_file(app / "Contents" / "MacOS" / "DeepSeek Harness", "#!/bin/sh\nexit 0\n", 0o755)
        write_file(app / "Contents" / "_CodeSignature" / "CodeResources", "fixture")
        write_file(sim / "Library" / "Application Support" / "RentAgent" / "managed-software.json", json.dumps({
            "schemaVersion": 1,
            "kind": "rent-agent-managed-software",
            "artifacts": {"dsh-desktop": {"path": str(app), "family": "dsh",
                                          "bundleId": "ai.deepseek.fixture", "teamId": "NAN929V4UM"}},
            "clis": {},
        }))
        probe = {
            "platform": "Darwin", "arch": "arm64", "uid": 501, "euid": 501,
            "swiftc": None,
            "apps": {str(app): {"valid": True, "teamId": "NAN929V4UM", "identifier": "ai.deepseek.fixture"}},
            "versions": {str(wrapper): VERSIONS["dsh"]},
            "launchctl": {}, "processes": {},
        }
        write_file(sim / "fixture-probe.json", json.dumps(probe))
        argv = [sys.executable, str(MODULE_PATH), "inspect", "--test-fixture", "--simulate-root", str(sim),
                "--bundle", str(self.fx.bundle_dir)]
        proc = subprocess.run(argv, capture_output=True, text=True, timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stderr[-1000:])
        data = json.loads(proc.stdout.strip().splitlines()[-1])
        tools = {t["id"]: t for t in data["tools"]}
        self.assertTrue(tools["dsh"]["managed"])
        self.assertEqual(tools["dsh"]["version"], VERSIONS["dsh"])
        self.assertEqual(tools["dsh"]["health"], "ok")
        apps_map = {a["id"]: a for a in data["apps"]}
        self.assertTrue(apps_map["dsh-desktop"]["managed"])
        self.assertEqual(apps_map["dsh-desktop"]["teamId"], "NAN929V4UM")
        self.assertFalse(apps_map["claude-desktop"]["present"])
        self.assertEqual(data["components"][0]["health"], "ok")

        # dry-run plan via fixture CLI also works and executes nothing
        argv2 = [sys.executable, str(MODULE_PATH), "plan", "--test-fixture", "--simulate-root", str(sim),
                 "--bundle", str(self.fx.bundle_dir), "--select", "dsh"]
        proc2 = subprocess.run(argv2, capture_output=True, text=True, timeout=120)
        self.assertEqual(proc2.returncode, 0, proc2.stderr[-1000:])
        plan = json.loads(proc2.stdout.strip().splitlines()[-1])
        self.assertEqual(plan["status"], "planned")
        self.assertEqual([st["id"] for st in plan["steps"]][:2],
                         ["uninstall-managed-artifacts", "reinstall-ai-cli"])

    def test_real_subprocess_on_windows_fails_closed_with_json(self):
        if os.name != "nt":
            self.skipTest("this check documents the non-Darwin fail-closed behaviour")
        home = self.root / "real-home"
        home.mkdir()
        argv = [sys.executable, str(MODULE_PATH), "inspect", "--bundle", str(REAL_BUNDLE), "--home", str(home)]
        proc = subprocess.run(argv, capture_output=True, text=True, timeout=120)
        self.assertEqual(proc.returncode, 2, proc.stderr[-1000:])
        data = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertFalse(data["ok"])
        self.assertIn("unsupported_platform", {b["code"] for b in data["blockers"]})
        self.assertFalse((home / ".rent-agent").exists())

    def test_version_and_help(self):
        argv = [sys.executable, str(MODULE_PATH), "--help"]
        proc = subprocess.run(argv, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0)
        self.assertIn("inspect", proc.stdout)
        argv = [sys.executable, str(MODULE_PATH), "--version"]
        proc = subprocess.run(argv, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0)
        self.assertIn(fr.VERSION, proc.stdout)

    # --- audit hardening: trusted payload + trusted helper + install record ---
    def test_trust_gating_requires_root_owned_bundle_and_helper(self):
        self.fake.install_full_managed()
        helper = self.root / "trusted-helper"
        write_file(helper, "#!/bin/sh\n# fixture trusted helper\n", 0o755)
        self.fake.enforce_trust = True
        self.fake.reset_events()

        # no helper -> blocked before anything runs
        res = self.apply(select=self.sel4, run_id="run-trust-nohelper")
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "blocked")
        self.assertIn("trusted_admin_helper_required", {b["code"] for b in res["blockers"]})
        self.assertEqual(self.fake.events, [])
        self.assertTrue(self.fx.sroot.is_dir())

        # bundle not root-owned -> untrusted_payload, even with a good helper
        self.fake.bundle_trust_result = {"ok": False, "skipped": False,
                                         "errors": ["bundle-entry-must-be-root-owned-not-writable:/Users/rent/Downloads/bundle/install-ai-tools.sh"],
                                         "filesChecked": 1}
        res = self.apply(select=self.sel4, run_id="run-trust-badbundle", admin_helper=str(helper))
        self.assertFalse(res["ok"])
        self.assertIn("untrusted_payload", {b["code"] for b in res["blockers"]})
        self.assertEqual(self.fake.events, [])
        self.fake.bundle_trust_result = None

        # helper present but not root-owned -> admin_helper_untrusted
        self.fake.helper_trust_result = {"ok": False, "errors": ["admin-helper-must-be-root-owned-not-writable-executable"]}
        res = self.apply(select=self.sel4, run_id="run-trust-badhelper", admin_helper=str(helper))
        self.assertFalse(res["ok"])
        self.assertIn("admin_helper_untrusted", {b["code"] for b in res["blockers"]})
        self.assertEqual(self.fake.events, [])
        self.fake.helper_trust_result = None

        # trusted bundle + trusted helper -> works, and admin goes through the helper
        self.fake.reset_events()
        res = self.apply(select=self.sel4, run_id="run-trust-ok", admin_helper=str(helper))
        self.assertTrue(res["ok"], res["blockers"] or res["failures"])
        self.assertTrue(res["bundleTrust"]["ok"])
        self.assertTrue(res["helperTrust"]["ok"])
        self.assertEqual(self.fake.events[0][0], "admin-helper")
        self.assertEqual(self.fake.events[0][1][0], str(helper))

        # plan reports trust state and blocks without helper
        rc, plan, _, _ = self.cli(["plan"] + self.base_args() + ["--select", ",".join(self.sel4)])
        self.assertEqual(rc, 2)
        self.assertIn("trusted_admin_helper_required", {b["code"] for b in plan["blockers"]})
        self.assertIn("bundleTrust", plan)
        self.assertFalse(plan["helperTrust"]["ok"])

    def test_unrecorded_signed_apps_are_not_managed_until_explicit_adoption(self):
        self.fake.install_full_managed()
        self.fx.install_record.unlink()
        self.fake.reset_events()
        inv = self.inventory()
        self.assertFalse(inv["managed"], "valid vendor signature without install record must not count as managed")
        apps = {a["id"]: a for a in inv["apps"]}
        self.assertEqual(apps["dsh-desktop"]["managedState"], "unknown")
        self.assertTrue(any("app_without_managed_install_record" in e for e in apps["dsh-desktop"]["evidence"]))
        self.assertIn("app_without_managed_install_record", {b["code"] for b in inv["blockers"]})
        rc, plan, _, _ = self.cli(["plan"] + self.base_args() + ["--select", ",".join(self.sel4)])
        self.assertEqual(rc, 2)
        self.assertIn("app_without_managed_install_record", {b["code"] for b in plan["blockers"]})
        self.assertNotIn("reinstall-ai-desktop", [st["id"] for st in plan["steps"]])
        self.assertIn("reinstall-ai-cli", [st["id"] for st in plan["steps"]])

        # without explicit adoption the existing (possibly tenant-owned) apps are never deleted
        apps_before = snapshot_tree(self.fx.apps)
        res = self.apply(select=self.sel4, run_id="run-norecord")
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "blocked")
        self.assertIn("app_without_managed_install_record", {b["code"] for b in res["blockers"]})
        admin_argv = self.fake.events[0][1]
        for name in ("DeepSeek Harness.app", "ChatGPT.app", "Claude.app", "Antigravity IDE.app", "Antigravity.app"):
            self.assertNotIn(str(self.fx.apps / name), admin_argv[3:])
        self.assertEqual(snapshot_tree(self.fx.apps), apps_before)

        # explicit admin opt-in adopts them for this run and writes the root-owned record
        self.fake.reset_events()
        res2 = self.apply(select=self.sel4, run_id="run-adopt", adopt_verified=True)
        self.assertTrue(res2["ok"], res2["blockers"] or res2["failures"])
        self.assertEqual(res2["status"], "success")
        self.assertTrue(self.fx.install_record.is_file())
        rec = json.loads(self.fx.install_record.read_text(encoding="utf-8"))
        self.assertEqual(rec["kind"], "rent-agent-managed-software")
        for art_id in ("dsh-desktop", "codex-desktop", "claude-desktop", "antigravity-ide", "antigravity-desktop"):
            self.assertIn(art_id, rec["artifacts"])
        inv2 = self.inventory()
        self.assertTrue(inv2["managed"])
        self.assertTrue(inv2["healthy"])

    def test_untrusted_install_record_blocks_and_uninstall_drops_entries(self):
        self.fake.install_full_managed()
        helper = self.root / "trusted-helper"
        write_file(helper, "#!/bin/sh\n# fixture trusted helper\n", 0o755)
        self.fake.enforce_trust = True
        self.fake.record_trust_result = {"ok": False, "present": True,
                                         "errors": ["install-record-must-be-root-owned-not-writable"]}
        self.fake.reset_events()
        res = self.apply(select=self.sel4, run_id="run-badrecord", admin_helper=str(helper))
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "blocked")
        self.assertIn("install_record_untrusted", {b["code"] for b in res["blockers"]})
        self.assertEqual(self.fake.events, [])
        self.fake.record_trust_result = None
        self.fake.enforce_trust = False

        # uninstall clears record entries for removed apps (so a future tenant app at the
        # old path is not mistaken for a managed install); unselected console stays recorded.
        rec_before = json.loads(self.fx.install_record.read_text(encoding="utf-8"))
        self.assertIn("dsh-desktop", rec_before["artifacts"])
        self.fake.reset_events()
        res_u = self.apply(select=self.sel4, stage="uninstall", run_id="run-rec-uninstall")
        self.assertTrue(res_u["ok"], res_u["blockers"] or res_u["failures"])
        rec_after = json.loads(self.fx.install_record.read_text(encoding="utf-8"))
        for art_id in ("dsh-desktop", "codex-desktop", "claude-desktop", "antigravity-ide", "antigravity-desktop"):
            self.assertNotIn(art_id, rec_after["artifacts"])
        self.assertIn("console", rec_after["artifacts"])

    # --- trusted root-executor mode: root does admin only; installers run as tenant ---
    def _make_root_executor(self):
        self.fake.install_full_managed()
        self.fake.euid = 0
        self.fake.uid = 0
        self.fake.enforce_trust = True
        self.fake.tenant_owner = (501, 20)
        self.fake.reset_events()

    def test_root_executor_runs_installers_as_tenant_not_root(self):
        self._make_root_executor()
        helper = self.root / "trusted-helper"
        write_file(helper, "#!/bin/sh\n# fixture trusted helper\n", 0o755)
        res = self.apply(select=self.sel4, run_id="run-root-1", admin_helper=str(helper))
        self.assertTrue(res["ok"], res["blockers"] or res["failures"])
        self.assertEqual(res["status"], "success")
        self.assertTrue(res["rootMode"])
        self.assertEqual(res["adminTransport"], "root-executor")
        self.assertEqual(res["rootExecutor"]["tenantUid"], 501)
        self.assertEqual(res["rootExecutor"]["installersRunAs"], "tenant")
        kinds = [e[0] for e in self.fake.events]
        self.assertEqual(kinds, ["admin", "exec-as-tenant", "exec-as-tenant", "exec-as-tenant"],
                         "root may only run the admin rm; every installer runs as the tenant")
        self.assertFalse(res["removed"] == [])
        scratch = None
        for ev in self.fake.events[1:]:
            argv, env, run_as = ev[1], ev[2], ev[3]
            self.assertEqual(run_as, {"uid": 501, "gid": 20}, "installer must drop to tenant uid/gid: %s" % argv[:2])
            self.assertEqual(env["HOME"], str(self.fx.home))
            self.assertTrue(env.get("TMPDIR"), "tenant TMPDIR must be set")
            self.assertFalse(env["TMPDIR"].startswith(str(self.fx.home)), "TMPDIR must be outside HOME")
            self.assertNotIn("RENT_DEVICE_TOKEN", env)
            scratch = env["TMPDIR"]
        self.assertIsNotNone(scratch)
        self.assertFalse(os.path.exists(scratch), "tenant scratch dir removed after success")
        self.assertTrue(self.fx.install_record.is_file())
        self.assertTrue(res["verify"]["ok"])
        # never run installers as root: there must be no plain "exec" event
        self.assertNotIn("exec", kinds)

    def test_root_executor_plan_marks_tenant_execution_and_needs_no_helper(self):
        self._make_root_executor()
        rc, plan, _, _ = self.cli(["plan"] + self.base_args() + ["--select", ",".join(self.sel4)])
        self.assertEqual(rc, 0, plan.get("blockers"))
        self.assertTrue(plan["rootMode"])
        self.assertEqual(plan["adminTransport"], "root-executor")
        rm = next(st for st in plan["steps"] if st["action"] == "remove")
        self.assertEqual(rm["admin"], "root-executor")
        installers = [st for st in plan["steps"] if st["action"] in ("install", "replace", "build")]
        self.assertEqual(len(installers), 3)
        for st in installers:
            self.assertEqual(st.get("runAs"), "tenant")
            self.assertEqual(st.get("runAsUid"), 501)
        self.assertEqual(self.fake.events, [], "root plan is read-only")
        self.assertFalse(os.path.exists(self.fx.home / ".rent-agent"), "plan must not create dirs")

    def test_root_executor_split_stages(self):
        self._make_root_executor()
        res_u = self.apply(select=self.sel4, stage="uninstall", run_id="run-root-split")
        self.assertTrue(res_u["ok"], res_u["blockers"] or res_u["failures"])
        self.assertEqual(res_u["status"], "success")
        self.assertEqual([e[0] for e in self.fake.events], ["admin"])
        self.assertEqual(res_u["installed"], [])
        self.fake.reset_events()
        res_r = self.apply(select=self.sel4, stage="reinstall", run_id="run-root-split")
        self.assertTrue(res_r["ok"], res_r["blockers"] or res_r["failures"])
        self.assertEqual(res_r["status"], "success")
        self.assertEqual([e[0] for e in self.fake.events], ["exec-as-tenant", "exec-as-tenant", "exec-as-tenant"])
        self.assertTrue(res_r["verify"]["ok"])
        self.assertEqual(res_r["installed"], self.sel4)

    def test_root_executor_still_requires_trusted_bundle_and_tenant_home(self):
        self._make_root_executor()
        self.fake.bundle_trust_result = {"ok": False, "skipped": False,
                                         "errors": ["bundle-entry-must-be-root-owned-not-writable:/Users/rent/Downloads/install-ai-tools.sh"],
                                         "filesChecked": 1}
        res = self.apply(select=self.sel4, run_id="run-root-untrusted")
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "blocked")
        self.assertIn("untrusted_payload", {b["code"] for b in res["blockers"]})
        self.assertEqual(self.fake.events, [], "root executor must not run an untrusted bundle")
        self.assertTrue(self.fx.sroot.is_dir())
        self.fake.bundle_trust_result = None

        self.fake.tenant_owner = (0, 0)
        self.fake.reset_events()
        res2 = self.apply(select=self.sel4, run_id="run-root-badhome")
        self.assertFalse(res2["ok"])
        self.assertEqual(res2["status"], "blocked")
        self.assertIn("root_executor_context_invalid", {b["code"] for b in res2["blockers"]})
        self.assertEqual(self.fake.events, [])
        self.assertTrue(self.fx.sroot.is_dir())

    def test_root_executor_console_build_is_blocked_without_prebuilt_app(self):
        self._make_root_executor()
        self.fake.swiftc = "/usr/bin/swiftc"
        rc, plan, _, _ = self.cli(["plan"] + self.base_args())
        self.assertEqual(rc, 2)
        codes = {b["code"] for b in plan["blockers"]}
        self.assertIn("console_build_not_supported_in_root_mode", codes)
        self.assertNotIn("reinstall-console-build", [st["id"] for st in plan["steps"]])
        # selecting AI+Antigravity only is fine in root mode
        rc2, plan2, _, _ = self.cli(["plan"] + self.base_args() + ["--select", ",".join(self.sel4)])
        self.assertEqual(rc2, 0, plan2.get("blockers"))

    # --- real deployment package consistency (read-only) ---
    def test_constants_match_real_deployment_package(self):
        installer = (REAL_BUNDLE / "install-ai-tools.sh").read_text(encoding="utf-8", errors="replace")
        anti = (REAL_BUNDLE / "install-antigravity.command").read_text(encoding="utf-8", errors="replace")
        for team in fr.TEAMS.values():
            self.assertIn(team, installer + anti, "expected Team ID missing from existing installers: %s" % team)
        for item in fr.ANTIGRAVITY:
            self.assertIn(item["sha256"], anti, "pinned Antigravity hash not found in install-antigravity.command")
        # parse the real bundle if it is present (no hashing of huge DMGs here; quick check only)
        if (REAL_BUNDLE / "payload" / "manifest.env").is_file():
            tmp_home = self.root / "real-home-check"
            tmp_home.mkdir()
            sys_real = fr.RealSystem(home=tmp_home, platform_name="Darwin", arch="arm64", uid=501, euid=501)
            bundle = fr.load_bundle(sys_real, REAL_BUNDLE)
            self.assertEqual(bundle.errors, [], "real payload manifest/checksums parsing failed")
            self.assertEqual(bundle.missing_files, [], "real package is missing files the tool expects")
            self.assertEqual(bundle.versions()["dsh"], "0.3.0-rc.2")
            self.assertEqual(bundle.versions()["codex"], "0.177.4")
            self.assertEqual(bundle.versions()["claude"], "2.1.347")
            self.assertEqual(bundle.versions()["node"], "24.24.0")
            quick = fr.check_payload_hashes(sys_real, bundle, full=False)
            self.assertTrue(quick["ok"], quick["mismatches"])
            # console has no prebuilt app in this package: that is exactly why console is blocked by default.
            self.assertFalse((REAL_BUNDLE / "rent-agent" / "mac-console" / "CATHE RENTAL.app").exists(),
                             "console prebuilt app now exists; update expectations/doc and test console-external path")


if __name__ == "__main__":
    unittest.main(verbosity=2)
