#!/bin/bash
# 安装原生 GUI 并让它接管定时上报。只用于需要运行租赁代理的实际 macOS 账户。
# 顺序：装好并校验新 App → 停旧脚本任务并等待在途 rent-agent.sh 结束 → 启动新 GUI
# → 验证新 GUI 真的在跑 → 才移除旧 plist。新任务启动失败时会尝试恢复旧任务。
set -euo pipefail
[ "$(uname -s)" = Darwin ] || { printf '仅支持 macOS。\n' >&2; exit 3; }
[ "$(id -u)" != 0 ] || { printf '请用要显示 GUI 的普通账户运行，不要直接 sudo。\n' >&2; exit 3; }
[ -n "${HOME:-}" ] && [ -d "$HOME" ] || { printf '缺少有效的 HOME。\n' >&2; exit 3; }

HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$HERE/CATHE RENTAL.app"
DEST="/Applications/CATHE RENTAL.app"
LAUNCH_DIR="$HOME/Library/LaunchAgents"
DEST_PLIST="$LAUNCH_DIR/com.cathe.rentagent.console.plist"
OLD_PLIST="$LAUNCH_DIR/com.cathe.rentagent.plist"
OLD_LABEL="com.cathe.rentagent"
NEW_LABEL="com.cathe.rentagent.console"
DOMAIN="gui/$(id -u)"
OLD_SERVICE="$DOMAIN/$OLD_LABEL"
NEW_SERVICE="$DOMAIN/$NEW_LABEL"

fail() { printf '%s\n' "$1" >&2; exit 1; }

wait_label_gone() { # $1 = service, $2 = tries
	local i=0
	while /bin/launchctl print "$1" >/dev/null 2>&1; do
		i=$((i + 1))
		[ "$i" -ge "$2" ] && return 1
		/bin/sleep 1
	done
	return 0
}

wait_no_console() { # $1 = tries
	local i=0
	while /usr/bin/pgrep -f "$DEST/Contents/MacOS/[R]entConsole" >/dev/null 2>&1; do
		i=$((i + 1))
		[ "$i" -ge "$1" ] && return 1
		/bin/sleep 1
	done
	return 0
}

wait_no_agent_process() { # $1 = tries; 只用于尚未启动新 GUI 前，匹配旧的 rent-agent.sh 子进程
	local i=0
	while /usr/bin/pgrep -f "$HOME/.rent-agent/[r]ent-agent\.sh" >/dev/null 2>&1; do
		i=$((i + 1))
		[ "$i" -ge "$1" ] && return 1
		/bin/sleep 1
	done
	return 0
}

OLD_WAS_LOADED=0
restore_old() {
	/bin/launchctl bootout "$NEW_SERVICE" >/dev/null 2>&1 || true
	/bin/rm -f -- "$DEST_PLIST"
	if [ "$OLD_WAS_LOADED" = "1" ] && [ -f "$OLD_PLIST" ]; then
		if /bin/launchctl bootstrap "$DOMAIN" "$OLD_PLIST" >/dev/null 2>&1; then
			printf '已恢复旧的脚本定时上报任务（%s）。\n' "$OLD_LABEL" >&2
		else
			printf '警告：旧的脚本定时上报任务恢复失败，请检查 launchctl 与 %s。\n' "$OLD_PLIST" >&2
		fi
	fi
}

[ -x "$SRC/Contents/MacOS/RentConsole" ] || fail '找不到已编译的 App。请先在本目录运行 bash build-app.command。'
[ -f "$HOME/.rent-agent/rent-agent.sh" ] && [ -f "$HOME/.rent-agent/rent-agent.env" ] || fail '请先用 rent-agent/一键部署.command 完成代理安装和编号/token 配置。'
[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$SRC/Contents/Info.plist" 2>/dev/null || true)" = "$NEW_LABEL" ] || fail 'App 的 bundle identifier 不符合预期，未安装。'
/usr/bin/codesign --verify --deep --strict "$SRC" 2>/dev/null || fail 'App 的本地签名校验失败，请重新运行 build-app.command。'

printf '将把 CATHE RENTAL 安装到系统级 %s，并用它替换旧的脚本定时上报任务。\n' "$DEST"
/usr/bin/osascript - "$SRC" "$DEST" <<'APPLESCRIPT' || fail '安装到 /Applications 需要管理员授权，已取消或失败；旧定时任务未改动。'
on run argv
    set sourcePath to item 1 of argv
    set targetPath to item 2 of argv
    set backupPath to targetPath & ".previous"
    set commandText to "/bin/rm -rf -- " & quoted form of backupPath & "; if [ -e " & quoted form of targetPath & " ]; then /bin/mv " & quoted form of targetPath & " " & quoted form of backupPath & "; fi; if /usr/bin/ditto " & quoted form of sourcePath & " " & quoted form of targetPath & "; then /bin/rm -rf -- " & quoted form of backupPath & "; else if [ -e " & quoted form of backupPath & " ]; then /bin/rm -rf -- " & quoted form of targetPath & "; /bin/mv " & quoted form of backupPath & " " & quoted form of targetPath & "; fi; exit 1; fi"
    do shell script commandText with administrator privileges
