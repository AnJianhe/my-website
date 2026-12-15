#!/bin/bash
# 自包含 AI 工具离线包的 Mac 双击入口。
# 用法：解压 zip 后双击本文件；保持 install-ai-tools.sh、install-offline.command 和 payload/ 在同一目录。
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
pause_if_tty() {
	if [ -t 0 ]; then
		printf '\n按回车键关闭窗口...'
		read -r _ || true
	fi
}

if [ ! -f "$HERE/install-ai-tools.sh" ] || [ ! -d "$HERE/payload" ]; then
	printf '找不到 install-ai-tools.sh 或 payload/。\n请先把 zip 完整解压，保持所有文件和 payload 文件夹在同一目录，再双击本文件。\n' >&2
	pause_if_tty
	exit 3
fi

printf '开始离线安装 AI 工具（DSH / Codex / Claude，不联网下载）...\n\n'
/bin/bash "$HERE/install-ai-tools.sh" --offline --bundle "$HERE/payload" --apply "$@"
rc=$?
if [ "$rc" -ne 0 ]; then
	printf '\n安装未完全成功（退出码 %s）。请保留上面的输出，必要时查看 ~/.rent-agent/ai-tools-last-failure.log。\n' "$rc" >&2
	pause_if_tty
	exit "$rc"
fi
printf '\n离线安装完成。\n'

# 一次性把自动检查任务也装上；以后缺工具时 LaunchAgent 会按小时补装（有网时）。
PLIST_SRC="$HERE/com.cathe.rentagent.tools.plist"
if [ -f "$PLIST_SRC" ]; then
	mkdir -p "$HOME/.rent-agent" "$HOME/Library/LaunchAgents"
	if install -m 700 "$HERE/install-ai-tools.sh" "$HOME/.rent-agent/install-ai-tools.sh" 2>/dev/null; then
		plist_tmp="$(mktemp "${TMPDIR:-/tmp}/rent-agent-tools.XXXXXX" 2>/dev/null || true)"
		if [ -n "$plist_tmp" ] && sed "s/REPLACE_ME/$(whoami)/g" "$PLIST_SRC" >"$plist_tmp" 2>/dev/null; then
			if install -m 644 "$plist_tmp" "$HOME/Library/LaunchAgents/com.cathe.rentagent.tools.plist" 2>/dev/null; then
				launchctl bootout "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.cathe.rentagent.tools.plist" >/dev/null 2>&1 || true
				if launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.cathe.rentagent.tools.plist" >/dev/null 2>&1; then
					printf '已启用每小时自动检查/补装（com.cathe.rentagent.tools）。\n'
				else
					printf '提示：自动检查任务未能加载；不影响本次已装好的工具。\n' >&2
				fi
			fi
		fi
		[ -n "$plist_tmp" ] && rm -f "$plist_tmp" 2>/dev/null || true
	fi
fi

pause_if_tty
exit 0
