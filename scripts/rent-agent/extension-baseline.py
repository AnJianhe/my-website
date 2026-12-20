#!/usr/bin/env python3
"""安装时技能/插件基线：只保留基线内未改动内容，恢复被改的基线，删除后来添加项。

设计边界（详见 EXTENSION-BASELINE.md）：
- 只作用于 manifest 声明的工具扩展根；不遍历整个 HOME。
- record 拒绝任何符号链接（含指向根内/根外的链接）；reconcile 不跟随链接，
  租客新增链接只删链接本身，租客把基线路径替换成链接时删除链接并恢复原文件。
- record 的可信目录必须来自 --layout；默认源码自带 catalog 全部标记为
  未在目标 Mac 实机验证，未加 --allow-unverified-layout 时拒绝记录。
- 生产 reconcile 要求 manifest、备份目录与备份文件归属 root 且组/其他不可写；
  测试必须显式 --allow-user-owned-manifest。reconcile 拒绝以 root 运行。
- reconcile 默认 dry-run；--apply 才改动。路径以 fd + O_NOFOLLOW 方式在 POSIX
  上操作（Windows 仅路径级回退，用于隔离测试）；结束后逐项校验，失败绝不报成功。
- 本工具只处理技能/插件文件层，不处理账号凭据/会话；后者仍在 reset-macos.sh。
"""
from __future__ import annotations

import argparse
import errno
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import secrets
import shutil
import stat
import sys
import tempfile
import time

SCHEMA = 2
KIND = "rent-agent-extension-baseline"
ALLOWED_TOOLS = ("codex", "claude", "dsh", "antigravity")
# reconcile 只接受目录证据表里出现过的候选路径；显式常量避免坏 manifest 指向任意 HOME 子目录。
ALLOWED_MANIFEST_ROOTS = frozenset({
    ".agents/skills",
    ".codex/skills",
    ".codex/plugins",
    ".claude/skills",
    ".claude/plugins",
    ".dsh/skills",
    ".dsh/plugins",
    ".dsh/profiles",
    ".gemini/config/skills",
    ".gemini/config/plugins",
    ".gemini/antigravity/skills",
    ".gemini/antigravity-cli/skills",
    ".gemini/skills",
})
HEX = frozenset("0123456789abcdef")
O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
O_CLOEXEC = getattr(os, "O_CLOEXEC", 0)
O_BINARY = getattr(os, "O_BINARY", 0)
POSIX_FD = os.name == "posix" and bool(O_NOFOLLOW) and bool(O_DIRECTORY)
IO_REPARSE_TAG_MOUNT_POINT = getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", 0xA0000003)
IO_REPARSE_TAG_SYMLINK = getattr(stat, "IO_REPARSE_TAG_SYMLINK", 0xA000000C)


class ValidationError(Exception):
    pass


def die(text):
    print(json.dumps({"ok": False, "error": text}, ensure_ascii=False), file=sys.stderr)
    raise SystemExit(2)


def is_root():
    return hasattr(os, "geteuid") and os.geteuid() == 0


def is_link_stat(st):
    """符号链接或 Windows junction / 其他 reparse point 都按链接处理。"""
    if stat.S_ISLNK(st.st_mode):
        return True
    tag = getattr(st, "st_reparse_tag", 0)
    return bool(tag) and tag in (IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK)


def is_junction_stat(st):
    return (not stat.S_ISLNK(st.st_mode)) and getattr(st, "st_reparse_tag", 0) == IO_REPARSE_TAG_MOUNT_POINT


def w_remove_link_path(path):
    st = os.lstat(str(path))
    if is_junction_stat(st):
        os.rmdir(str(path))
    else:
        os.unlink(str(path))


def layout_default_path():
    return Path(__file__).resolve().with_name("extension-layouts.catalog.json")


def safe_rel_ok(rel):
    """仅接受规范 POSIX 相对路径：无绝对路径、无 . / ..、无反斜杠、无空段。"""
    if not isinstance(rel, str) or not rel or "\\" in rel or "\x00" in rel:
        return False
    parts = rel.split("/")
    return all(part not in ("", ".", "..") for part in parts)


def safe_rel_join(base, rel):
    if not safe_rel_ok(rel):
        raise ValidationError("invalid relative path")
    return Path(base).joinpath(*rel.split("/"))


def canonical_home(value):
    path = Path(value)
    try:
        return path.resolve(strict=True)
    except Exception as exc:
        raise ValidationError("HOME cannot be resolved: " + type(exc).__name__)


def same_path(a, b):
    return os.path.normcase(os.path.abspath(str(a))) == os.path.normcase(os.path.abspath(str(b)))


def check_trusted_file(path, allow_user_owned, what):
    """生产：普通文件、非符号链接、属主 root、组/其他不可写、nlink=1。"""
    try:
        st = os.lstat(path)
    except OSError as exc:
        raise ValidationError(f"{what} missing: {type(exc).__name__}")
    if is_link_stat(st) or not stat.S_ISREG(st.st_mode):
        raise ValidationError(f"{what} must be a regular file, not symlink/other")
    if os.name == "posix" and not allow_user_owned:
        if st.st_uid != 0:
            raise ValidationError(f"{what} must be owned by root")
        if st.st_mode & 0o022:
            raise ValidationError(f"{what} must not be group/other writable")
        if st.st_nlink != 1:
            raise ValidationError(f"{what} must not be hard-linked")
    return st


def check_trusted_dir(path, allow_user_owned, what):
    try:
        st = os.lstat(path)
    except OSError as exc:
        raise ValidationError(f"{what} missing: {type(exc).__name__}")
    if is_link_stat(st) or not stat.S_ISDIR(st.st_mode):
        raise ValidationError(f"{what} must be a real directory, not symlink/other")
    if os.name == "posix" and not allow_user_owned:
        if st.st_uid != 0:
            raise ValidationError(f"{what} must be owned by root")
        if st.st_mode & 0o022:
            raise ValidationError(f"{what} must not be group/other writable")
    return st


def check_chain_no_symlink(home, rel):
    """逐段 lstat 检查 HOME 下的相对目录链，返回 'present' / 'absent'；链接/非目录抛错。"""
    cur = Path(home)
    for idx, part in enumerate(rel.split("/")):
        cur = cur / part
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            return "absent"
        if is_link_stat(st):
            raise ValidationError(f"symbolic link in root path: {rel}")
        if not stat.S_ISDIR(st.st_mode):
            if idx == len(rel.split("/")) - 1:
                raise ValidationError(f"root is not a real directory: {rel}")
            raise ValidationError(f"non-directory in root path: {rel}")
    return "present"


def hash_fd(fd):
    h = hashlib.sha256()
    size = 0
    while True:
        chunk = os.read(fd, 1024 * 1024)
        if not chunk:
            break
        h.update(chunk)
        size += len(chunk)
    return h.hexdigest(), size