end run
APPLESCRIPT
/usr/bin/codesign --verify --deep --strict "$DEST" 2>/dev/null || fail '安装后的应用签名校验失败；旧定时任务未改动。'

/bin/mkdir -p "$HOME/.rent-agent" "$LAUNCH_DIR"
home_escaped="$(printf '%s' "$HOME" | /usr/bin/sed 's/[&\\#]/\\&/g')"
/usr/bin/sed "s#/Users/REPLACE_ME#$home_escaped#g" "$HERE/com.cathe.rentagent.console.plist" > "$DEST_PLIST"
/bin/chmod 644 "$DEST_PLIST"
if ! /usr/bin/plutil -lint "$DEST_PLIST" >/dev/null 2>&1; then
	/bin/rm -f -- "$DEST_PLIST"
	fail '生成的 LaunchAgent plist 校验失败；旧定时任务未改动。'
fi

if /bin/launchctl print "$OLD_SERVICE" >/dev/null 2>&1; then OLD_WAS_LOADED=1; fi

# 先把本机可能残留的旧 GUI 实例停掉（之前装过开发版或手动打开过），避免单实例锁冲突/重复上报。
if /bin/launchctl print "$NEW_SERVICE" >/dev/null 2>&1; then
	/bin/launchctl bootout "$NEW_SERVICE" >/dev/null 2>&1 || true
	wait_label_gone "$NEW_SERVICE" 10 || true
fi
/usr/bin/pkill -f "$DEST/Contents/MacOS/[R]entConsole" >/dev/null 2>&1 || true
if ! wait_no_console 10; then
	if [ "$OLD_WAS_LOADED" = "1" ]; then
		/bin/launchctl bootstrap "$DOMAIN" "$OLD_PLIST" >/dev/null 2>&1 || true
	fi
	fail '旧的 GUI 进程没有退出；新 GUI 未启用，旧脚本任务未改动或已尝试恢复。请手动退出 CATHE RENTAL 后重试。'
fi

# 停旧脚本任务：避免新 GUI 立即上报与旧任务的在途交付/换码并发。旧 plist 暂不删除，失败可恢复。
if [ "$OLD_WAS_LOADED" = "1" ]; then
	printf '停止旧的脚本定时任务，等待在途 rent-agent.sh 结束（避免新旧同时上报）…\n'
	if ! /bin/launchctl bootout "$OLD_SERVICE" >/dev/null 2>&1; then
		fail '无法停止旧的脚本定时任务（com.cathe.rentagent）；新 GUI 尚未启用，旧任务保持原状。'
	fi
	if ! wait_label_gone "$OLD_SERVICE" 15; then
		fail '旧定时任务未在 15 秒内退出；新 GUI 尚未启用，旧 plist 保留。请稍后重试或检查 launchctl print。'
	fi
fi
if ! wait_no_agent_process 45; then
	printf '旧的 rent-agent.sh 子进程仍在运行（可能在处理交付/换码）。为避免并发，本次不启用新 GUI。\n' >&2
	printf '旧 plist 保留在 %s；请等它结束后重新运行本脚本。\n' "$OLD_PLIST" >&2
	exit 1
fi

/bin/launchctl enable "$NEW_SERVICE" >/dev/null 2>&1 || true
printf '启动新的原生 GUI 上报任务…\n'
if ! /bin/launchctl bootstrap "$DOMAIN" "$DEST_PLIST"; then
	restore_old
	fail '新的 GUI 上报任务启动失败；旧定时任务未被删除，且已尝试恢复。'
fi

STARTED=0
for _ in 1 2 3 4 5 6 7 8 9 10; do
	if /bin/launchctl print "$NEW_SERVICE" >/dev/null 2>&1 && /usr/bin/pgrep -f "$DEST/Contents/MacOS/[R]entConsole" >/dev/null 2>&1; then
		STARTED=1
		break
	fi
	/bin/sleep 1
done
if [ "$STARTED" != "1" ]; then
	restore_old
	fail '新的 GUI 进程未能保持运行（可能当前不是图形登录会话，或 App 启动失败）；旧定时任务已尝试恢复。'
fi

# 新 GUI 已验证在跑，才移除旧脚本任务的 plist。
/bin/rm -f -- "$OLD_PLIST"
if [ "$OLD_WAS_LOADED" = "1" ]; then
	printf '已停止旧的脚本定时任务并移除其 LaunchAgent plist。\n'
fi

printf '\n已安装原生 GUI 并接管定时上报。\n'
printf '查看 GUI：打开 %s（或点 Dock 图标）。\n' "$DEST"
printf '查看状态：launchctl print %s\n' "$NEW_SERVICE"
printf '临时停用：launchctl bootout %s（登录后仍会自启；彻底停用见 README）\n' "$NEW_SERVICE"
printf '日志：~/.rent-agent/console.log / console-error.log（GUI 不记录上报输出）。\n'
printf '应用为本地临时签名，未做 Apple 公证；首次打开如被拦截，请右键打开。\n'
