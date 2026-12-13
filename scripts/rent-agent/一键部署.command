#!/bin/bash
# Mac mini 上报代理交互式部署。请从实际需要运行的 macOS 账户执行。
set -euo pipefail
umask 077
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
HERE="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/.rent-agent"
PLIST="$HOME/Library/LaunchAgents/com.cathe.rentagent.plist"
AGENT="$HERE/rent-agent.sh"
RESET="$HERE/reset-macos.sh"

fail() { printf '\n%s\n' "$1"; exit 1; }
printf 'Mac mini 上报代理部署\n当前账户：%s\n安装目录：%s\n\n' "$(whoami)" "$DEST"
printf '%s\n' '此脚本会采集并上报设备运行指标及进程名；收到后台交付待办时，会读取一次 UU 协助 ID 和验证码并回传服务器（用于发给租客），不读取屏幕、文件或剪贴板。'
printf '%s\n' '交付前会运行同目录的 reset-macos.sh 清理该租客账户的用户级数据（部分隔离，默认 dry-run，只有交付时才真正清理；系统级残留不在范围内）。'
printf '%s\n' '协助 ID 和验证码不会写进日志或文件。请先确认已告知使用者；设备 token 不要发到聊天或放在 U 盘。'
[[ -f "$AGENT" ]] || fail '找不到同文件夹中的 rent-agent.sh。'
[[ -f "$RESET" ]] || fail '找不到同文件夹中的 reset-macos.sh（交付前客户隔离重置需要它）。'
command -v jq >/dev/null 2>&1 || fail '缺少 jq。请先安装 Homebrew 和 jq（brew install jq），然后重新运行。本脚本不会自动安装依赖。'
command -v python3 >/dev/null 2>&1 || fail '缺少 python3（用于安全生成 launchd 配置），请安装后重试。'
SERVICE="gui/$(id -u)/com.cathe.rentagent"
LOADED=0
if launchctl print "$SERVICE" >/dev/null 2>&1; then LOADED=1; fi
if [[ -e "$DEST" || -L "$DEST" || -e "$PLIST" || -L "$PLIST" || "$LOADED" == 1 ]]; then
  printf '\n检测到当前账户已有安装或启动项。删除将移除以下目录（包括配置、token 和日志）及启动项：\n%s\n%s\n' "$DEST" "$PLIST"
  printf '是否删除旧配置并重新安装？输入 y 确认，其余输入或直接回车将保留并退出：'
  IFS= read -r ANSWER || fail '已取消，原配置保留。'
  [[ "$ANSWER" == y || "$ANSWER" == Y ]] || fail '已取消，原配置保留。'
  if [[ "$LOADED" == 1 ]]; then
    if ! launchctl bootout "$SERVICE"; then
      fail '无法停止已有启动项，未删除原配置。请检查当前账户的 launchd 状态。'
    fi
  fi
  rm -f -- "$PLIST"
  rm -rf -- "$DEST"
  printf '%s\n' '旧配置已删除，接下来需要重新输入设备编号和 token。'
fi
printf '\n设备编号（使用后台新创建的设备编号）：'
IFS= read -r DEVICE_ID
[[ "$DEVICE_ID" =~ ^[A-Za-z0-9_-]{6,64}$ ]] || fail '设备编号必须为 6–64 位字母、数字、下划线或横线。'
printf '设备 token（输入不会显示）：'
IFS= read -r -s DEVICE_TOKEN
printf '\n'
[[ "$DEVICE_TOKEN" =~ ^[A-Fa-f0-9]{64}$ ]] || fail '设备 token 必须是 64 位十六进制字符。'
printf '\n确认安装并进行一次本机采集试运行？不会发送上报。输入 y 继续：'
IFS= read -r ANSWER
[[ "$ANSWER" == y || "$ANSWER" == Y ]] || fail '已取消，没有写入配置。'
mkdir -m 700 "$DEST"
cp "$AGENT" "$DEST/rent-agent.sh"
chmod 700 "$DEST/rent-agent.sh"
cp "$RESET" "$DEST/reset-macos.sh"
chmod 700 "$DEST/reset-macos.sh"
printf 'RENT_DEVICE_ID=%s\nRENT_DEVICE_TOKEN=%s\nRENT_API_BASE=https://mycathe.com\n' "$DEVICE_ID" "$DEVICE_TOKEN" > "$DEST/rent-agent.env"
chmod 600 "$DEST/rent-agent.env"
unset DEVICE_TOKEN
printf '\n进行本机试运行；只会采集指标，不会发送请求。\n'
if ! /bin/bash "$DEST/rent-agent.sh" --dry-run >/dev/null; then
  fail '本机试运行失败。配置已保存，未启用定时任务。请联系维护者排查；不要发送配置文件。'
fi
printf '%s\n' '本机试运行结束。此结果不证明服务器能接收上报。'
printf '\n是否启用每 5 分钟上报？启用后会立即向 mycathe.com 发送设备运行指标和进程名；收到交付待办时按上面的说明回传当次 UU 协助 ID 和验证码。输入 y 确认：'
IFS= read -r ANSWER
[[ "$ANSWER" == y || "$ANSWER" == Y ]] || { printf '%s\n' '未启用定时上报；本地配置保留。'; exit 0; }
mkdir -p "$HOME/Library/LaunchAgents"
export RENT_AGENT_DEST="$DEST" RENT_AGENT_PLIST="$PLIST"
python3 - <<'PY'
import os, plistlib
root=os.environ['RENT_AGENT_DEST']
config={'Label':'com.cathe.rentagent','ProgramArguments':['/bin/bash',os.path.join(root,'rent-agent.sh')], 'WorkingDirectory':root, 'StartInterval':300, 'RunAtLoad':True, 'StandardOutPath':os.path.join(root,'rent-agent.log'), 'StandardErrorPath':os.path.join(root,'rent-agent.log'), 'EnvironmentVariables':{'PATH':'/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'}, 'ProcessType':'Background', 'LowPriorityIO':True}
with open(os.environ['RENT_AGENT_PLIST'],'xb') as f: plistlib.dump(config,f)
PY
if ! launchctl bootstrap "gui/$(id -u)" "$PLIST"; then
  printf '%s\n' '启动失败。配置文件已保存，请检查当前账户是否处于图形登录状态；不要重复重置 token。'
  exit 1
fi
printf '\n%s\n' '定时任务已注册。请在后台核实设备是否上报；注册成功不代表连接凭据获取成功。'
printf '%s\n' '查看状态：launchctl print gui/$(id -u)/com.cathe.rentagent'
printf '%s\n' '停用：launchctl bootout gui/$(id -u) "$HOME/Library/LaunchAgents/com.cathe.rentagent.plist"'
printf '%s\n' '配置及日志在 ~/.rent-agent，请勿分享配置文件或包含凭据的日志。'