def read_regular_nofollow(path, expected_stat=None):
    """读取普通文件并做 O_NOFOLLOW + fstat 身份比对。返回 sha,size,mode,stat。"""
    flags = os.O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_BINARY
    lstat_before = expected_stat if expected_stat is not None else os.lstat(path)
    if not stat.S_ISREG(lstat_before.st_mode) or is_link_stat(lstat_before):
        raise ValidationError("not a regular file")
    fd = os.open(str(path), flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValidationError("opened object is not a regular file")
        if (st.st_dev, st.st_ino, st.st_size) != (lstat_before.st_dev, lstat_before.st_ino, lstat_before.st_size):
            raise ValidationError("file changed while reading (identity mismatch)")
        sha, size = hash_fd(fd)
        if size != st.st_size:
            raise ValidationError("file changed while reading (size mismatch)")
        return sha, size, stat.S_IMODE(st.st_mode), st
    finally:
        os.close(fd)


def load_json_file(path, allow_user_owned, what):
    check_trusted_file(path, allow_user_owned, what)
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except ValidationError:
        raise
    except Exception:
        raise ValidationError(f"{what} is not valid JSON")


def load_layout(path, allow_unverified, allow_user_owned):
    data = load_json_file(path, allow_user_owned, "layout")
    if not isinstance(data, dict) or data.get("schemaVersion") != 1 or data.get("kind") != "rent-agent-extension-layouts":
        raise ValidationError("unsupported layout schema")
    tools = data.get("tools")
    if not isinstance(tools, dict):
        raise ValidationError("layout tools must be an object")
    entries = {}
    for tool, items in tools.items():
        if tool not in ALLOWED_TOOLS or not isinstance(items, list):
            raise ValidationError("invalid tool in layout")
        for item in items:
            if not isinstance(item, dict):
                raise ValidationError("invalid layout entry")
            rel = item.get("path")
            if not safe_rel_ok(rel) or rel not in ALLOWED_MANIFEST_ROOTS:
                raise ValidationError("unsafe or unknown path in layout: " + repr(rel))
            status = item.get("status")
            if status not in ("mac-verified", "docs-only", "unverified"):
                raise ValidationError("invalid verification status in layout")
            if (tool, rel) in entries:
                raise ValidationError("duplicate layout entry")
            if not allow_unverified and status != "mac-verified":
                raise ValidationError(
                    "layout entry is not mac-verified: %s=%s (%s); confirm on target Mac first" % (tool, rel, status)
                )
            entries[(tool, rel)] = item
    return data, entries


def probe(args):
    """只读盘点候选扩展目录：不读取文件内容、不记录、不写任何东西，供 Mac 实机确认目录。"""
    home = canonical_home(args.home)
    if not home.is_dir():
        raise ValidationError("HOME must be a directory")
    _, entries = load_layout(args.layout, True, True)
    result = []
    for (tool, rel), entry in sorted(entries.items()):
        item = {"tool": tool, "path": rel, "layoutStatus": entry.get("status"), "evidence": entry.get("evidence", "")}
        try:
            state = check_chain_no_symlink(home, rel)
        except ValidationError as exc:
            item.update({"state": "blocked", "detail": str(exc)})
            result.append(item)
            continue
        if state == "absent":
            item["state"] = "absent"
            result.append(item)
            continue
        root = safe_rel_join(home, rel)
        counts = {"dirs": 0, "files": 0, "symlinks": 0, "special": 0, "topLevel": []}
        try:
            names = sorted(os.listdir(str(root)))
            counts["topLevel"] = names[:40]
            stack = [root]
            while stack:
                current = stack.pop()
                with os.scandir(str(current)) as scan:
                    for child in scan:
                        st = os.lstat(str(child.path))
                        if is_link_stat(st):
                            counts["symlinks"] += 1
                        elif stat.S_ISDIR(st.st_mode):
                            counts["dirs"] += 1
                            stack.append(Path(child.path))
                        elif stat.S_ISREG(st.st_mode):
                            counts["files"] += 1
                        else:
                            counts["special"] += 1
            item.update({"state": "present", **counts})
        except OSError as exc:
            item.update({"state": "error", "detail": type(exc).__name__})
        result.append(item)
    print(json.dumps({
        "ok": True, "action": "probe", "dryRun": True, "home": str(home),
        "countsOnlyNoContent": True, "roots": result,
        "note": "只读盘点，不代表已确认这些目录一定是目标工具的真实/唯一用户扩展位置；需在目标 Mac 上结合首次启动/安装行为与工具设置核实。",
    }, ensure_ascii=False))


def parse_root_args(raw_roots, layout_entries, allow_unverified):
    chosen = {}
    for raw in raw_roots:
        if "=" not in raw:
            raise ValidationError("--root must be TOOL=PATH")
        tool, value = raw.split("=", 1)
        if tool not in ALLOWED_TOOLS:
            raise ValidationError("unknown tool: " + tool)
        if not safe_rel_ok(value) or value not in ALLOWED_MANIFEST_ROOTS:
            raise ValidationError("unsafe or unknown extension root: " + value)
        if (tool, value) not in layout_entries:
            raise ValidationError("root not declared in layout for %s: %s" % (tool, value))
        entry = layout_entries[(tool, value)]
        if not allow_unverified and entry.get("status") != "mac-verified":
            raise ValidationError("root is not mac-verified: %s=%s" % (tool, value))
        chosen.setdefault(value, set()).add(tool)
    if not chosen:
        raise ValidationError("at least one --root is required")
    return [{"path": rel, "tools": sorted(tools)} for rel, tools in sorted(chosen.items())]


def scan_tree_for_record(root, rel_prefix=""):
    """record 用只读扫描：拒绝符号链接与特殊文件；文件哈希在打开后按 fstat 复核。"""
    result = {"dirs": [], "files": {}}
    stack = [(Path(root), rel_prefix)]
    while stack:
        current, prefix = stack.pop()
        with os.scandir(current) as entries:
            for entry in entries:
                p = Path(entry.path)
                rel = (prefix + "/" + entry.name) if prefix else entry.name
                if not safe_rel_ok(rel):
                    raise ValidationError("unsafe name in extension root")
                # Windows 的 DirEntry.stat 来自 FindFirstFile，st_ino/st_dev 可能是 0；
                # 统一用 lstat 取得可与 fstat 比对的身份。
                st = os.lstat(str(p))
                if is_link_stat(st):
                    raise ValidationError("符号链接不在基线支持范围，拒绝记录：" + rel)
                if stat.S_ISDIR(st.st_mode):
                    result["dirs"].append(rel)
                    stack.append((p, rel))
                elif stat.S_ISREG(st.st_mode):
                    sha, size, mode, _ = read_regular_nofollow(p, st)
                    result["files"][rel] = {"sha256": sha, "size": size, "mode": mode}
                else:
                    raise ValidationError("unsupported special file in extension root: " + rel)
    result["dirs"].sort()
    return result


def write_backup_file(backup_dir, source, meta, readable=False):
    sha = meta["sha256"]
    target = backup_dir / sha
    if sha in getattr(write_backup_file, "_seen", set()):
        if target.is_symlink() or not target.is_file():
            raise ValidationError("backup staging collision")
        return
    flags = os.O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_BINARY
    src_fd = os.open(str(source), flags)
    tmp_path = None
    try:
        st = os.fstat(src_fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValidationError("source is not a regular file")
        tmp_path = backup_dir / (sha + ".part-" + secrets.token_hex(6))
        out_fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_EXCL | O_NOFOLLOW | O_CLOEXEC | O_BINARY, 0o600)
        h = hashlib.sha256()
        size = 0
        try:
            while True:
                chunk = os.read(src_fd, 1024 * 1024)
                if not chunk:
                    break
                h.update(chunk)
                size += len(chunk)
                view = memoryview(chunk)
                while view:
                    written = os.write(out_fd, view)
                    if written <= 0:
                        raise ValidationError("short write while backing up")
                    view = view[written:]
            os.fsync(out_fd)
        finally:
            os.close(out_fd)
        if h.hexdigest() != sha or size != meta["size"]:
            raise ValidationError("source changed while recording baseline")
        os.chmod(str(tmp_path), 0o644 if readable else 0o600)
        os.replace(str(tmp_path), str(target))
        tmp_path = None
        write_backup_file._seen = getattr(write_backup_file, "_seen", set()) | {sha}
    finally:
        os.close(src_fd)
        if tmp_path is not None:
            try:
                os.unlink(str(tmp_path))
            except OSError:
                pass


def record(args):
    home = canonical_home(args.home)
    if not home.is_dir() or home.is_symlink():
        raise ValidationError("HOME must be a real directory")
    manifest_path = Path(args.manifest)
    backup_path = Path(args.backup)
    if os.path.lexists(str(manifest_path)) or os.path.lexists(str(backup_path)):
        raise ValidationError("manifest or backup already exists; refusing to overwrite baseline")
    if not manifest_path.parent.exists() or not backup_path.parent.exists():
        raise ValidationError("manifest/backup parent directory must already exist")
    if os.name == "posix" and not args.allow_user_owned_manifest and not is_root():
        raise ValidationError("record must run as root (or use --allow-user-owned-manifest only for isolated tests)")
    allow_user_owned = bool(args.allow_user_owned_manifest)
    check_trusted_file(args.layout, allow_user_owned, "layout")
    _, layout_entries = load_layout(args.layout, args.allow_unverified_layout, allow_user_owned)
    selected = parse_root_args(args.root, layout_entries, args.allow_unverified_layout)
    check_trusted_dir(manifest_path.parent, allow_user_owned, "manifest parent")
    check_trusted_dir(backup_path.parent, allow_user_owned, "backup parent")

    write_backup_file._seen = set()
    scan_results = []
    backup_stage = None
    manifest_tmp = None
    try:
        backup_stage = Path(tempfile.mkdtemp(prefix=".rent-agent-baseline-backup.", dir=str(backup_path.parent)))
        os.chmod(str(backup_stage), 0o755 if args.backup_readable else 0o700)
        for selected_root in selected:
            rel = selected_root["path"]
            state = check_chain_no_symlink(home, rel)
            if state == "absent":
                result = {"dirs": [], "files": {}}
                present = False
            else:
                root = safe_rel_join(home, rel)
                if root.is_symlink() or not root.is_dir():
                    raise ValidationError("extension root must be a real directory: " + rel)
                result = scan_tree_for_record(root, "")
                present = True
                for relp, meta in sorted(result["files"].items()):
                    if not safe_rel_ok(relp):
                        raise ValidationError("unsafe file path in extension root")
                    write_backup_file(backup_stage, safe_rel_join(root, relp), meta, readable=bool(args.backup_readable))
            scan_results.append({
                "tools": selected_root["tools"],
                "path": rel,
                "present": present,
                "dirs": result["dirs"],
                "files": result["files"],
                "symlinks": {},
            })
        home_st = os.stat(str(home))
        manifest = {
            "schemaVersion": SCHEMA,
            "kind": KIND,
            "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "home": str(home),
            "homeOwnerUid": home_st.st_uid,
            "homeDevice": int(home_st.st_dev),
            "homeInode": int(home_st.st_ino),
            "roots": scan_results,
        }
        manifest_text = json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"
        fd, tmp_name = tempfile.mkstemp(prefix=".rent-agent-baseline-manifest.", dir=str(manifest_path.parent))
        manifest_tmp = Path(tmp_name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(manifest_text)
                handle.flush()
                os.fsync(handle.fileno())
        except Exception:
            raise
        os.chmod(str(manifest_tmp), 0o644)
        # 先把完整备份目录原子落位，再把 manifest 原子落位；manifest 是提交点。
        os.rename(str(backup_stage), str(backup_path))
        backup_stage = None
        os.replace(str(manifest_tmp), str(manifest_path))
        manifest_tmp = None
    except Exception as exc:
        if manifest_tmp is not None:
            try:
                os.unlink(str(manifest_tmp))
            except OSError:
                pass
        if backup_stage is not None:
            shutil.rmtree(str(backup_stage), ignore_errors=True)
        if not os.path.lexists(str(manifest_path)) and os.path.isdir(str(backup_path)) and not os.path.islink(str(backup_path)):
            # 仅在 manifest 尚未提交时撤销本次新建的备份目录（已存在检查已保证它此前不存在）。
            shutil.rmtree(str(backup_path), ignore_errors=True)
        raise ValidationError("cannot record baseline: " + (str(exc) if isinstance(exc, ValidationError) else type(exc).__name__))

    file_count = sum(len(item["files"]) for item in scan_results)
    print(json.dumps({
        "ok": True,
        "action": "record",
        "roots": len(scan_results),
        "files": file_count,
        "manifest": str(manifest_path),
        "backup": str(backup_path),
    }, ensure_ascii=False))


def validate_manifest(data, home, backup_path):
    if not isinstance(data, dict) or data.get("schemaVersion") != SCHEMA or data.get("kind") != KIND:
        raise ValidationError("unsupported manifest schema")
    if data.get("home") != str(home):
        raise ValidationError("manifest HOME does not match actual HOME")
    owner = data.get("homeOwnerUid")
    if isinstance(owner, int):
        actual_owner = os.stat(str(home)).st_uid
        if actual_owner != owner:
            raise ValidationError("HOME owner changed since baseline")
        if hasattr(os, "geteuid") and os.geteuid() != 0 and os.geteuid() != owner:
            raise ValidationError("current user is not the tenant that owns HOME")
    dev, ino = data.get("homeDevice"), data.get("homeInode")
    if isinstance(dev, int) and isinstance(ino, int) and (dev or ino):
        st = os.stat(str(home))
        if (int(st.st_dev), int(st.st_ino)) != (dev, ino):
            raise ValidationError("HOME directory identity changed since baseline")
    roots = data.get("roots")
    if not isinstance(roots, list) or not roots:
        raise ValidationError("manifest roots must be a non-empty list")
    seen_paths = set()
    for item in roots:
        if not isinstance(item, dict):
            raise ValidationError("invalid root entry")
        tools = item.get("tools")
        if not isinstance(tools, list) or not tools or any(t not in ALLOWED_TOOLS for t in tools) or len(set(tools)) != len(tools):
            raise ValidationError("invalid tools in manifest root")
        rel = item.get("path")
        if not safe_rel_ok(rel) or rel not in ALLOWED_MANIFEST_ROOTS:
            raise ValidationError("unsafe or unknown root in manifest: " + repr(rel))
        if rel in seen_paths:
            raise ValidationError("duplicate root path in manifest")
        seen_paths.add(rel)
        if item.get("symlinks") not in ({}, None):
            raise ValidationError("baseline symlinks are not supported; refusing manifest")
        present = item.get("present")
        dirs = item.get("dirs")
        files = item.get("files")
        if not isinstance(present, bool) or not isinstance(dirs, list) or not isinstance(files, dict):
            raise ValidationError("invalid root entry fields")
        if not present and (dirs or files):
            raise ValidationError("absent root cannot contain baseline entries")
        dirset = set()
        for d in dirs:
            if not safe_rel_ok(d):
                raise ValidationError("unsafe dir path in manifest")
            if d in dirset:
                raise ValidationError("duplicate dir in manifest")
            dirset.add(d)
        for f, meta in files.items():
            if not safe_rel_ok(f) or f in dirset:
                raise ValidationError("unsafe/conflicting file path in manifest")
            if not isinstance(meta, dict):
                raise ValidationError("invalid file entry in manifest")
            sha = meta.get("sha256")
            mode = meta.get("mode")
            size = meta.get("size")
            if not isinstance(sha, str) or len(sha) != 64 or any(c not in HEX for c in sha):
                raise ValidationError("invalid sha256 in manifest")
            if not isinstance(mode, int) or isinstance(mode, bool) or mode < 0 or mode > 0o7777:
                raise ValidationError("invalid mode in manifest")
            if not isinstance(size, int) or isinstance(size, bool) or size < 0:
                raise ValidationError("invalid size in manifest")
        # 所有 dirs 与 files 的父目录都必须在 dirs 中；拒绝不闭合的树（否则可能误删基线内容）。
        for d in dirset:
            parent = d.rsplit("/", 1)[0] if "/" in d else ""
            if parent and parent not in dirset:
                raise ValidationError("manifest dirs missing parent: " + parent)
        for f in files:
            parent = f.rsplit("/", 1)[0] if "/" in f else ""
            if parent and parent not in dirset:
                raise ValidationError("manifest files missing parent dir: " + parent)
        # 基线 dir 与其下的所有路径都不能位于某个基线文件路径之下。
        for f in files:
            for p in list(dirset) + list(files):
                if p != f and p.startswith(f + "/"):
                    raise ValidationError("path nested under baseline file: " + f)
    return roots


def load_manifest(path, home, backup, allow_user_owned):
    data = load_json_file(path, allow_user_owned, "manifest")
    check_trusted_dir(backup, allow_user_owned, "backup directory")
    roots = validate_manifest(data, home, backup)
    return data, roots


def inspect_root(home, rel):
    """只读预检：返回 {'state': 'present'|'absent'|'blocked', 'reason': ...}。"""
    try:
        state = check_chain_no_symlink(home, rel)
    except ValidationError as exc:
        return {"state": "blocked", "reason": str(exc)}
    if state == "absent":
        return {"state": "absent", "reason": ""}
    return {"state": "present", "reason": ""}


def scan_actual(root):
    """只读扫描真实目录，不跟随符号链接；返回 rel -> {'kind', ...}。"""
    actual = {}
    stack = [(Path(root), "")]
    while stack:
        current, prefix = stack.pop()
        with os.scandir(current) as entries:
            for entry in entries:
                rel = (prefix + "/" + entry.name) if prefix else entry.name
                if not safe_rel_ok(rel):
                    raise ValidationError("unsafe name in extension root")
                st = os.lstat(str(entry.path))
                if is_link_stat(st):
                    actual[rel] = {"kind": "link"}
                elif stat.S_ISDIR(st.st_mode):
                    actual[rel] = {"kind": "dir"}
                    stack.append((Path(entry.path), rel))
                elif stat.S_ISREG(st.st_mode):
                    sha, size, _, _ = read_regular_nofollow(Path(entry.path), st)
                    actual[rel] = {"kind": "file", "sha256": sha, "size": size}
                else:
                    actual[rel] = {"kind": "other"}
    return actual


def build_tree(item):
    child_dirs = {}
    child_files = {}
    for d in item.get("dirs", []):
        parent = d.rsplit("/", 1)[0] if "/" in d else ""
        child_dirs.setdefault(parent, set()).add(d.rsplit("/", 1)[-1])
    for f, meta in item.get("files", {}).items():
        parent = f.rsplit("/", 1)[0] if "/" in f else ""
        child_files.setdefault(parent, {})[f.rsplit("/", 1)[-1]] = meta
    return child_dirs, child_files


def plan_reconcile(home, roots):
    plan = {
        "remove": [], "rmdir": [], "restore": [], "restore_content": [],
        "restore_dirs": [], "create_root": [], "keep": 0, "roots": 0,
        "blocked": [], "failures": [],
        "actions": [],
    }
    for item in roots:
        rel = item["path"]
        plan["roots"] += 1
        state_info = inspect_root(home, rel)
        if state_info["state"] == "blocked":
            plan["blocked"].append({"root": rel, "reason": state_info["reason"]})
            plan["actions"].append({"action": "blocked", "path": rel, "reason": "unsafe-root-path"})
            continue
        actual = scan_actual(safe_rel_join(home, rel)) if state_info["state"] == "present" else {}
        for relp, meta in sorted(actual.items()):
            if meta["kind"] == "other":
                plan["blocked"].append({"root": rel, "reason": "unsupported special file: " + relp})
                plan["actions"].append({"action": "blocked", "path": rel + "/" + relp, "reason": "unsupported-special-file"})
        baseline_files = item.get("files", {})
        baseline_dirs = set(item.get("dirs", []))
        baseline_present = item["present"]
        kept = set()
        if not baseline_present:
            if state_info["state"] == "present":
                for relp in sorted(actual, key=lambda p: (p.count("/"), p), reverse=True):
                    if actual[relp]["kind"] == "dir":
                        plan["rmdir"].append(rel + "/" + relp)
                        plan["actions"].append({"action": "delete-added-dir", "path": rel + "/" + relp, "reason": "not-in-install-baseline"})
                    else:
                        plan["remove"].append(rel + "/" + relp)
                        plan["actions"].append({"action": "delete-added", "path": rel + "/" + relp, "reason": "root-absent-in-install-baseline"})
                plan["actions"].append({"action": "delete-added-dir", "path": rel, "reason": "root-absent-in-install-baseline"})
            continue
        if state_info["state"] == "absent":
            plan["create_root"].append(rel)
            plan["actions"].append({"action": "restore-root", "path": rel, "reason": "baseline-root-missing"})
        for relp in sorted(actual):
            meta = actual[relp]
            kind = meta["kind"]
            if kind == "dir":
                if relp in baseline_files:
                    # 基线文件路径被租客换成了目录（可能还塞了内容）：先删目录内容，再恢复原文件。
                    plan["restore_content"].append(rel + "/" + relp)
                    plan["restore"].append(rel + "/" + relp)
                    plan["actions"].append({
                        "action": "restore-baseline-file", "path": rel + "/" + relp,
                        "reason": "baseline-type-changed-dir",
                    })
                    continue
                if relp not in baseline_dirs:
                    plan["rmdir"].append(rel + "/" + relp)
                    plan["actions"].append({"action": "delete-added-dir", "path": rel + "/" + relp, "reason": "not-in-install-baseline"})
                continue
            if relp in baseline_files:
                expected = baseline_files[relp]
                if kind == "file" and meta["sha256"] == expected["sha256"]:
                    plan["keep"] += 1
                    kept.add(relp)
                else:
                    plan["restore_content"].append(rel + "/" + relp)
                    plan["restore"].append(rel + "/" + relp)
                    plan["actions"].append({
                        "action": "restore-baseline-file",
                        "path": rel + "/" + relp,
                        "reason": "baseline-modified" if kind == "file" else "baseline-type-changed-" + kind,
                    })
            else:
                plan["remove"].append(rel + "/" + relp)
                plan["actions"].append({"action": "delete-added", "path": rel + "/" + relp, "reason": "not-in-install-baseline"})
        for relp in sorted(baseline_files):
            if relp in kept:
                continue
            full = rel + "/" + relp
            if full not in plan["restore"]:
                plan["restore"].append(full)
                plan["actions"].append({"action": "restore-baseline-file", "path": full, "reason": "baseline-missing"})
        for relp in sorted(baseline_dirs):
            if actual.get(relp, {}).get("kind") != "dir" or state_info["state"] == "absent":
                plan["restore_dirs"].append(rel + "/" + relp)
                plan["actions"].append({"action": "restore-baseline-dir", "path": rel + "/" + relp, "reason": "baseline-dir-missing-or-type-changed"})
        # 去重排序（create_root 时 baseline 文件已在 tree 中恢复，restore 仍列出便于审计）
        for key in ("remove", "rmdir", "restore", "restore_content", "restore_dirs"):
            plan[key] = sorted(set(plan[key]), key=lambda p: (p.count("/"), p))
    return plan


def restore_failure(failures, prefix, relp, exc):
    failures.append("%s:%s:%s" % (prefix, relp, type(exc).__name__ if not isinstance(exc, ValidationError) else str(exc)))


# ---------------- POSIX fd 后端（生产 Mac 使用；不跟随路径上的任何符号链接） ----------------

def _p_open_dir(parent_fd, name):
    return os.open(name, os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, dir_fd=parent_fd)


def p_open_chain(home_fd, rel, create):
    """从 home fd 逐段打开；create=True 可补建缺失目录。返回 fd；不存在返回 None。"""
    parts = rel.split("/")
    cur = os.dup(home_fd)
    try:
        for idx, part in enumerate(parts):
            last = idx == len(parts) - 1
            try:
                nxt = _p_open_dir(cur, part)
            except FileNotFoundError:
                if not create:
                    return None
                os.mkdir(part, 0o700, dir_fd=cur)
                nxt = _p_open_dir(cur, part)
            except OSError as exc:
                if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                    raise ValidationError("symbolic link or non-directory in root path: " + rel)
                raise
            os.close(cur)
            cur = nxt
        fd = cur
        cur = None
        return fd
    finally:
        if cur is not None:
            os.close(cur)


def p_fd_for_root(home_fd, rel, create):
    parts = rel.split("/")
    parent = os.dup(home_fd)
    try:
        for part in parts[:-1]:
            try:
                nxt = _p_open_dir(parent, part)
            except FileNotFoundError:
                if not create:
                    os.close(parent)
                    return None
                os.mkdir(part, 0o700, dir_fd=parent)
                nxt = _p_open_dir(parent, part)
            os.close(parent)
            parent = nxt
        return parent, parts[-1]
    except Exception:
        os.close(parent)
        raise


def p_kind(dir_fd, name):
    try:
        st = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
    except FileNotFoundError:
        return None, None
    if is_link_stat(st):
        return "link", st
    if stat.S_ISDIR(st.st_mode):
        return "dir", st
    if stat.S_ISREG(st.st_mode):
        return "file", st
    return "other", st


def p_hash(dir_fd, name):
    fd = os.open(name, os.O_RDONLY | O_NOFOLLOW | O_CLOEXEC, dir_fd=dir_fd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValidationError("not regular file while hashing")
        sha, _ = hash_fd(fd)
        return sha
    finally:
        os.close(fd)


def p_restore_file(dir_fd, name, relp, meta, backup_fd, failures, allow_user_owned):
    tmp_name = ".rent-agent-baseline-" + secrets.token_hex(8)
    flags_r = os.O_RDONLY | O_NOFOLLOW | O_CLOEXEC
    src_fd = None
    out_fd = None
    tmp_created = False
    try:
        src_fd = os.open(meta["sha256"], flags_r, dir_fd=backup_fd)
        st = os.fstat(src_fd)
        if not stat.S_ISREG(st.st_mode) or is_link_stat(st):
            raise ValidationError("backup file is not a regular file")
        if os.name == "posix" and not allow_user_owned:
            if st.st_uid != 0 or (st.st_mode & 0o022):
                raise ValidationError("backup file must be root-owned and not group/other writable")
        out_fd = os.open(tmp_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600, dir_fd=dir_fd)
        tmp_created = True
        h = hashlib.sha256()
        size = 0
        while True:
            chunk = os.read(src_fd, 1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
            size += len(chunk)
            view = memoryview(chunk)
            while view:
                written = os.write(out_fd, view)
                if written <= 0:
                    raise ValidationError("short write while restoring")
                view = view[written:]
        os.fsync(out_fd)
        os.fchmod(out_fd, meta["mode"] & 0o777)
        os.close(out_fd)
        out_fd = None
        if h.hexdigest() != meta["sha256"] or size != meta["size"]:
            raise ValidationError("backup missing or corrupt")
        if p_hash(dir_fd, tmp_name) != meta["sha256"]:
            raise ValidationError("restored temp content mismatch")
        os.replace(tmp_name, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        tmp_created = False
    except Exception as exc:
        restore_failure(failures, "restore", relp, exc)
    finally:
        if out_fd is not None:
            try:
                os.close(out_fd)
            except OSError:
                pass
        if src_fd is not None:
            try:
                os.close(src_fd)
            except OSError:
                pass
        if tmp_created:
            try:
                os.unlink(tmp_name, dir_fd=dir_fd)
            except OSError:
                pass


def p_remove_all(dir_fd, name, relp, failures):
    """删除一个非基线目录的全部内容（不跟随任何链接），不是基线恢复路径。"""
    try:
        child_fd = _p_open_dir(dir_fd, name)
    except FileNotFoundError:
        return True
    except OSError as exc:
        restore_failure(failures, "open-dir", relp, exc)
        return False
    ok = True
    try:
        try:
            names = os.listdir(child_fd)
        except OSError as exc:
            restore_failure(failures, "list-dir", relp, exc)
            return False
        for child_name in sorted(names):
            child_rel = relp + "/" + child_name
            kind, _ = p_kind(child_fd, child_name)
            if kind is None:
                continue
            try:
                if kind == "dir":
                    if p_remove_all(child_fd, child_name, child_rel, failures):
                        os.rmdir(child_name, dir_fd=child_fd)
                    else:
                        ok = False
                elif kind in ("file", "link"):
                    os.unlink(child_name, dir_fd=child_fd)
                else:
                    restore_failure(failures, "remove-special", child_rel, ValidationError("unsupported special file"))
                    ok = False
            except OSError as exc:
                restore_failure(failures, "remove", child_rel, exc)
                ok = False
            except ValidationError as exc:
                restore_failure(failures, "remove", child_rel, exc)
                ok = False
        return ok
    finally:
        os.close(child_fd)


def p_sync_dir(dir_fd, rel, child_dirs, child_files, backup_fd, failures, allow_user_owned):
    try:
        names = os.listdir(dir_fd)
    except OSError as exc:
        restore_failure(failures, "list-dir", rel or ".", exc)
        return
    expected_dirs = child_dirs.get(rel, set())
    expected_files = child_files.get(rel, {})
    processed_files = set()
    processed_dirs = set()
    for name in sorted(names):
        relp = (rel + "/" + name) if rel else name
        kind, _ = p_kind(dir_fd, name)
        if kind is None:
            continue
        if name in expected_files:
            meta = expected_files[name]
            processed_files.add(name)
            if kind == "file":
                try:
                    if p_hash(dir_fd, name) == meta["sha256"]:
                        continue
                except Exception as exc:
                    restore_failure(failures, "hash", relp, exc)
            if kind == "dir":
                if p_remove_all(dir_fd, name, relp, failures):
                    try:
                        os.rmdir(name, dir_fd=dir_fd)
                    except OSError as exc:
                        restore_failure(failures, "rmdir", relp, exc)
                        continue
                else:
                    continue
            else:
                try:
                    os.unlink(name, dir_fd=dir_fd)
                except OSError as exc:
                    restore_failure(failures, "remove", relp, exc)
                    continue
            p_restore_file(dir_fd, name, relp, meta, backup_fd, failures, allow_user_owned)
        elif name in expected_dirs:
            processed_dirs.add(name)
            if kind == "dir":
                try:
                    sub_fd = _p_open_dir(dir_fd, name)
                except OSError as exc:
                    restore_failure(failures, "open-dir", relp, exc)
                    continue
            else:
                try:
                    os.unlink(name, dir_fd=dir_fd)
                    os.mkdir(name, 0o700, dir_fd=dir_fd)
                    sub_fd = _p_open_dir(dir_fd, name)
                except OSError as exc:
                    restore_failure(failures, "replace-dir", relp, exc)
                    continue
            try:
                p_sync_dir(sub_fd, relp, child_dirs, child_files, backup_fd, failures, allow_user_owned)
            finally:
                os.close(sub_fd)
        else:
            if kind == "dir":
                if p_remove_all(dir_fd, name, relp, failures):
                    try:
                        os.rmdir(name, dir_fd=dir_fd)
                    except OSError as exc:
                        restore_failure(failures, "rmdir", relp, exc)
                else:
                    try:
                        os.rmdir(name, dir_fd=dir_fd)
                    except OSError:
                        pass
            elif kind in ("file", "link"):
                try:
                    os.unlink(name, dir_fd=dir_fd)
                except OSError as exc:
                    restore_failure(failures, "remove", relp, exc)
            else:
                restore_failure(failures, "remove-special", relp, ValidationError("unsupported special file"))
    for name, meta in sorted(expected_files.items()):
        if name in processed_files:
            continue
        relp = (rel + "/" + name) if rel else name
        kind, _ = p_kind(dir_fd, name)
        if kind is not None:
            if kind == "dir":
                if p_remove_all(dir_fd, name, relp, failures):
                    try:
                        os.rmdir(name, dir_fd=dir_fd)
                    except OSError as exc:
                        restore_failure(failures, "rmdir", relp, exc)
                        continue
                else:
                    continue
            else:
                try:
                    os.unlink(name, dir_fd=dir_fd)
                except OSError as exc:
                    restore_failure(failures, "remove", relp, exc)
                    continue
        p_restore_file(dir_fd, name, relp, meta, backup_fd, failures, allow_user_owned)
    for name in sorted(expected_dirs):
        if name in processed_dirs:
            continue
        relp = (rel + "/" + name) if rel else name
        kind, _ = p_kind(dir_fd, name)
        if kind is not None:
            if kind == "dir":
                pass
            elif kind in ("file", "link"):
                try:
                    os.unlink(name, dir_fd=dir_fd)
                except OSError as exc:
                    restore_failure(failures, "remove", relp, exc)
                    continue
            else:
                restore_failure(failures, "mkdir", relp, ValidationError("unsupported special file"))
                continue
        if kind != "dir":
            try:
                os.mkdir(name, 0o700, dir_fd=dir_fd)
            except OSError as exc:
                restore_failure(failures, "mkdir", relp, exc)
                continue
        try:
            sub_fd = _p_open_dir(dir_fd, name)
        except OSError as exc:
            restore_failure(failures, "open-dir", relp, exc)
            continue
        try:
            p_sync_dir(sub_fd, relp, child_dirs, child_files, backup_fd, failures, allow_user_owned)
        finally:
            os.close(sub_fd)


def p_verify_dir(dir_fd, rel, child_dirs, child_files, failures):
    try:
        names = set(os.listdir(dir_fd))
    except OSError as exc:
        restore_failure(failures, "verify-list", rel or ".", exc)
        return
    expected_dirs = child_dirs.get(rel, set())
    expected_files = child_files.get(rel, {})
    for extra in sorted(names - expected_dirs - set(expected_files)):
        restore_failure(failures, "verify-unexpected", (rel + "/" + extra) if rel else extra, ValidationError("leftover"))
    for name in sorted(expected_dirs):
        relp = (rel + "/" + name) if rel else name
        kind, _ = p_kind(dir_fd, name)
        if kind != "dir":
            restore_failure(failures, "verify-dir", relp, ValidationError("missing or not a directory"))
            continue
        try:
            sub_fd = _p_open_dir(dir_fd, name)
        except OSError as exc:
            restore_failure(failures, "verify-open-dir", relp, exc)
            continue
        try:
            p_verify_dir(sub_fd, relp, child_dirs, child_files, failures)
        finally:
            os.close(sub_fd)
    for name, meta in sorted(expected_files.items()):
        relp = (rel + "/" + name) if rel else name
        kind, _ = p_kind(dir_fd, name)
        if kind != "file":
            restore_failure(failures, "verify-file", relp, ValidationError("missing or not regular file"))
            continue
        try:
            if p_hash(dir_fd, name) != meta["sha256"]:
                restore_failure(failures, "verify-content", relp, ValidationError("sha256 mismatch"))
        except Exception as exc:
            restore_failure(failures, "verify-hash", relp, exc)


def apply_root_posix(home_fd, item, backup_fd, failures, allow_user_owned):
    rel = item["path"]
    child_dirs, child_files = build_tree(item)
    if item["present"]:
        try:
            root_fd = p_open_chain(home_fd, rel, create=True)
        except Exception as exc:
            restore_failure(failures, "open-root", rel, exc)
            return
        if root_fd is None:
            restore_failure(failures, "open-root", rel, ValidationError("root missing after create"))
            return
        try:
            p_sync_dir(root_fd, "", child_dirs, child_files, backup_fd, failures, allow_user_owned)
        finally:
            os.close(root_fd)
    else:
        try:
            root_fd = p_open_chain(home_fd, rel, create=False)
        except Exception as exc:
            restore_failure(failures, "open-root", rel, exc)
            return
        if root_fd is None:
            return
        try:
            ok = p_remove_all_children(root_fd, rel, failures)
        finally:
            os.close(root_fd)
        if not ok:
            return
        try:
            parent_fd, leaf = p_fd_for_root(home_fd, rel, create=False)
            try:
                os.rmdir(leaf, dir_fd=parent_fd)
            finally:
                os.close(parent_fd)
        except Exception as exc:
            restore_failure(failures, "rmdir-root", rel, exc)


def p_remove_all_children(dir_fd, rel, failures):
    ok = True
    try:
        names = os.listdir(dir_fd)
    except OSError as exc:
        restore_failure(failures, "list-dir", rel, exc)
        return False
    for name in sorted(names):
        relp = rel + "/" + name
        kind, _ = p_kind(dir_fd, name)
        try:
            if kind == "dir":
                if p_remove_all(dir_fd, name, relp, failures):
                    os.rmdir(name, dir_fd=dir_fd)
                else:
                    ok = False
            elif kind in ("file", "link"):
                os.unlink(name, dir_fd=dir_fd)
            else:
                restore_failure(failures, "remove-special", relp, ValidationError("unsupported special file"))
                ok = False
        except Exception as exc:
            restore_failure(failures, "remove", relp, exc)
            ok = False
    return ok


def verify_root_posix(home_fd, item, failures):
    rel = item["path"]
    child_dirs, child_files = build_tree(item)
    if item["present"]:
        try:
            root_fd = p_open_chain(home_fd, rel, create=False)
        except Exception as exc:
            restore_failure(failures, "verify-root", rel, exc)
            return
        if root_fd is None:
            restore_failure(failures, "verify-root", rel, ValidationError("baseline root missing"))
            return
        try:
            p_verify_dir(root_fd, "", child_dirs, child_files, failures)
        finally:
            os.close(root_fd)
    else:
        try:
            root_fd = p_open_chain(home_fd, rel, create=False)
        except Exception as exc:
            restore_failure(failures, "verify-root", rel, exc)
            return
        if root_fd is not None:
            os.close(root_fd)
            restore_failure(failures, "verify-absent-root", rel, ValidationError("root should be absent"))


# ---------------- 路径级回退后端（Windows 隔离测试；POSIX 不使用） ----------------

def w_kind(path):
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return None
    if is_link_stat(st):
        return "link"
    if stat.S_ISDIR(st.st_mode):
        return "dir"
    if stat.S_ISREG(st.st_mode):
        return "file"
    return "other"


def w_remove_all(path, relp, failures):
    if not os.path.lexists(str(path)):
        return True
    kind = w_kind(path)
    if kind != "dir":
        try:
            w_remove_link_path(path)
            return True
        except OSError as exc:
            restore_failure(failures, "remove", relp, exc)
            return False
    ok = True
    try:
        names = os.listdir(str(path))
    except OSError as exc:
        restore_failure(failures, "list-dir", relp, exc)
        return False
    for name in sorted(names):
        child = path / name
        child_rel = relp + "/" + name
        if not w_remove_all(child, child_rel, failures):
            ok = False
    try:
        os.rmdir(str(path))
    except OSError as exc:
        restore_failure(failures, "rmdir", relp, exc)
        ok = False
    return ok


def w_restore_file(dirpath, name, relp, meta, backup_dir, failures, allow_user_owned):
    target = dirpath / name
    tmp = dirpath / (".rent-agent-baseline-" + secrets.token_hex(8))
    try:
        src = backup_dir / meta["sha256"]
        st = os.lstat(str(src))
        if is_link_stat(st) or not stat.S_ISREG(st.st_mode):
            raise ValidationError("backup file is not a regular file")
        if os.name == "posix" and not allow_user_owned:
            if st.st_uid != 0 or (st.st_mode & 0o022):
                raise ValidationError("backup file must be root-owned and not group/other writable")
        if not same_path(Path(os.path.realpath(str(src))).parent, backup_dir.resolve()):
            raise ValidationError("backup path escaped backup directory")
        fd, tmp_name = tempfile.mkstemp(prefix=".rent-agent-baseline-", dir=str(dirpath))
        tmp = Path(tmp_name)
        try:
            h = hashlib.sha256()
            size = 0
            with open(str(src), "rb") as handle:
                while True:
                    chunk = handle.read(1024 * 1024)
                    if not chunk:
                        break
                    h.update(chunk)
                    size += len(chunk)
                    os.write(fd, chunk)
            os.fsync(fd)
        finally:
            os.close(fd)
        if h.hexdigest() != meta["sha256"] or size != meta["size"]:
            raise ValidationError("backup missing or corrupt")
        os.chmod(str(tmp), meta["mode"] & 0o777)
        if os.path.lexists(str(target)):
            k = w_kind(target)
            if k == "dir":
                if not w_remove_all(target, relp, failures):
                    raise ValidationError("cannot remove directory at baseline file path")
            else:
                w_remove_link_path(target)
        os.replace(str(tmp), str(target))
        tmp = None
    except Exception as exc:
        restore_failure(failures, "restore", relp, exc)
    finally:
        if tmp is not None:
            try:
                if tmp.is_dir() and not tmp.is_symlink():
                    w_remove_all(tmp, relp, failures)
                elif os.path.lexists(str(tmp)):
                    w_remove_link_path(tmp)
            except OSError:
                pass


def w_sync_dir(dirpath, rel, child_dirs, child_files, backup_dir, failures, allow_user_owned):
    try:
        names = set(os.listdir(str(dirpath)))
    except OSError as exc:
        restore_failure(failures, "list-dir", rel or ".", exc)
        return
    expected_dirs = child_dirs.get(rel, set())
    expected_files = child_files.get(rel, {})
    processed_dirs = set()
    processed_files = set()
    for name in sorted(names):
        p = dirpath / name
        relp = (rel + "/" + name) if rel else name
        kind = w_kind(p)
        if kind is None:
            continue
        if name in expected_files:
            meta = expected_files[name]
            processed_files.add(name)
            if kind == "file":
                try:
                    sha, _, _, _ = read_regular_nofollow(p)
                    if sha == meta["sha256"]:
                        continue
                except Exception as exc:
                    restore_failure(failures, "hash", relp, exc)
            if kind == "dir":
                if not w_remove_all(p, relp, failures):
                    continue
            else:
                try:
                    w_remove_link_path(p)
                except OSError as exc:
                    restore_failure(failures, "remove", relp, exc)
                    continue
            w_restore_file(dirpath, name, relp, meta, backup_dir, failures, allow_user_owned)
        elif name in expected_dirs:
            processed_dirs.add(name)
            if kind != "dir":
                try:
                    w_remove_link_path(p)
                    os.mkdir(str(p), 0o700)
                except OSError as exc:
                    restore_failure(failures, "replace-dir", relp, exc)
                    continue
            w_sync_dir(p, relp, child_dirs, child_files, backup_dir, failures, allow_user_owned)
        else:
            if kind == "dir":
                w_remove_all(p, relp, failures)
            elif kind in ("file", "link"):
                try:
                    w_remove_link_path(p)
                except OSError as exc:
                    restore_failure(failures, "remove", relp, exc)
            else:
                restore_failure(failures, "remove-special", relp, ValidationError("unsupported special file"))
    for name, meta in sorted(expected_files.items()):
        if name in processed_files:
            continue
        relp = (rel + "/" + name) if rel else name
        p = dirpath / name
        kind = w_kind(p)
        if kind is not None:
            if kind == "dir":
                if not w_remove_all(p, relp, failures):
                    continue
            else:
                try:
                    w_remove_link_path(p)
                except OSError as exc:
                    restore_failure(failures, "remove", relp, exc)
                    continue
        w_restore_file(dirpath, name, relp, meta, backup_dir, failures, allow_user_owned)
    for name in sorted(expected_dirs):
        if name in processed_dirs:
            continue
        relp = (rel + "/" + name) if rel else name
        p = dirpath / name
        kind = w_kind(p)
        if kind is not None and kind != "dir":
            try:
                w_remove_link_path(p)
            except OSError as exc:
                restore_failure(failures, "remove", relp, exc)
                continue
        if kind != "dir":
            try:
                os.mkdir(str(p), 0o700)
            except OSError as exc:
                restore_failure(failures, "mkdir", relp, exc)
                continue
        w_sync_dir(p, relp, child_dirs, child_files, backup_dir, failures, allow_user_owned)


def w_verify_dir(dirpath, rel, child_dirs, child_files, failures):
    try:
        names = set(os.listdir(str(dirpath)))
    except OSError as exc:
        restore_failure(failures, "verify-list", rel or ".", exc)
        return
    expected_dirs = child_dirs.get(rel, set())
    expected_files = child_files.get(rel, {})
    for extra in sorted(names - expected_dirs - set(expected_files)):
        restore_failure(failures, "verify-unexpected", (rel + "/" + extra) if rel else extra, ValidationError("leftover"))
    for name in sorted(expected_dirs):
        relp = (rel + "/" + name) if rel else name
        p = dirpath / name
        if w_kind(p) != "dir":
            restore_failure(failures, "verify-dir", relp, ValidationError("missing or not a directory"))
            continue
        w_verify_dir(p, relp, child_dirs, child_files, failures)
    for name, meta in sorted(expected_files.items()):
        relp = (rel + "/" + name) if rel else name
        p = dirpath / name
        if w_kind(p) != "file":
            restore_failure(failures, "verify-file", relp, ValidationError("missing or not regular file"))
            continue
        try:
            sha, _, _, _ = read_regular_nofollow(p)
            if sha != meta["sha256"]:
                restore_failure(failures, "verify-content", relp, ValidationError("sha256 mismatch"))
        except Exception as exc:
            restore_failure(failures, "verify-hash", relp, exc)


def apply_root_windows(home, item, backup_dir, failures, allow_user_owned):
    rel = item["path"]
    root = safe_rel_join(home, rel)
    child_dirs, child_files = build_tree(item)
    parts = rel.split("/")
    if item["present"]:
        cur = home
        for part in parts:
            cur = cur / part
            kind = w_kind(cur)
            if kind is None:
                try:
                    os.mkdir(str(cur), 0o700)
                except OSError as exc:
                    restore_failure(failures, "mkdir-root", rel, exc)
                    return
            elif kind != "dir":
                restore_failure(failures, "open-root", rel, ValidationError("symbolic link or non-directory in root path"))
                return
        if w_kind(root) != "dir":
            restore_failure(failures, "open-root", rel, ValidationError("root is not a real directory"))
            return
        w_sync_dir(root, "", child_dirs, child_files, backup_dir, failures, allow_user_owned)
    else:
        # 根路径链若存在链接/非目录则拒绝；根不存在则成功；根是真实目录则全删后删根。
        cur = home
        for part in parts:
            cur = cur / part
            k = w_kind(cur)
            if k is None:
                return
            if k != "dir":
                restore_failure(failures, "open-root", rel, ValidationError("symbolic link or non-directory in root path"))
                return
        if w_remove_all(root, rel, failures):
            pass


def verify_root_windows(home, item, failures):
    rel = item["path"]
    root = safe_rel_join(home, rel)
    child_dirs, child_files = build_tree(item)
    # 检查根链，任何链接/非目录都是失败
    cur = home
    state = "absent"
    for part in rel.split("/"):
        cur = cur / part
        k = w_kind(cur)
        if k is None:
            state = "absent"
            break
        if k != "dir":
            restore_failure(failures, "verify-root", rel, ValidationError("symlink or non-directory in root path"))
            return
        state = "present"
    if item["present"]:
        if state != "present":
            restore_failure(failures, "verify-root", rel, ValidationError("baseline root missing"))
            return
        w_verify_dir(root, "", child_dirs, child_files, failures)
    elif state == "present":
        restore_failure(failures, "verify-absent-root", rel, ValidationError("root should be absent"))


def reconcile(args):
    home = canonical_home(args.home)
    if not home.is_dir():
        raise ValidationError("HOME must be a directory")
    allow_user_owned = bool(args.allow_user_owned_manifest)
    if args.apply and os.name == "posix" and is_root():
        raise ValidationError("refusing to reconcile/--apply as root; run as the tenant account")
    manifest_path = Path(args.manifest)
    backup_path = Path(args.backup)
    data, roots = load_manifest(manifest_path, home, backup_path, allow_user_owned)
    # 校验布局/属主在读取 manifest 之后仍成立（避免 manifest 被换）。
    check_trusted_file(manifest_path, allow_user_owned, "manifest")
    check_trusted_dir(backup_path, allow_user_owned, "backup directory")
    plan = plan_reconcile(home, roots)
    if plan["blocked"] or plan["failures"]:
        result = {"ok": False, "dryRun": not args.apply, **plan}
        print(json.dumps(result, ensure_ascii=False))
        raise SystemExit(1)
    if not args.apply:
        result = {"ok": True, "dryRun": True, **plan}
        print(json.dumps(result, ensure_ascii=False))
        return

    failures = []
    if POSIX_FD:
        home_fd = None
        backup_fd = None
        try:
            home_fd = os.open(str(home), os.O_RDONLY | O_DIRECTORY | O_CLOEXEC)
            backup_fd = os.open(str(backup_path), os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            bst = os.fstat(backup_fd)
            if not stat.S_ISDIR(bst.st_mode):
                raise ValidationError("backup directory is not a directory")
            if os.name == "posix" and not allow_user_owned and bst.st_uid != 0:
                raise ValidationError("backup directory must be owned by root")
            for item in roots:
                apply_root_posix(home_fd, item, backup_fd, failures, allow_user_owned)
            for item in roots:
                verify_root_posix(home_fd, item, failures)
        except Exception as exc:
            restore_failure(failures, "apply", "posix", exc)
        finally:
            if backup_fd is not None:
                os.close(backup_fd)
            if home_fd is not None:
                os.close(home_fd)
    else:
        for item in roots:
            try:
                apply_root_windows(home, item, backup_path, failures, allow_user_owned)
            except Exception as exc:
                restore_failure(failures, "apply", item["path"], exc)
        for item in roots:
            try:
                verify_root_windows(home, item, failures)
            except Exception as exc:
                restore_failure(failures, "verify", item["path"], exc)

    result = {"ok": not failures, "dryRun": False, **plan}
    result["failures"] = failures
    print(json.dumps(result, ensure_ascii=False))
    if failures:
        raise SystemExit(1)


def main():
    parser = argparse.ArgumentParser(description="安装时技能/插件基线记录与对账（原型）")
    sub = parser.add_subparsers(dest="command", required=True)
    rec = sub.add_parser("record")
    rec.add_argument("--home", required=True)
    rec.add_argument("--manifest", required=True)
    rec.add_argument("--backup", required=True)
    rec.add_argument("--root", action="append", required=True)
    rec.add_argument("--layout", default=str(layout_default_path()))
    rec.add_argument("--allow-unverified-layout", action="store_true", help="仅隔离测试/实机验证阶段；生产禁止")
    rec.add_argument("--allow-user-owned-manifest", action="store_true", help="仅单元测试；生产禁止")
    rec.add_argument("--backup-readable", action="store_true", help="根属主、租客只读的共享备份（0755 目录 / 0644 文件）；供租客侧 reconcile 读取")
    rec.set_defaults(func=record)
    prb = sub.add_parser("probe")
    prb.add_argument("--home", required=True)
    prb.add_argument("--layout", default=str(layout_default_path()))
    prb.set_defaults(func=probe)
    chk = sub.add_parser("reconcile")
    chk.add_argument("--home", required=True)
    chk.add_argument("--manifest", required=True)
    chk.add_argument("--backup", required=True)
    chk.add_argument("--apply", action="store_true")
    chk.add_argument("--allow-user-owned-manifest", action="store_true", help="仅单元测试；生产禁止")
    chk.set_defaults(func=reconcile)
    args = parser.parse_args()
    try:
        args.func(args)
    except ValidationError as exc:
        die(str(exc))
    except SystemExit:
        raise
    except Exception as exc:
        die("unexpected failure: " + type(exc).__name__ + ": " + str(exc))


if __name__ == "__main__":
    main()
