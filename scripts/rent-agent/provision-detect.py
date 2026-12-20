#!/usr/bin/env python3
"""正式检测 / provision 记录（只读探测；不读取或记录 token、密码、文件内容）。

输出与落盘：
- 记录写到 <state-dir>/detection/provision.json（0600，目录 0700），带 schema/版本、
  时间戳/过期时间、macOS/架构、受管工具版本与路径、layout/probe 结果、bundle 指纹、
  基线状态、敏感路径存在性、missing/blockers、result 与 recordHash。
- 任何缺日志 / schema/detector 版本不符 / recordHash 校验失败 / 已过期 / 上次 result=failed /
  layout、bundle、home、基线指纹变化 → 调用方判定必须完整重跑（fullReprovision）。
- 本文件仅收集探测结果；不负责卸载/重装（factory-reinstall.py）、不负责写凭据
  （factory-credentials.py）、不负责删除（factory-reset.py）。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import socket
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone

HERE = Path(__file__).resolve().parent
SCHEMA_VERSION = 1
KIND = "rent-agent-provision-record"
DETECTOR_VERSION = "provision-detect-1"
DEFAULT_TTL_HOURS = 168
TOOLS = ("codex", "claude", "dsh", "antigravity")
TOOL_LABELS = {"codex": "Codex", "claude": "Claude Code", "dsh": "DeepSeek Harness", "antigravity": "Antigravity"}
SENSITIVE_CANDIDATES = [
    ".dsh",
    ".dsh/.credentials.yaml",
    ".dsh/.env",
    ".dsh/sessions",
    ".dsh/profiles",
    ".dsh/skills",
    ".dsh/storages",
    "Library/Cookies",
    "Library/Cookies/Cookies.binarycookies",
    "Library/Containers/com.apple.Safari",
    "Library/Containers/com.apple.Safari/Data/Library/Cookies",
    "Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies",
    "Library/Safari",
    "Library/WebKit",
    "Library/Application Support/UURemote",
    "Library/Keychains",
]


class ValidationError(Exception):
    pass


def die(text):
    print(json.dumps({"ok": False, "error": text}, ensure_ascii=False), file=sys.stderr)
    raise SystemExit(2)


def same_path(a, b):
    return os.path.normcase(os.path.abspath(str(a))) == os.path.normcase(os.path.abspath(str(b)))
REQUIRED_BUNDLE_FILES = [
    "install-ai-tools.sh",
    "install-antigravity.command",
    "payload/manifest.env",
    "payload/SHA256SUMS",
    "payload/npm-cache.tar.gz",
    "payload/desktop/DSH-arm64.dmg",
    "payload/desktop/Codex-arm64.dmg",
    "payload/desktop/Claude-Desktop.dmg",
    "antigravity/Antigravity-IDE-arm64.dmg",
    "antigravity/Antigravity-Desktop-arm64.dmg",
]


def utcnow():
    return datetime.now(timezone.utc).replace(microsecond=0)


def iso(dt):
    return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def parse_iso(value):
    if not isinstance(value, str) or not value.endswith("Z"):
        raise ValueError("not UTC Z timestamp")
    return datetime.fromisoformat(value[:-1] + "+00:00")


def canonical_bytes(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    h = hashlib.sha256()
    with open(str(path), "rb") as handle:
        while True:
            chunk = handle.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def write_json_private(path, data, mode=0o600):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(str(path.parent), 0o700)
    except OSError:
        pass
    tmp = path.parent / ("." + path.name + ".tmp-" + str(os.getpid()))
    text = json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), mode)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(str(tmp), mode)
        os.replace(str(tmp), str(path))
    finally:
        if os.path.lexists(str(tmp)):
            try:
                os.unlink(str(tmp))
            except OSError:
                pass


def path_kind(path):
    try:
        st = os.lstat(str(path))
    except FileNotFoundError:
        return None
    import stat as _stat
    if _stat.S_ISLNK(st.st_mode):
        return "link"
    if _stat.S_ISDIR(st.st_mode):
        return "dir"
    if _stat.S_ISREG(st.st_mode):
        return "file"
    return "other"


def read_json_private(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except Exception:
        return None


def helper_cmd(helper, subcommand, home, bundle, test_fixture=False, system_prefix=None, fixture_probe=None):
    cmd = [sys.executable, str(helper), subcommand, "--home", str(home), "--bundle", str(bundle)]
    cmd.extend(["--select", "dsh,codex,claude,antigravity"])
    if test_fixture:
        cmd.append("--test-fixture")
        if system_prefix:
            cmd.extend(["--simulate-root", str(system_prefix)])
        if fixture_probe:
            cmd.extend(["--fixture-probe", str(fixture_probe)])
    return cmd


def run_json_helper(cmd, timeout=180, stdin_data=None):
    env = dict(os.environ)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    try:
        proc = subprocess.run(cmd, text=True, input=stdin_data, capture_output=True,
                              encoding="utf-8", errors="replace", env=env, timeout=timeout)
    except FileNotFoundError:
        return None, "helper_missing", None
    except subprocess.TimeoutExpired:
        return None, "helper_timeout", None
    lines = [line for line in (proc.stdout or "").splitlines() if line.strip()]
    data = None
    if lines:
        try:
            data = json.loads(lines[-1])
        except Exception:
            data = None
    if not isinstance(data, dict):
        return data, ("helper_invalid_json" if proc.returncode == 0 else "helper_no_json"), proc.returncode
    return data, None, proc.returncode


def parse_env_file(path):
    values = {}
    try:
        for line in Path(path).read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            values[key.strip()] = value.strip().strip("'\"")
    except OSError:
        pass
    return values


def inspect_bundle(bundle):
    bundle = Path(bundle)
    missing = []
    files = []
    for rel in REQUIRED_BUNDLE_FILES:
        p = bundle / Path(*rel.split("/"))
        if path_kind(p) != "file":
            missing.append(rel)
        else:
            st = os.lstat(str(p))
            if st.st_size <= 0:
                missing.append(rel + " (empty)")
            files.append({"path": rel, "size": st.st_size})
    # node tarball name follows payload manifest; accept any non-empty node tarball if exact name differs.
    node_dir = bundle / "payload" / "node"
    node_tars = []
    if node_dir.is_dir():
        try:
            node_tars = sorted(p.name for p in node_dir.iterdir()
                               if p.is_file() and p.name.startswith("node-v") and p.name.endswith(".tar.gz") and p.stat().st_size > 0)
        except OSError:
            node_tars = []
    if not node_tars:
        missing.append("payload/node/node-v*.tar.gz")
    manifest = parse_env_file(bundle / "payload" / "manifest.env")
    if manifest.get("ARCH") not in (None, "arm64"):
        missing.append("payload/manifest.env:ARCH!=arm64")
    if manifest.get("HAS_DSH_DESKTOP") not in (None, "1"):
        missing.append("payload/manifest.env:HAS_DSH_DESKTOP!=1")
    h = hashlib.sha256()
    for rel in ("payload/manifest.env", "payload/SHA256SUMS", "install-ai-tools.sh", "install-antigravity.command"):
        p = bundle / Path(*rel.split("/"))
        if p.is_file() and not p.is_symlink():
            h.update(rel.encode("utf-8") + b"\0" + sha256_file(p).encode("ascii") + b"\0")
    for item in files:
        h.update((item["path"] + ":" + str(item["size"])).encode("utf-8") + b"\0")
    for name in node_tars:
        h.update(("node:" + name).encode("utf-8") + b"\0")
    return {
        "path": str(bundle.resolve()) if bundle.exists() else str(bundle),
        "ok": not missing,
        "missing": missing,
        "manifest": {k: manifest.get(k) for k in ("ARCH", "NODE_VERSION", "DSH_VERSION", "CODEX_CLI_VERSION", "CLAUDE_CLI_VERSION", "HAS_DSH_DESKTOP")},
        "filesChecked": len(files) + len(node_tars),
        "fingerprint": h.hexdigest(),
    }


def inspect_layout(layout_path, baseline_roots=None):
    layout_path = Path(layout_path)
    result = {"path": str(layout_path.resolve()) if layout_path.exists() else str(layout_path), "sha256": None,
              "ready": False, "verifiedTools": {}, "baselineRoots": [], "missingTools": list(TOOLS), "errors": []}
    try:
        raw = layout_path.read_bytes()
        data = json.loads(raw.decode("utf-8"))
        result["sha256"] = sha256_bytes(raw)
    except Exception as exc:
        result["errors"].append("layout-unreadable:" + type(exc).__name__)
        return result
    if not isinstance(data, dict) or data.get("schemaVersion") != 1 or data.get("kind") != "rent-agent-extension-layouts":
        result["errors"].append("layout-schema")
        return result
    tools = data.get("tools")
    if not isinstance(tools, dict):
        result["errors"].append("layout-tools")
        return result
    verified = {}
    for tool in TOOLS:
        entries = tools.get(tool) or []
        good = []
        for entry in entries:
            if isinstance(entry, dict) and isinstance(entry.get("path"), str) and entry.get("status") == "mac-verified":
                good.append(entry["path"])
        if good:
            verified[tool] = sorted(set(good))
    result["verifiedTools"] = verified
    result["missingTools"] = [t for t in TOOLS if t not in verified]
    if baseline_roots:
        chosen = []
        for raw_root in baseline_roots:
            if "=" not in raw_root:
                result["errors"].append("baseline-root-syntax")
                continue
            tool, rel = raw_root.split("=", 1)
            if tool not in TOOLS or rel not in verified.get(tool, []):
                result["errors"].append("baseline-root-not-mac-verified:" + raw_root)
            else:
                chosen.append({"tool": tool, "path": rel})
        if not chosen:
            result["errors"].append("baseline-roots-empty")
        # 所有四工具都必须至少有一个被选中且 verified 的根。
        for tool in TOOLS:
            if not any(c["tool"] == tool for c in chosen):
                result["missingTools"].append(tool)
        result["baselineRoots"] = chosen
    else:
        chosen = [{"tool": tool, "path": rel} for tool in TOOLS for rel in verified.get(tool, [])]
        result["baselineRoots"] = chosen
    result["missingTools"] = sorted(set(result["missingTools"]))
    result["ready"] = (not result["missingTools"]) and (not result["errors"]) and bool(result["baselineRoots"])
    return result


def probe_extensions(home, layout_path, baseline_script):
    cmd = [sys.executable, str(baseline_script), "probe", "--home", str(home), "--layout", str(layout_path)]
    data, err, rc = run_json_helper(cmd, timeout=120)
    if err or not data:
        return {"ok": False, "error": err or "probe_failed", "roots": []}
    return {"ok": data.get("ok") is True, "roots": data.get("roots", []), "note": data.get("note", "")}


def inspect_baseline(home, baseline_store, layout_path, baseline_roots, allow_user_owned=False,
                     test_fixture=False, baseline_script=None):
    store = Path(baseline_store)
    manifest = store / "manifest.json"
    backup = store / "backup"
    result = {"store": str(store), "manifest": str(manifest), "backup": str(backup), "valid": False,
              "manifestSha256": None, "drift": None, "dryRun": None, "errors": []}
    if path_kind(manifest) != "file" or path_kind(backup) != "dir":
        result["errors"].append("baseline-missing")
        return result
    try:
        result["manifestSha256"] = sha256_file(manifest)
    except OSError as exc:
        result["errors"].append("baseline-unreadable:" + type(exc).__name__)
        return result
    baseline_script = baseline_script or (HERE / "extension-baseline.py")
    cmd = [sys.executable, str(baseline_script), "reconcile", "--home", str(home),
           "--manifest", str(manifest), "--backup", str(backup)]
    if allow_user_owned:
        cmd.append("--allow-user-owned-manifest")
    data, err, rc = run_json_helper(cmd, timeout=120)
    result["dryRun"] = data if isinstance(data, dict) else None
    if err or rc != 0 or not isinstance(data, dict) or data.get("ok") is not True:
        result["errors"].append("baseline-invalid:" + (err or "reconcile_failed"))
        return result
    result["valid"] = True
    result["drift"] = any(bool(data.get(k)) for k in ("remove", "rmdir", "restore", "restore_content", "restore_dirs", "create_root"))
    return result


def _blocker_text(item):
    if isinstance(item, dict):
        code = item.get("code") or item.get("errorCode") or "reinstall"
        msg = item.get("message") or item.get("detail") or item.get("component") or ""
        return (str(code) + (":" + str(msg) if msg else "")).strip()
    return str(item)


def inspect_tools(home, bundle, helper, test_fixture=False, system_prefix=None, fixture_probe=None, timeout=180):
    helper = Path(helper)
    result = {"helper": str(helper), "helperOk": False, "installed": False, "allPresent": False,
              "managed": False, "tools": [], "apps": [], "missing": [], "blockers": [], "rawOk": False}
    if not helper.is_file():
        result["blockers"].append("reinstall-helper-missing")
        return result
    data, err, rc = run_json_helper(helper_cmd(helper, "inspect", home, bundle, test_fixture, system_prefix, fixture_probe), timeout=timeout)
    if err or not isinstance(data, dict):
        result["blockers"].append("reinstall-inspect:" + (err or "invalid"))
        return result
    # 能解析出工具列表就说明 inspect 本身可用；ok=false 可能只是“当前缺失/不健康”，
    # 那是 from-zero 需要重装的原因，不应被当成无法执行检测的 blocker。
    result["helperOk"] = True
    result["rawOk"] = data.get("ok") is True
    items = data.get("tools")
    apps = data.get("apps", [])
    if not isinstance(items, list):
        result["blockers"].append("reinstall-inspect:tools-missing")
        return result
    norm = []
    for item in list(items) + list(apps if isinstance(apps, list) else []):
        if not isinstance(item, dict):
            continue
        norm.append({
            "id": str(item.get("id", "")),
            "label": str(item.get("label", item.get("name", item.get("id", "")))),
            "kind": str(item.get("kind", "app" if item in (apps if isinstance(apps, list) else []) else "tool")),
            "present": bool(item.get("present")),
            "managed": bool(item.get("managed", item.get("present") and data.get("managed", False))),
            "managedState": item.get("managedState"),
            "health": item.get("health"),
            "version": item.get("version"),
            "path": item.get("path"),
        })
    result["tools"] = norm
    result["apps"] = apps if isinstance(apps, list) else []
    result["missing"] = sorted(set(list(data.get("missing") or [])))
    result["blockers"] = [_blocker_text(b) for b in (data.get("blockers") or [])]
    # helper 的 healthy 表示选中组件的必需产物健康（CLI 版本/app 签名等）；缺失旧字段时退回逐项 present。
    healthy = data.get("healthy")
    if isinstance(healthy, bool):
        result["allPresent"] = healthy and not result["missing"]
    else:
        result["allPresent"] = bool(norm) and all(t["present"] for t in norm) and not result["missing"]
    result["installed"] = bool(data.get("installed", result["allPresent"]))
    result["managed"] = bool(data.get("managed", False))
    if result["allPresent"] and not result["managed"]:
        result["blockers"].append("unmanaged-tool-present")
    return result


def sensitive_probe(home):
    home = Path(home)
    out = []
    for rel in SENSITIVE_CANDIDATES:
        p = home / Path(*rel.split("/"))
        kind = path_kind(p)
        item = {"path": rel, "exists": kind is not None, "kind": kind}
        if kind == "dir":
            try:
                item["entries"] = len(os.listdir(str(p)))
            except OSError:
                item["entries"] = None
        out.append(item)
    return out


def collect_detection(home, layout_path, bundle, baseline_store, reinstall_helper, baseline_script=None,
                      test_fixture=False, system_prefix=None, baseline_roots=None, ttl_hours=DEFAULT_TTL_HOURS,
                      now=None, inspector=None, allow_user_owned_baseline=False, fixture_probe=None):
    home = Path(home)
    now = now or utcnow()
    baseline_script = baseline_script or (HERE / "extension-baseline.py")
    layout = inspect_layout(layout_path, baseline_roots)
    bundle_info = inspect_bundle(bundle)
    baseline = inspect_baseline(home, baseline_store, layout_path, baseline_roots,
                                allow_user_owned=allow_user_owned_baseline or test_fixture, test_fixture=test_fixture,
                                baseline_script=baseline_script)
    ext_probe = probe_extensions(home, layout_path, baseline_script)
    tools = inspector if inspector is not None else inspect_tools(home, bundle, reinstall_helper, test_fixture, system_prefix, fixture_probe)
    sensitive = sensitive_probe(home)
    missing = []
    blockers = []
    if layout["errors"] or not layout["ready"]:
        blockers.append("extension-layout-unverified:" + ",".join(layout["missingTools"]) if layout["missingTools"] else "extension-layout-invalid")
    if bundle_info["missing"]:
        blockers.append("bundle-incomplete:" + ",".join(bundle_info["missing"][:6]))
    blockers.extend(tools.get("blockers") or [])
    missing.extend(tools.get("missing") or [])
    if not baseline["valid"]:
        missing.append("extension-baseline")
    if not ext_probe.get("ok"):
        blockers.append("extension-probe-failed")
    if not tools.get("allPresent"):
        for tool in TOOLS:
            if tool not in [t["id"].split("-")[0] for t in tools.get("tools", []) if t.get("present")]:
                if tool not in [m.split(":")[0] for m in missing]:
                    missing.append("tool:" + tool)
    missing = sorted(set(missing))
    blockers = list(dict.fromkeys(blockers))
    result = "passed" if (not missing and not blockers) else "failed"
    payload = {
        "kind": KIND,
        "schemaVersion": SCHEMA_VERSION,
        "detectorVersion": DETECTOR_VERSION,
        "createdAt": iso(now),
        "expiresAt": iso(now + timedelta(hours=ttl_hours)),
        "ttlHours": ttl_hours,
        "home": str(home.resolve()),
        "host": socket.gethostname(),
        "platform": {"system": platform.system(), "release": platform.release(), "machine": platform.machine(),
                     "macosVersion": platform.mac_ver()[0] or None},
        "layout": {"path": layout["path"], "sha256": layout["sha256"], "ready": layout["ready"],
                   "missingTools": layout["missingTools"], "baselineRoots": layout["baselineRoots"]},
        "bundle": {"path": bundle_info["path"], "fingerprint": bundle_info["fingerprint"],
                   "manifest": bundle_info["manifest"], "filesChecked": bundle_info["filesChecked"],
                   "missing": bundle_info["missing"]},
        "tools": {"helperOk": tools.get("helperOk", False), "allPresent": tools.get("allPresent", False),
                  "installed": tools.get("installed", False), "managed": tools.get("managed", False),
                  "items": tools.get("tools", []), "apps": tools.get("apps", []),
                  "missing": tools.get("missing", []), "blockers": tools.get("blockers", [])},
        "extensions": ext_probe,
        "baseline": {"store": baseline["store"], "manifest": baseline["manifest"], "backup": baseline["backup"],
                     "valid": baseline["valid"], "manifestSha256": baseline["manifestSha256"],
                     "drift": baseline.get("drift"), "errors": baseline["errors"]},
        "sensitive": sensitive,
        "missing": missing,
        "blockers": blockers,
        "result": result,
        "secretsIncluded": False,
    }
    digest = sha256_bytes(canonical_bytes(payload))
    payload["recordHash"] = digest
    return payload


def validate_record(record, expected, now=None):
    """校验上一次 provision 记录是否仍可信；不修改任何东西。返回 {valid, reasons, fullReprovision}。"""
    now = now or utcnow()
    reasons = []
    if not isinstance(record, dict):
        return {"valid": False, "reasons": ["missing"], "fullReprovision": True}
    if record.get("kind") != KIND or record.get("schemaVersion") != SCHEMA_VERSION:
        reasons.append("schema-mismatch")
    if record.get("detectorVersion") != DETECTOR_VERSION:
        reasons.append("detector-version-mismatch")
    got_hash = record.get("recordHash")
    body = {k: v for k, v in record.items() if k != "recordHash"}
    if not isinstance(got_hash, str) or got_hash != sha256_bytes(canonical_bytes(body)):
        reasons.append("record-hash-mismatch")
    if record.get("result") != "passed":
        reasons.append("last-detection-failed")
    if record.get("missing"):
        reasons.append("last-detection-missing")
    if record.get("blockers"):
        reasons.append("last-detection-blockers")
    try:
        created = parse_iso(record.get("createdAt"))
        expires = parse_iso(record.get("expiresAt"))
        if created > now + timedelta(minutes=5):
            reasons.append("created-in-future")
        if expires <= now:
            reasons.append("expired")
        if created > now or (expires - created) > timedelta(hours=DEFAULT_TTL_HOURS * 4):
            reasons.append("ttl-invalid")
    except Exception:
        reasons.append("timestamp-invalid")
    if record.get("home") != str(Path(expected["home"]).resolve()):
        reasons.append("home-mismatch")
    if record.get("layout", {}).get("sha256") != expected.get("layoutSha256"):
        reasons.append("layout-changed")
    if not record.get("layout", {}).get("ready"):
        reasons.append("layout-not-ready")
    if record.get("layout", {}).get("baselineRoots") != expected.get("baselineRoots"):
        reasons.append("baseline-roots-changed")
    if record.get("bundle", {}).get("fingerprint") != expected.get("bundleFingerprint"):
        reasons.append("bundle-changed")
    rec_platform = record.get("platform", {})
    exp_platform = expected.get("platform") or {}
    if rec_platform.get("system") != exp_platform.get("system") or rec_platform.get("machine") != exp_platform.get("machine"):
        reasons.append("platform-changed")
    if not expected.get("baselineValid") or record.get("baseline", {}).get("valid") is not True \
            or record.get("baseline", {}).get("manifestSha256") != expected.get("baselineSha256"):
        reasons.append("baseline-changed-or-missing")
    return {"valid": not reasons, "reasons": reasons, "fullReprovision": bool(reasons)}


def build_expected(home, layout_path, bundle, baseline_store, baseline_roots=None, test_fixture=False,
                   baseline_script=None, allow_user_owned_baseline=False):
    layout = inspect_layout(layout_path, baseline_roots)
    bundle_info = inspect_bundle(bundle)
    baseline = inspect_baseline(home, baseline_store, layout_path, baseline_roots,
                                allow_user_owned=allow_user_owned_baseline or test_fixture,
                                test_fixture=test_fixture, baseline_script=baseline_script)
    return {
        "home": str(Path(home).resolve()),
        "layoutSha256": layout["sha256"],
        "layoutReady": layout["ready"],
        "layout": layout,
        "baselineRoots": layout["baselineRoots"],
        "bundleFingerprint": bundle_info["fingerprint"],
        "bundle": bundle_info,
        "baselineValid": baseline["valid"],
        "baselineSha256": baseline["manifestSha256"],
        "baseline": baseline,
        "platform": {"system": platform.system(), "machine": platform.machine()},
    }


def record_path(state_dir):
    return Path(state_dir) / "detection" / "provision.json"


def load_record(state_dir):
    return read_json_private(record_path(state_dir))


def detect_and_record(state_dir, **kwargs):
    home = Path(kwargs.get("home"))
    expected = build_expected(home, kwargs.get("layout_path"), kwargs.get("bundle"), kwargs.get("baseline_store"),
                              kwargs.get("baseline_roots"), bool(kwargs.get("test_fixture")),
                              kwargs.get("baseline_script"), bool(kwargs.get("allow_user_owned_baseline")))
    previous = load_record(state_dir)
    prev_validation = validate_record(previous, expected, kwargs.get("now"))
    fresh = collect_detection(**kwargs)
    write_json_private(record_path(state_dir), fresh, 0o600)
    return {"record": fresh, "previousValidation": prev_validation, "expected": expected}


def main():
    parser = argparse.ArgumentParser(description="租客机 provision 检测（只读，写受保护检测记录）")
    parser.add_argument("--home", required=True)
    parser.add_argument("--state-dir", required=True)
    parser.add_argument("--layout", default=str(HERE / "extension-layouts.catalog.json"))
    parser.add_argument("--baseline-store", default=None)
    parser.add_argument("--bundle", required=True)
    parser.add_argument("--reinstall-helper", default=str(HERE / "factory-reinstall.py"))
    parser.add_argument("--baseline-script", default=str(HERE / "extension-baseline.py"))
    parser.add_argument("--baseline-root", action="append", default=[])
    parser.add_argument("--ttl-hours", type=int, default=DEFAULT_TTL_HOURS)
    parser.add_argument("--test-fixture", action="store_true")
    parser.add_argument("--system-root", default=None)
    parser.add_argument("--fixture-probe", default=None)
    parser.add_argument("--now", default=None, help="仅测试：ISO UTC 时间")
    args = parser.parse_args()
    if not args.test_fixture:
        # 生产检测日志必须由 root-only 可信执行上下文写入；租客可写 JSON 不能作为已清理证据。
        if sys.platform != "darwin":
            die("provision detection production mode only supports macOS (Darwin)")
        if not (hasattr(os, "geteuid") and os.geteuid() == 0):
            die("provision detection production mode requires root (root-owned code/state/layout/bundle)")
        state = Path(args.state_dir)
        if state == Path("/") or state == Path("/Users"):
            die("unsafe state dir")
        if state.exists() or state.is_symlink():
            st = os.lstat(str(state))
            import stat as _stat
            if _stat.S_ISLNK(st.st_mode) or not _stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or (st.st_mode & 0o077):
                die("state dir must be a root-owned 0700 directory")
        else:
            parent = state.parent
            while not parent.exists() and parent != parent.parent:
                parent = parent.parent
            st = os.lstat(str(parent))
            if st.st_uid != 0 or (st.st_mode & 0o022):
                die("state dir parent must be root-owned and not group/other writable")
        for label, p, is_dir in (("layout", Path(args.layout), False), ("bundle", Path(args.bundle), True)):
            st = os.lstat(str(p))
            import stat as _stat
            if st.st_uid != 0 or (st.st_mode & 0o022):
                die(label + " must be root-owned and not group/other writable")
        helper = Path(args.reinstall_helper)
        if helper.exists():
            st = os.lstat(str(helper))
            if st.st_uid != 0 or (st.st_mode & 0o022):
                die("reinstall helper must be root-owned and not writable by tenant")
    state_dir = Path(args.state_dir)
    baseline_store = args.baseline_store or str(state_dir / "baseline")
    now = parse_iso(args.now) if args.now else utcnow()
    result = detect_and_record(
        state_dir, home=args.home, layout_path=args.layout, bundle=args.bundle,
        baseline_store=baseline_store, reinstall_helper=args.reinstall_helper,
        baseline_script=args.baseline_script, test_fixture=args.test_fixture,
        system_prefix=args.system_root, fixture_probe=args.fixture_probe, baseline_roots=args.baseline_root or None,
        ttl_hours=args.ttl_hours, now=now,
        allow_user_owned_baseline=args.test_fixture,
    )
    print(json.dumps({"ok": result["record"]["result"] == "passed", "action": "detect",
                      "recordPath": str(record_path(state_dir)),
                      "record": result["record"],
                      "previousValidation": result["previousValidation"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
