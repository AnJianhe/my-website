#!/usr/bin/env python3
"""Create a deterministic macOS-friendly .app zip using only the stdlib.

Used by build-oneclick-app.sh on hosts without a `zip` binary (e.g. Windows Git
Bash). It records Unix permissions explicitly so built bash entry points,
scripts and vendored arm64 binaries remain executable after unzip on macOS.

Usage: python oneclick-zip.py OUTPUT.zip ROOT_DIR ENTRY [ENTRY ...]
"""
import os
import sys
import zipfile

# Fixed timestamp keeps repeated builds byte-stable for the same file contents.
FIXED_DATE = (2026, 12, 22, 0, 0, 0)

EXEC_NAMES = {
    "cathe-oneclick",
    "provision-cathe.sh",
    "provision-cathe.command",
    "rent-agent.sh",
    "reset-macos.sh",
    "rustdesk-password-helper",
    "jq-macos-arm64",
    "oneclick-zip.py",
    "build-oneclick-app.sh",
}


def mode_for(rel, is_dir):
    if is_dir:
        return 0o040755
    name = rel.rsplit("/", 1)[-1]
    if name in EXEC_NAMES or rel.startswith("CATHE 一键装机.app/Contents/MacOS/"):
        return 0o100755
    return 0o100644


def add_entry(zf, root, rel):
    full = os.path.join(root, *rel.split("/"))
    st = os.lstat(full)
    if os.path.isdir(full):
        arcname = rel.rstrip("/") + "/"
        zi = zipfile.ZipInfo(arcname, FIXED_DATE)
        zi.create_system = 3
        zi.external_attr = (mode_for(rel, True) & 0xFFFF) << 16
        zi.compress_type = zipfile.ZIP_STORED
        zf.writestr(zi, b"")
        for name in sorted(os.listdir(full)):
            add_entry(zf, root, rel + "/" + name)
    elif os.path.isfile(full):
        zi = zipfile.ZipInfo(rel, FIXED_DATE)
        zi.create_system = 3
        zi.external_attr = (mode_for(rel, False) & 0xFFFF) << 16
        zi.compress_type = zipfile.ZIP_DEFLATED
        with open(full, "rb") as fh:
            zi.file_size = st.st_size
            zf.writestr(zi, fh.read())
    elif os.path.islink(full):
        zi = zipfile.ZipInfo(rel, FIXED_DATE)
        zi.create_system = 3
        zi.external_attr = (0o120777 << 16)
        zi.compress_type = zipfile.ZIP_STORED
        zf.writestr(zi, os.readlink(full).encode("utf-8"))


def main():
    if len(sys.argv) < 4:
        sys.stderr.write("usage: oneclick-zip.py OUTPUT.zip ROOT_DIR ENTRY [ENTRY ...]\n")
        return 64
    out = os.path.abspath(sys.argv[1])
    root = os.path.abspath(sys.argv[2])
    entries = sys.argv[3:]
    tmp = out + ".tmp"
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, allowZip64=False) as zf:
        for entry in entries:
            add_entry(zf, root, entry.rstrip("/"))
    if os.path.exists(out):
        os.remove(out)
    os.rename(tmp, out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
