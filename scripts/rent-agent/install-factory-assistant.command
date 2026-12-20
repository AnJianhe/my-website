#!/bin/bash
# CATHE 从零开始 root-owned bootstrap（原型；macOS）
#
# 管理员一次性安装；安装后 GUI 通过 /Library/Application Support/RentAgent/bin/factory-adminctl
# 访问固定动作 daemon。本脚本不会读取/记录任何密码；不把租客可写脚本安装成 root 执行入口。
#
# 用法：
#   bash install-factory-assistant.command                 # 只读预检（可在租客终端跑）
#   sudo bash install-factory-assistant.command --apply    # 管理员安装/升级（root）
# 可选：--source <部署包根> --layout <已Mac验证 layout.json>
#      --python <root-owned Python3.9+>  或  --python-pkg <官方python.org pkg> --python-pkg-sha256 <sha256>
#      --allow-user-owned-source（管理员已核对部署包 SHA256，但包在租客可写目录时必须显式确认）
# 缺 Python 时本脚本只给最小获取路径并退出，不会从租客 HOME 运行 Python。
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
PY=""
CANDIDATES="/usr/bin/python3 /usr/local/bin/python3 /opt/homebrew/bin/python3"
for p in $CANDIDATES; do
  if [ -x "$p" ] && "$p" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3,9) else 1)' >/dev/null 2>&1; then
    PY="$p"
    break
  fi
done
if [ -z "$PY" ]; then
  FW_BASE="/Library/Frameworks/Python.framework/Versions"
  if [ -d "$FW_BASE" ]; then
    PY="$(ls -1d "$FW_BASE"/*/bin/python3 2>/dev/null | sort -r | head -n 1)"
  fi
fi
if [ -z "$PY" ] || [ ! -x "$PY" ]; then
  cat >&2 <<'EOF'
[bootstrap-blocker] TRUSTED_PYTHON_MISSING

没有找到 root-owned Python 3.9+（不在租客 HOME 内）。安装器自身无法继续，且不会运行 ~/.rent-agent 或 ~/Downloads 里的 Python。

最小获取路径（任选其一）：
  1) 安装 Xcode Command Line Tools：`xcode-select --install`（安装后 /usr/bin/python3 是真实 root-owned Python 3）；
  2) 从 python.org 下载官方 macOS universal2 安装包（.pkg），核对官方 SHA256：
       shasum -a 256 ~/Downloads/python-3.x.y-macos11.pkg
     然后由管理员运行：
       sudo bash install-factory-assistant.command --apply \
         --python-pkg <已核对的.pkg> --python-pkg-sha256 <对应sha256>

拿到可信 Python 后再运行本安装器；不要用租客可写目录里的 Python。
EOF
  exit 78
fi

for arg in "$@"; do
  if [ "$arg" = "--apply" ] && [ "$(id -u)" != "0" ]; then
    cat >&2 <<'EOF'
[bootstrap-blocker] ROOT_REQUIRED_FOR_APPLY

--apply 需要管理员权限。请用管理员账号在终端运行：
  sudo bash install-factory-assistant.command --apply [选项]
不要从租客 GUI 直接以 root 执行本部署包里的脚本；安装完成后 GUI 只调用 root-owned factory-adminctl。
EOF
    exit 77
  fi
done

exec "$PY" -B "$HERE/factory-install.py" "$@"
