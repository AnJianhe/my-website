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
	if [ "$rc" -eq 75 ]; then
		printf '\n另一个安装任务正在运行，本次离线安装没有执行；请稍后重新双击本入口。\n' >&2
	else
		printf '\n安装未完全成功（退出码 %s）。请保留上面的输出，必要时查看 ~/.rent-agent/ai-tools-last-failure.log。\n' "$rc" >&2
	fi
	pause_if_tty
	exit "$rc"
fi
printf '\n离线安装完成。\n'

# 一次性把自动检查任务也装上；以后缺工具时 LaunchAgent 会按小时补装（有网时）。
# 注意：plist 里是 --apply --quiet（在线模式），只在本次全部成功时启用；失败时不要自动联网重试。
PLIST_SRC="$HERE/com.cathe.rentagent.tools.plist"
PLIST_DST="$HOME/Library/LaunchAgents/com.cathe.rentagent.tools.plist"
if [ -f "$PLIST_SRC" ]; then
	if mkdir -p "$HOME/.rent-agent" "$HOME/Library/LaunchAgents"; then
		if install -m 700 "$HERE/install-ai-tools.sh" "$HOME/.rent-agent/install-ai-tools.sh"; then
			plist_tmp="$(mktemp "${TMPDIR:-/tmp}/rent-agent-tools.XXXXXX" 2>/dev/null || true)"
			if [ -n "$plist_tmp" ]; then
				# 用实际 $HOME 替换模板里的 /Users/REPLACE_ME，不假设 home == /Users/$(whoami)。
				home_sed="$(printf '%s' "$HOME" | sed 's/[&\\#]/\\&/g')"
				if sed "s#/Users/REPLACE_ME#$home_sed#g" "$PLIST_SRC" >"$plist_tmp" 2>/dev/null; then
					if install -m 644 "$plist_tmp" "$PLIST_DST"; then
						launchctl bootout "gui/$(id -u)" "$PLIST_DST" >/dev/null 2>&1 || true
						sleep 1
						loaded=0
						for _try in 1 2 3; do
							if launchctl bootstrap "gui/$(id -u)" "$PLIST_DST" >/dev/null 2>&1; then
								loaded=1
								break
							fi
							sleep 1
						done
						if [ "$loaded" = 1 ]; then
							if launchctl print "gui/$(id -u)/com.cathe.rentagent.tools" >/dev/null 2>&1; then
								printf '已启用每小时自动检查/补装（com.cathe.rentagent.tools；在线模式，有缺项时会联网）。\n'
							else
								printf '提示：自动检查任务已提交但 launchctl print 查不到；不影响本次已装好的工具。\n' >&2
							fi
						else
							printf '提示：自动检查任务未能加载；不影响本次已装好的工具，可稍后按 README 手动安装。\n' >&2
						fi
					else
						printf '提示：无法写入 %s；自动检查任务未启用。\n' "$PLIST_DST" >&2
					fi
				else
					printf '提示：无法替换 plist 里的用户路径；自动检查任务未启用。\n' >&2
				fi
				rm -f "$plist_tmp" 2>/dev/null || true
			else
				printf '提示：创建临时 plist 文件失败；自动检查任务未启用。\n' >&2
			fi
		else
			printf '提示：无法把安装脚本复制到 ~/.rent-agent/；自动检查任务未启用。\n' >&2
		fi
	else
		printf '提示：无法创建 ~/.rent-agent 或 ~/Library/LaunchAgents；自动检查任务未启用。\n' >&2
	fi
else
	printf '提示：离线包里缺少 com.cathe.rentagent.tools.plist；自动检查任务未启用（工具本身已装好）。\n' >&2
fi

pause_if_tty
exit 0
