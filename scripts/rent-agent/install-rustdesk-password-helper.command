#!/bin/bash
# 一次性安装 RustDesk 固定密码助手（需管理员权限）。
# 用法：sudo bash install-rustdesk-password-helper.command /path/to/rustdesk-password-helper
# 或在 Finder 中对本文件和同目录助手二进制执行一次管理员授权安装。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="${1:-$HERE/rustdesk-password-helper}"
DEST="/usr/local/libexec/cathe-rustdesk-password"
if [[ "$(uname -s)" != "Darwin" ]]; then echo "仅支持 macOS"; exit 3; fi
if [[ "$(id -u)" != "0" ]]; then echo "请用管理员权限安装：sudo bash \"$0\" \"$SRC\""; exit 3; fi
if [[ ! -f "$SRC" ]]; then echo "找不到助手二进制：$SRC"; exit 2; fi
if [[ "$SRC" == */* ]]; then
  REAL="$(cd "$(dirname "$SRC")" && pwd)/$(basename "$SRC")"
else
  REAL="$SRC"
fi
# 源文件由当前管理员调用者提供；只拒绝 world-writable 的源，避免被其他本地用户篡改。
if find "$REAL" -maxdepth 0 -perm -0002 | grep -q .; then echo "源文件对所有人可写，拒绝安装"; exit 2; fi
install -d -o root -g wheel -m 0755 /usr/local/libexec
# Copy first, then enforce owner/mode atomically so the final path is never user-writable.
install -o root -g wheel -m 4755 "$REAL" "${DEST}.new"
chown root:wheel "${DEST}.new"
chmod 4755 "${DEST}.new"
mv -f "${DEST}.new" "$DEST"
if [[ ! -u "$DEST" || "$(stat -f '%Su:%Sg:%Sp' "$DEST")" != "root:wheel:-rwsr-xr-x" ]]; then
  echo "助手权限校验失败"; exit 2
fi
printf '已安装：%s\n' "$DEST"
printf '在 rent-agent.env 中加入：RUSTDESK_ADMIN_HELPER="%s"\n' "$DEST"
