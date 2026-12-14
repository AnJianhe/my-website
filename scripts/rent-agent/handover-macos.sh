#!/bin/bash
# handover-macos.sh —— Mac mini 交付收尾（默认 dry-run）
#
# 由 rent-agent.sh 在「客户隔离重置已通过、结果已上报、交付凭据已回传」之后调用
# （见 README「交付收尾」；本期不改服务端接口，用 RESET_HANDOVER 本地开关代替
#  “服务端返回允许”的信号，接服务端时只需要在 rent-agent.sh 里换成读心跳/交付响应字段）。
#
# 按固定顺序收尾：
#   1. 核对 reset-macos.sh --apply --wipe-user-data 的结果 JSON：
#      必须 passed:true，且六个用户目录（文稿/下载/桌面/影片/音乐/图片）
#      要么出现在 items 里，要么现在已经不存在；否则拒绝继续。
#   2. 优雅退出所有前台应用（超时后 killall -TERM），排除 Finder / Dock /
#      SystemUIServer / loginwindow / 自己所在的终端 / 代理与重置脚本自身。
#   3. 核对 LaunchAgent 自启动注册：launchctl 是否加载、plist 是否存在、
#      ProgramArguments 是否指向存在的脚本、RunAtLoad/StartInterval 是否有值；
#      不通过就不重启。
#   4. 只读探测 TCC 相关路径（完全磁盘访问 / 屏幕录制）：只报告「存在/可读」，
#      **不能由脚本授予权限，也不能把 ls 可读当成 TCC 已授权/已验证**（JSON 里 verified:false）；
#      脚本不修改任何安全设置，权限需人工确认。
#   5. 尝试关闭开机提示音（best effort，按机型和系统版本，失败只记录不阻塞）。
#   6. 自动登录（默认不写）：只检测 FileVault 并提示人工在系统设置配置；
#      只有显式 RESET_AUTOLOGIN=1 才尝试写 autoLoginUser + /etc/kcpassword
#      （best effort，失败只记录不阻塞）。**绝不自动关闭 FileVault 或改安全设置**。
#   7. 重启闸门：硬前置通过 + sudo 可用 + 显式 RESET_REBOOT_CONFIRM=1（人工确认
#      自动登录及必要权限已处理/接受）后，才发起 1 分钟后重启
#      （sudo /sbin/shutdown -r +1）；缺任何一项都不重启（fail closed）。
#
# 用法：
#   ./handover-macos.sh                       # dry-run：只打印计划 + 最后一行 JSON
#   ./handover-macos.sh --apply               # 真执行；还需 RESET_REBOOT_CONFIRM=1 才会重启
#   RESET_REBOOT_CONFIRM=1 ./handover-macos.sh --apply
#                                              # 人工确认自动登录/必要权限后真执行并重启
#   ./handover-macos.sh --apply --no-reboot   # 真执行，但不重启（分步验证用；不需要确认开关）
#   ./handover-macos.sh --reset-json FILE     # 指定重置结果 JSON（取最后一行）
#                                              # 不指定时 --apply 会自己再跑一次
#                                              # reset-macos.sh --apply --wipe-user-data
#
# 环境变量（写成普通 KEY=1 行放进 ~/.rent-agent/rent-agent.env 也会被本脚本自己读取，
# 不依赖 rent-agent.sh 是否 export）：
#   RESET_TARGET_USER / HANDOVER_TARGET_USER  租客账户名，默认 rent（自动登录用）
#   RESET_TARGET_PASSWORD                     自动登录密码；只在 RESET_AUTOLOGIN=1 时用于生成
#                                             /etc/kcpassword，绝不打印、绝不写进 JSON/日志。
#                                             不设时从 ~/.rent-agent/rent-agent.env 读。
#   RESET_AUTOLOGIN=1                         显式 opt-in：才允许自动写 autoLoginUser 与
#                                             /etc/kcpassword；默认 0 只检测并提示人工配置。
#   RESET_REBOOT_CONFIRM=1                    显式人工确认：确认自动登录（已配置/明确接受）
#                                             与必要权限（TCC/FileVault 等）已处理、同意重启。
#                                             --apply 且要重启时缺省一律不重启（fail closed）。
#   RESET_SCRIPT                             重置脚本路径，默认同目录 reset-macos.sh
#   HANDOVER_RESET_JSON_FILE                 等价于 --reset-json（LaunchAgent 传不了参数时用）
#   HANDOVER_APP_WAIT_SECS                   退出应用后的等待秒数，默认 2
#   HANDOVER_QUIT_TIMEOUT                    单个应用退出/枚举的超时秒数，默认 5
#   HANDOVER_NO_REBOOT=1                     等价于 --no-reboot
#
# 输出：stdout 最后一行永远是单行 JSON，包含 dryRun 与每一步的 ok/skipped/reason。
# 依赖：macOS 自带 bash 3.2 + 标准命令；不需要 jq / python / node。
#
# 安全边界：
#   · 默认 dry-run：不关应用、不写任何偏好、不写 /etc/kcpassword、不重启；输出带 dryRun:true；
#     硬前置失败时 dry-run 也 passed:false（不误导）；
#   · 数据未确认清、自启动未确认、sudo 不可用、或缺少 RESET_REBOOT_CONFIRM=1 时**不重启**；
#   · 自动登录默认不写；只有 RESET_AUTOLOGIN=1 才尝试写 autoLoginUser/kcpassword；
#     FileVault 开启或状态未知时不写；**绝不自动关闭 FileVault、不改安全设置**；
#   · 权限步骤只报告可读性（verified:false），不把 ls 可读当成 TCC 已授权；
#   · --apply 只在 macOS 上、且当前账户等于租客账户时才进入系统级动作；
#   · kcpassword 临时文件用 trap 在退出/中断时清理；
#   · 密码只在进程内存和 /etc/kcpassword 里出现，不进命令行参数、不进日志、不进 JSON；
#   · 不修改 sudoers：缺 NOPASSWD 时只在 JSON/README 里给出建议行（含 /usr/bin/true 探测）。

set -uo pipefail

HANDOVER_VERSION="handover-2026-12-15"
SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P)" || SCRIPT_DIR=""
TARGET_USER="${HANDOVER_TARGET_USER:-${RESET_TARGET_USER:-rent}}"
HOME_RAW="${HOME:-}"
HOME_NORM=""
RESET_SCRIPT="${RESET_SCRIPT:-${SCRIPT_DIR}/reset-macos.sh}"
RESET_JSON_FILE=""
RESET_JSON=""
RESET_SOURCE=""
RESET_LOAD_REASON=""
MODE="dry-run"
NO_REBOOT=0
EMITTED=0
HARD_FAIL=0
HARD_REASON=""
STEPS_JSON=""
STEP_EXTRA=""
SUDO_OK=0
SUDO_REASON=""
REBOOT_COMMAND="sudo /sbin/shutdown -r +1"
PASSWORD=""
KCP_TMP=""
AUTOLOGIN_OPT_IN=0
REBOOT_CONFIRM=0
APP_WAIT_SECS="${HANDOVER_APP_WAIT_SECS:-2}"
QUIT_TIMEOUT="${HANDOVER_QUIT_TIMEOUT:-5}"

# 每个探测/操作完成后收集到这里的「人工还需要做什么」
MANUAL_ACTIONS=(
	"TCC 权限（完全磁盘访问 / 屏幕录制）无法由脚本授予：需要在「系统设置 → 隐私与安全性」里手动添加 /bin/bash（以及 Terminal）；脚本只做只读探测（ls 可读不等于 TCC 已授权/已验证），需人工确认"
)
# 缺 NOPASSWD 时给出的建议行（不自动写入 /etc/sudoers）
SUDOERS_LINES=()

# ---------- JSON 输出 ----------
# 说明：这里不把转义/数组拼装放进 $(...) 里用。bash 每次命令替换都会 fork 一个
# 子进程，拼一个 step 要 fork 几十次；macOS 上还好，Git Bash 上会让测试慢一个
# 数量级。所以统一用「函数写全局变量（ESCAPED / JSON_ARRAY）」的方式拼 JSON。
ESCAPED=""
esc() {
	local s="$1"
	s="${s//\\/\\\\}"
	s="${s//\"/\\\"}"
	s="${s//$'\n'/ }"
	s="${s//$'\r'/ }"
	s="${s//$'\t'/ }"
	ESCAPED="$s"
}

# 把参数拼成 JSON 字符串数组，结果放在 JSON_ARRAY 里；空数组是 []，单项过长截断。
# 400 字节上限：manualActions 里的中文提示按字节计，160 会把「需人工确认」等关键尾巴截掉。
JSON_ARRAY=""
json_array() {
	local out="" item
	for item in "$@"; do
		[ -n "$item" ] || continue
		if [ "${#item}" -gt 400 ]; then
			item="${item:0:397}..."
		fi
		esc "$item"
		if [ -n "$out" ]; then
			out="$out,\"$ESCAPED\""
		else
			out="\"$ESCAPED\""
		fi
	done
	JSON_ARRAY="[$out]"
}

step_extra() {
	if [ -n "$STEP_EXTRA" ]; then
		STEP_EXTRA="$STEP_EXTRA,$1"
	else
		STEP_EXTRA="$1"
	fi
}

# record_step NAME OK SKIPPED REASON —— OK/SKIPPED 用 true/false 字面量
record_step() {
	local name="$1" ok="$2" skipped="$3" reason="$4" frag
	if [ "${#reason}" -gt 400 ]; then
		reason="${reason:0:397}..."
	fi
	esc "$reason"
	frag="\"$name\":{\"ok\":$ok,\"skipped\":$skipped,\"reason\":\"$ESCAPED\""
	if [ -n "$STEP_EXTRA" ]; then
		frag="$frag,$STEP_EXTRA"
	fi
	frag="$frag}"
	if [ -n "$STEPS_JSON" ]; then
		STEPS_JSON="$STEPS_JSON,$frag"
	else
		STEPS_JSON="$frag"
	fi
	STEP_EXTRA=""
}

build_sudoers_lines() {
	SUDOERS_LINES=(
		"# /etc/sudoers.d/rent-agent-handover 建议内容（chmod 440 root:wheel，改完用 visudo -cf 校验）"
		"$TARGET_USER ALL=(root) NOPASSWD: /sbin/shutdown -r +1"
		"$TARGET_USER ALL=(root) NOPASSWD: /sbin/reboot"
		"$TARGET_USER ALL=(root) NOPASSWD: /usr/bin/true"
		"$TARGET_USER ALL=(root) NOPASSWD: /usr/bin/defaults write /Library/Preferences/com.apple.loginwindow autoLoginUser -string $TARGET_USER"
		"$TARGET_USER ALL=(root) NOPASSWD: /usr/bin/defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser"
		"$TARGET_USER ALL=(root) NOPASSWD: /bin/cp * /etc/kcpassword"
		"$TARGET_USER ALL=(root) NOPASSWD: /usr/sbin/chown root:wheel /etc/kcpassword"
		"$TARGET_USER ALL=(root) NOPASSWD: /bin/chmod 600 /etc/kcpassword"
		"$TARGET_USER ALL=(root) NOPASSWD: /usr/bin/stat -f * /etc/kcpassword"
		"$TARGET_USER ALL=(root) NOPASSWD: /usr/bin/defaults write /Library/Preferences/Audio/com.apple.audio.SystemSettings PlayStartupSound -bool false"
		"$TARGET_USER ALL=(root) NOPASSWD: /usr/sbin/nvram SystemAudioVolume=%00"
		"$TARGET_USER ALL=(root) NOPASSWD: /usr/sbin/nvram StartupMute=%01"
	)
}

emit_result() {
	local passed="$1" reason="$2" command_json sudoers_json manual_json dry_run_json
	EMITTED=1
	dry_run_json="false"
	if [ "$MODE" != "apply" ]; then
		dry_run_json="true"
	fi
	esc "$REBOOT_COMMAND"
	command_json="$ESCAPED"
	json_array "${SUDOERS_LINES[@]:-}"
	sudoers_json="$JSON_ARRAY"
	json_array "${MANUAL_ACTIONS[@]:-}"
	manual_json="$JSON_ARRAY"
	esc "$reason"
	printf '{"passed":%s,"mode":"%s","dryRun":%s,"scriptVersion":"%s","steps":{%s},"rebootCommand":"%s","sudoersSuggested":%s,"manualActions":%s,"reason":"%s"}\n' \
		"$passed" "$MODE" "$dry_run_json" "$HANDOVER_VERSION" "$STEPS_JSON" "$command_json" "$sudoers_json" "$manual_json" "$ESCAPED"
}

# kcpassword 临时文件只在这里统一清理：正常结束、失败 return、信号中断和意外退出都走 trap。
cleanup_kcpassword_tmp() {
	if [ -n "${KCP_TMP:-}" ]; then
		rm -f -- "$KCP_TMP" 2>/dev/null || true
		KCP_TMP=""
	fi
}

# 兜底：任何意外退出都保证 stdout 最后一行是合法 JSON。
on_exit() {
	local dry_run_json="false"
	cleanup_kcpassword_tmp
	if [ "$MODE" != "apply" ]; then
		dry_run_json="true"
	fi
	if [ "${EMITTED:-0}" -eq 0 ]; then
		EMITTED=1
		printf '{"passed":false,"mode":"%s","dryRun":%s,"scriptVersion":"%s","steps":{},"reason":"脚本异常终止"}\n' "$MODE" "$dry_run_json" "$HANDOVER_VERSION"
	fi
}
trap on_exit EXIT
trap 'cleanup_kcpassword_tmp; exit 130' INT
trap 'cleanup_kcpassword_tmp; exit 143' TERM
trap 'cleanup_kcpassword_tmp; exit 129' HUP

emit_fail() {
	local code="$1" reason="$2"
	record_step error false false "$reason"
	emit_result false "$reason"
	exit "$code"
}

finish() {
	local code="$1" reason="$2" passed="true"
	if [ "$HARD_FAIL" -ne 0 ]; then
		passed="false"
	fi
	emit_result "$passed" "$reason"
	exit "$code"
}

# ---------- 通用小工具 ----------
# 去掉首尾空白，结果放在 TRIMMED（不 fork 子进程）。
TRIMMED=""
trim_into() {
	local s="$1"
	s="${s#"${s%%[![:space:]]*}"}"
	s="${s%"${s##*[![:space:]]}"}"
	TRIMMED="$s"
}

in_array() {
	local needle="$1" item
	shift
	for item in "$@"; do
		[ "$item" = "$needle" ] && return 0
	done
	return 1
}

# 读文件的最后一行到 LAST_LINE（用 shell 内建，不 fork tail）。
LAST_LINE=""
read_last_line() {
	local line
	LAST_LINE=""
	while IFS= read -r line; do
		LAST_LINE="$line"
	done <"$1"
}

# 真执行前打印要跑的命令；dry-run 只打印计划。
plan_cmd() {
	if [ "$MODE" = "apply" ]; then
		printf '执行：%s\n' "$1"
	else
		printf '[dry-run] 将执行：%s\n' "$1"
	fi
}

# 带超时跑一条命令（bash 3.2 没有 timeout 命令，也没有带超时参数的 wait）。
# 正常结束返回命令自身退出码；超时返回 124。
# 看门狗脚本自己也可能卡在 sleep 上，所以清它时用 SIGKILL，避免 wait 又被拖住。
run_with_timeout() {
	local timeout_secs="$1" pid watchdog rc
	shift
	"$@" &
	pid=$!
	(
		sleep "$timeout_secs"
		kill -TERM "$pid" 2>/dev/null
		sleep 1
		kill -KILL "$pid" 2>/dev/null
	) >/dev/null 2>&1 &
	watchdog=$!
	wait "$pid"
	rc=$?
	kill -KILL "$watchdog" 2>/dev/null
	wait "$watchdog" 2>/dev/null
	return "$rc"
}

# ---------- 基本信息校验 ----------
validate_base() {
	if [ -z "$TARGET_USER" ]; then
		emit_fail 2 "租客账户名为空"
	fi
	case "$TARGET_USER" in
		*[!A-Za-z0-9._-]*)
			emit_fail 2 "租客账户名含非法字符：$TARGET_USER"
			;;
	esac
	if [ -z "$HOME_RAW" ]; then
		emit_fail 2 "主目录无效（HOME 为空）"
	fi
	case "$HOME_RAW" in
		/*) ;;
		*)
			emit_fail 2 "主目录无效（HOME 不是绝对路径）：$HOME_RAW"
			;;
	esac
	HOME_NORM="$HOME_RAW"
	while [ "${#HOME_NORM}" -gt 1 ] && [ "${HOME_NORM%/}" != "$HOME_NORM" ]; do
		HOME_NORM="${HOME_NORM%/}"
	done
	case "$HOME_NORM" in
		/ | /Users | /Users/Shared)
			emit_fail 2 "主目录无效（拒绝危险路径）：$HOME_NORM"
			;;
	esac
}

# launchd 启动的进程不保证带 HOME：dry-run / --apply 若 HOME 为空，都按账户记录只读取回
# /Users/<TARGET_USER>（仍然先要求 dscl 记录精确匹配，不放松校验；不写任何东西）。
resolve_home_from_dscl() {
	local desk_home
	if [ -n "$HOME_RAW" ]; then
		return 0
	fi
	if ! command -v dscl >/dev/null 2>&1; then
		return 0
	fi
	desk_home="$(dscl . -read "/Users/$TARGET_USER" NFSHomeDirectory 2>/dev/null)"
	case "$desk_home" in
		"NFSHomeDirectory: /Users/$TARGET_USER") HOME_RAW="/Users/$TARGET_USER" ;;
	esac
}

check_platform_for_apply() {
	if [ "$MODE" != "apply" ]; then
		return 0
	fi
	local os_name current_user
	os_name="$(uname -s 2>/dev/null)"
	if [ "$os_name" != "Darwin" ]; then
		emit_fail 3 "仅支持 macOS（Darwin），本次未执行任何系统级动作"
	fi
	current_user="$(id -un 2>/dev/null)"
	if [ "$current_user" != "$TARGET_USER" ]; then
		emit_fail 4 "当前账户是 $current_user，不是预期租客 $TARGET_USER，拒绝收尾"
	fi
}

print_banner() {
	local mode_label
	if [ "$MODE" = "apply" ]; then
		mode_label="apply（会真正关闭应用、写系统偏好、可能重启）"
	else
		mode_label="dry-run（只打印计划，不做任何修改、不重启）"
	fi
	printf '%s\n' 'Mac mini 交付收尾（handover-macos.sh）'
	printf '%s\n' '顺序：核对数据已清 → 关闭应用 → 核对自启动/权限 → 启动音/自动登录 → 重启'
	printf '%s\n' "模式：$mode_label"
	printf '%s\n' "租客账户（期望）：$TARGET_USER"
	printf '%s\n' "主目录：$HOME_NORM"
	if [ "$AUTOLOGIN_OPT_IN" -eq 1 ]; then
		printf '%s\n' '自动登录：已显式 opt-in（RESET_AUTOLOGIN=1），--apply 才尝试写 autoLoginUser + /etc/kcpassword'
	else
		printf '%s\n' '自动登录：默认不自动写入（只检测并提示人工在系统设置配置；RESET_AUTOLOGIN=1 才写）'
	fi
	if [ "$REBOOT_CONFIRM" -eq 1 ]; then
		printf '%s\n' '重启确认：已提供 RESET_REBOOT_CONFIRM=1（人工确认自动登录与必要权限已处理/接受）'
	else
		printf '%s\n' '重启确认：未提供 RESET_REBOOT_CONFIRM=1（--apply 缺省不重启；--no-reboot 不需要）'
	fi
	printf '%s\n' "重置结果来源：$([ -n "$RESET_JSON_FILE" ] && printf '%s' "$RESET_JSON_FILE" || printf '未指定（--apply 会自己跑 reset-macos.sh）')"
	if [ "$NO_REBOOT" -eq 1 ]; then
		printf '%s\n' '重启：已用 --no-reboot 跳过'
	fi
	printf '\n'
}

# ---------- 1. 核对数据已清 ----------
load_reset_json() {
	local out line
	if [ -n "$RESET_JSON_FILE" ]; then
		if [ ! -f "$RESET_JSON_FILE" ]; then
			RESET_LOAD_REASON="找不到重置结果文件：$RESET_JSON_FILE"
			return 1
		fi
		read_last_line "$RESET_JSON_FILE"
		RESET_JSON="$LAST_LINE"
		if [ -z "$RESET_JSON" ]; then
			RESET_LOAD_REASON="重置结果文件为空：$RESET_JSON_FILE"
			return 1
		fi
		RESET_SOURCE="file"
		return 0
	fi
	if [ "$MODE" = "apply" ]; then
		if [ ! -f "$RESET_SCRIPT" ]; then
			RESET_LOAD_REASON="没有 --reset-json，也找不到重置脚本：$RESET_SCRIPT"
			return 1
		fi
		plan_cmd "/bin/bash $RESET_SCRIPT --apply --wipe-user-data"
		if [ -x "$RESET_SCRIPT" ]; then
			out="$("$RESET_SCRIPT" --apply --wipe-user-data 2>/dev/null)"
		else
			out="$(/bin/bash "$RESET_SCRIPT" --apply --wipe-user-data 2>/dev/null)"
		fi
		RESET_JSON=""
		while IFS= read -r line; do
			RESET_JSON="$line"
		done <<EOF
$out
EOF
		if [ -z "$RESET_JSON" ]; then
			RESET_LOAD_REASON="重置脚本没有输出结果 JSON"
			return 1
		fi
		RESET_SOURCE="reset"
		return 0
	fi
	# dry-run 且没有结果：只展示重置脚本自己的 dry-run 计划（绝不删除）
	if [ -f "$RESET_SCRIPT" ]; then
		plan_cmd "/bin/bash $RESET_SCRIPT --dry-run --wipe-user-data（只打印计划）"
		if [ -x "$RESET_SCRIPT" ]; then
			"$RESET_SCRIPT" --dry-run --wipe-user-data 2>/dev/null | sed 's/^/[reset-dry-run] /'
		else
			/bin/bash "$RESET_SCRIPT" --dry-run --wipe-user-data 2>/dev/null | sed 's/^/[reset-dry-run] /'
		fi
	fi
	RESET_LOAD_REASON="dry-run 未执行重置，实际校验在 --apply 时进行"
	return 2
}

run_data_step() {
	local rc dir path items_text reason passed
	MISSING_DIRS=()
	CLEAN_DIRS=()
	ABSENT_DIRS=()
	STEP_EXTRA=""
	load_reset_json
	rc=$?
	if [ "$rc" -eq 2 ]; then
		step_extra '"source":"none"'
		step_extra '"verified":false'
		record_step dataClean true true "$RESET_LOAD_REASON"
		return 0
	fi
	if [ "$rc" -ne 0 ]; then
		step_extra '"source":"none"'
		record_step dataClean false false "$RESET_LOAD_REASON"
		# 硬前置失败：dry-run 也 passed:false（dryRun:true），不要误报「检查通过」
		HARD_FAIL=1
		HARD_REASON="数据未确认已清：$RESET_LOAD_REASON"
		return 1
	fi
	esc "$RESET_SOURCE"
	step_extra "\"source\":\"$ESCAPED\""
	passed=0
	case "$RESET_JSON" in
		*'"passed":true'* | *'"passed": true'*) passed=1 ;;
	esac
	if [ "$passed" -ne 1 ]; then
		record_step dataClean false false "重置结果不是 passed:true，拒绝继续收尾"
		HARD_FAIL=1
		HARD_REASON="数据未确认已清（重置结果 passed 不是 true）"
		return 1
	fi
	items_text=""
	case "$RESET_JSON" in
		*'"items":['*)
			items_text="${RESET_JSON#*\"items\":[}"
			items_text="${items_text%%]*}"
			;;
	esac
	for dir in Documents Downloads Desktop Movies Music Pictures; do
		path="$HOME_NORM/$dir"
		case "$items_text" in
			*"\"$path\""*)
				CLEAN_DIRS+=("$dir")
				;;
			*)
				if [ -e "$path" ] || [ -L "$path" ]; then
					MISSING_DIRS+=("$dir")
				else
					ABSENT_DIRS+=("$dir")
				fi
				;;
		esac
	done
	json_array "${CLEAN_DIRS[@]:-}"
	step_extra "\"cleaned\":$JSON_ARRAY"
	json_array "${ABSENT_DIRS[@]:-}"
	step_extra "\"absent\":$JSON_ARRAY"
	json_array "${MISSING_DIRS[@]:-}"
	step_extra "\"missing\":$JSON_ARRAY"
	if [ "${#MISSING_DIRS[@]}" -gt 0 ]; then
		reason="重置结果 passed:true，但以下用户目录仍然存在且不在 items 里：$(printf '%s ' "${MISSING_DIRS[@]}")"
		record_step dataClean false false "$reason"
		HARD_FAIL=1
		HARD_REASON="数据未确认已清（$reason）"
		return 1
	fi
	record_step dataClean true false "六个用户目录均已清理或本来不存在"
	return 0
}

# ---------- 2. 关闭所有前台应用 ----------
build_exclusions() {
	EXCLUDED_APPS=(
		Finder Dock SystemUIServer loginwindow ControlCenter NotificationCenter
		WindowServer Spotlight "System Events" bash zsh sh sudo osascript
		rent-agent.sh reset-macos.sh handover-macos.sh
	)
	# 自己所在的终端也不能关：关了等于把当前收尾进程一起杀掉。
	case "${TERM_PROGRAM:-}" in
		Apple_Terminal) EXCLUDED_APPS+=("Terminal") ;;
		iTerm.app) EXCLUDED_APPS+=("iTerm2" "iTerm") ;;
		vscode) EXCLUDED_APPS+=("Code" "Visual Studio Code") ;;
		WarpTerminal) EXCLUDED_APPS+=("Warp") ;;
		Hyper) EXCLUDED_APPS+=("Hyper") ;;
		WezTerm) EXCLUDED_APPS+=("WezTerm") ;;
		Tabby) EXCLUDED_APPS+=("Tabby") ;;
		ghostty) EXCLUDED_APPS+=("Ghostty") ;;
		Kitty) EXCLUDED_APPS+=("kitty") ;;
	esac
	EXCLUDED_APPS+=("Terminal" "iTerm2")
	# 一次性算出小写名单，判断时不再为每个候选应用 fork 一个 tr。
	EXCLUDED_LOWER=$'\n'"$(printf '%s\n' "${EXCLUDED_APPS[@]}" | tr '[:upper:]' '[:lower:]')"$'\n'
}

is_excluded_app() {
	local name="$1" lower
	lower="$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')"
	case "$EXCLUDED_LOWER" in
		*$'\n'"$lower"$'\n'*) return 0 ;;
	esac
	return 1
}

OSASCRIPT_ENUM='tell application "System Events" to get name of every process whose background only is false'
# 一次 AppleScript 调用里逐个 quit：比每个应用起一次 osascript 快得多，
# 单个应用卡住时整批受同一个超时保护（超时后照样走 killall -TERM）。
OSASCRIPT_QUIT_MULTI='on run argv
	repeat with appName in argv
		try
			tell application (appName as text) to quit
		end try
	end repeat
end run'

# 把 osascript 返回的「A, B, C」拆成数组（用 shell 内建，不依赖 sed/tr/临时文件）。
split_app_list() {
	local rest="$1" chunk
	CURRENT_APPS=()
	rest="$1"
	while [ -n "$rest" ]; do
		case "$rest" in
			*,*) chunk="${rest%%,*}" rest="${rest#*,}" ;;
			*) chunk="$rest" rest="" ;;
		esac
		trim_into "$chunk"
		if [ -n "$TRIMMED" ]; then
			CURRENT_APPS+=("$TRIMMED")
		fi
	done
	return 0
}

# 枚举前台（background only is false）应用，结果放进 CURRENT_APPS。
enumerate_current_apps() {
	local raw
	CURRENT_APPS=()
	raw="$(run_with_timeout "$QUIT_TIMEOUT" osascript -e "$OSASCRIPT_ENUM" 2>/dev/null)"
	[ -n "$raw" ] || return 1
	split_app_list "$raw"
	return 0
}

run_apps_step() {
	local app reason joined plan_line
	APPS_ALL=()
	APPS_TARGETS=()
	APPS_EXCLUDED=()
	APPS_TERMED=()
	APPS_CLOSED=()
	APPS_FAILED=()
	STEP_EXTRA=""
	if ! command -v osascript >/dev/null 2>&1; then
		record_step appsClosed false true "找不到 osascript，无法枚举/关闭应用（继续后面的检查）"
		return 0
	fi
	if ! enumerate_current_apps; then
		record_step appsClosed false false "枚举前台应用失败（osascript 无返回；可能需要「自动化」权限）"
		return 0
	fi
	for app in "${CURRENT_APPS[@]:-}"; do
		[ -n "$app" ] || continue
		APPS_ALL+=("$app")
		if is_excluded_app "$app"; then
			APPS_EXCLUDED+=("$app")
		else
			APPS_TARGETS+=("$app")
		fi
	done
	json_array "${APPS_EXCLUDED[@]:-}"
	step_extra "\"excluded\":$JSON_ARRAY"
	if [ "$MODE" != "apply" ]; then
		for app in "${APPS_TARGETS[@]:-}"; do
			[ -n "$app" ] || continue
			printf '[dry-run] 将优雅退出：%s\n' "$app"
		done
		json_array "${APPS_TARGETS[@]:-}"
		step_extra "\"wouldClose\":$JSON_ARRAY"
		record_step appsClosed true true "dry-run 只列出将关闭的应用（未执行）"
		return 0
	fi
	if [ "${#APPS_TARGETS[@]}" -eq 0 ]; then
		step_extra '"closed":[]'
		step_extra '"failed":[]'
		step_extra '"termed":[]'
		record_step appsClosed true false "没有需要关闭的前台应用"
		return 0
	fi
	# 第一轮：一次 osascript 里逐个优雅退出（整批受 QUIT_TIMEOUT 保护）
	joined=""
	for app in "${APPS_TARGETS[@]:-}"; do
		[ -n "$app" ] || continue
		joined="$joined${joined:+ }\"$app\""
	done
	printf '将优雅退出 %d 个应用：%s\n' "${#APPS_TARGETS[@]}" "$joined"
	plan_cmd "osascript -e '<逐个 quit>' -- ${APPS_TARGETS[*]}"
	run_with_timeout "$QUIT_TIMEOUT" osascript -e "$OSASCRIPT_QUIT_MULTI" -- "${APPS_TARGETS[@]}" >/dev/null 2>&1 || true
	[ "$APP_WAIT_SECS" = "0" ] || sleep "$APP_WAIT_SECS"
	# 第二轮：看谁还在跑，对它们统一 killall -TERM（killall 支持一次写多个进程名）
	REMAINING=()
	if enumerate_current_apps; then
		for app in "${CURRENT_APPS[@]:-}"; do
			[ -n "$app" ] || continue
			is_excluded_app "$app" && continue
			REMAINING+=("$app")
		done
	fi
	if [ "${#REMAINING[@]}" -gt 0 ] && command -v killall >/dev/null 2>&1; then
		plan_cmd "killall -TERM ${REMAINING[*]}"
		APPS_TERMED=("${REMAINING[@]}")
		killall -TERM "${REMAINING[@]}" >/dev/null 2>&1 || true
		[ "$APP_WAIT_SECS" = "0" ] || sleep "$APP_WAIT_SECS"
	fi
	# 第三轮：最终还在的前台应用 = 没关掉（重启会强制关闭，不阻塞）
	if enumerate_current_apps; then
		for app in "${CURRENT_APPS[@]:-}"; do
			[ -n "$app" ] || continue
			is_excluded_app "$app" && continue
			APPS_FAILED+=("$app")
		done
	else
		# 最后一次枚举失败时不能假装都关了，按「未知」处理
		APPS_FAILED=("${APPS_TARGETS[@]}")
	fi
	for app in "${APPS_TARGETS[@]:-}"; do
		[ -n "$app" ] || continue
		if in_array "$app" "${APPS_FAILED[@]:-}"; then
			:
		else
			APPS_CLOSED+=("$app")
		fi
	done
	json_array "${APPS_CLOSED[@]:-}"
	step_extra "\"closed\":$JSON_ARRAY"
	json_array "${APPS_FAILED[@]:-}"
	step_extra "\"failed\":$JSON_ARRAY"
	json_array "${APPS_TERMED[@]:-}"
	step_extra "\"termed\":$JSON_ARRAY"
	if [ "${#APPS_FAILED[@]}" -eq 0 ]; then
		record_step appsClosed true false "已关闭 ${#APPS_CLOSED[@]} 个应用"
	else
		reason="有 ${#APPS_FAILED[@]} 个应用未退出（重启会强制关闭，不阻塞重启）"
		record_step appsClosed false false "$reason"
	fi
	return 0
}

# ---------- 3. 核对自启动注册 ----------
# 纯 bash 解析 XML plist（LaunchAgent 装的是 XML；不依赖 plutil/awk）：
#   PLIST_ARGS          ProgramArguments 里的每个字符串（换行分隔）
#   PLIST_RUNATLOAD     true / false / 空
#   PLIST_STARTINTERVAL 整数 / 空
#   PLIST_LABEL_OK      1 = 有 Label string com.cathe.rentagent
PLIST_ARGS=""
PLIST_RUNATLOAD=""
PLIST_STARTINTERVAL=""
PLIST_LABEL_OK=0
parse_plist() {
	local line section="" value
	PLIST_ARGS=""
	PLIST_RUNATLOAD=""
	PLIST_STARTINTERVAL=""
	PLIST_LABEL_OK=0
	if [ ! -f "$1" ]; then
		return 1
	fi
	while IFS= read -r line; do
		case "$line" in
			*'<key>ProgramArguments</key>'*) section="args" ;;
			*'<key>RunAtLoad</key>'*) section="runatload" ;;
			*'<key>StartInterval</key>'*) section="startinterval" ;;
			*'<string>com.cathe.rentagent</string>'*) PLIST_LABEL_OK=1 ;;
		esac
		case "$section" in
			args)
				case "$line" in
					*'<string>'*)
						value="${line#*<string>}"
						value="${value%%</string>*}"
						if [ -n "$PLIST_ARGS" ]; then
							PLIST_ARGS="$PLIST_ARGS"$'\n'"$value"
						else
							PLIST_ARGS="$value"
						fi
						;;
					*'</array>'*) section="" ;;
				esac
				;;
			runatload)
				case "$line" in
					*'<true/>'*) PLIST_RUNATLOAD="true" section="" ;;
					*'<false/>'*) PLIST_RUNATLOAD="false" section="" ;;
				esac
				;;
			startinterval)
				case "$line" in
					*'<integer>'*)
						value="${line#*<integer>}"
						value="${value%%</integer>*}"
						PLIST_STARTINTERVAL="$value"
						section=""
						;;
				esac
				;;
		esac
	done <"$1"
	return 0
}

# 从 ProgramArguments 里挑出「存在且以 .sh 结尾」的脚本路径到 PROGRAM_PATH。
PROGRAM_PATH=""
pick_program_path() {
	local path
	PROGRAM_PATH=""
	while IFS= read -r path; do
		[ -n "$path" ] || continue
		case "$path" in
			*.sh)
				if [ -f "$path" ]; then
					PROGRAM_PATH="$path"
					return 0
				fi
				;;
		esac
	done <<EOF
$PLIST_ARGS
EOF
	return 1
}

run_autostart_step() {
	local plist registered registered_json plist_ok reasons list_out
	plist="$HOME_NORM/Library/LaunchAgents/com.cathe.rentagent.plist"
	STEP_EXTRA=""
	registered=0
	plist_ok=0
	PROGRAM_PATH=""
	PLIST_RUNATLOAD=""
	PLIST_STARTINTERVAL=""
	PLIST_LABEL_OK=0
	reasons=""

	if command -v launchctl >/dev/null 2>&1; then
		if launchctl print "gui/$(id -u)/com.cathe.rentagent" >/dev/null 2>&1; then
			registered=1
		else
			list_out="$(launchctl list 2>/dev/null)"
			case "$list_out" in
				*com.cathe.rentagent*) registered=1 ;;
			esac
		fi
	fi
	registered_json="false"
	[ "$registered" -eq 1 ] && registered_json="true"

	if [ -f "$plist" ] && [ ! -L "$plist" ]; then
		plist_ok=1
		parse_plist "$plist" || plist_ok=0
		if [ -n "$PLIST_ARGS" ]; then
			pick_program_path || PROGRAM_PATH=""
		fi
	fi

	esc "$plist"
	step_extra "\"plist\":\"$ESCAPED\""
	step_extra "\"registered\":$registered_json"
	esc "$PROGRAM_PATH"
	step_extra "\"program\":\"$ESCAPED\""
	esc "$PLIST_RUNATLOAD"
	step_extra "\"runAtLoad\":\"$ESCAPED\""
	esc "$PLIST_STARTINTERVAL"
	step_extra "\"startInterval\":\"$ESCAPED\""

	if [ "$plist_ok" -ne 1 ]; then
		reasons="plist 不存在或无法解析：$plist"
	elif [ "$PLIST_LABEL_OK" -eq 0 ]; then
		reasons="plist 里没有 Label=com.cathe.rentagent"
	elif [ -z "$PROGRAM_PATH" ] || [ ! -f "$PROGRAM_PATH" ]; then
		reasons="ProgramArguments 未指向存在的 .sh 脚本"
	elif [ "$PLIST_RUNATLOAD" != "true" ] && { [ -z "$PLIST_STARTINTERVAL" ] || [ "$PLIST_STARTINTERVAL" -le 0 ] 2>/dev/null; }; then
		reasons="RunAtLoad 和 StartInterval 都没有有效值"
	elif [ "$registered" -ne 1 ]; then
		reasons="launchctl 里没有加载 com.cathe.rentagent"
	fi

	if [ -n "$reasons" ]; then
		record_step autostart false false "$reasons（不重启）"
		# 硬前置失败：dry-run 也 passed:false（dryRun:true），不要误报「检查通过」
		HARD_FAIL=1
		HARD_REASON="自启动未确认：$reasons"
		return 1
	fi
	record_step autostart true false "launchd 已注册，plist 与 ProgramArguments 有效"
	return 0
}

# ---------- 4. 权限（TCC）尽力检测 ----------
run_permissions_step() {
	local path exists readable denied missing probes_json item ok reason exists_json
	denied=0
	missing=0
	probes_json=""
	TCC_PROBES=(
		"$HOME_NORM/Library/Safari"
		"$HOME_NORM/Library/Mail"
		"$HOME_NORM/Library/Application Support/com.apple.TCC"
		"$HOME_NORM/Library/Messages"
		"/Library/Application Support/com.apple.TCC/TCC.db"
	)
	STEP_EXTRA=""
	for path in "${TCC_PROBES[@]}"; do
		exists=0
		readable="false"
		if [ -e "$path" ] || [ -L "$path" ]; then
			exists=1
			if ls "$path" >/dev/null 2>&1; then
				readable="true"
			else
				denied=$((denied + 1))
			fi
		else
			missing=$((missing + 1))
		fi
		exists_json="false"
		[ "$exists" -eq 1 ] && exists_json="true"
		esc "$path"
		item="{\"path\":\"$ESCAPED\",\"exists\":$exists_json,\"readable\":$readable}"
		if [ -n "$probes_json" ]; then
			probes_json="$probes_json,$item"
		else
			probes_json="$item"
		fi
	done
	step_extra "\"probes\":[$probes_json]"
	step_extra "\"unreadable\":$denied"
	step_extra "\"missing\":$missing"
	step_extra '"verified":false'
	step_extra '"tccGranted":"unknown"'
	# 只读探测永远不算「已验证/已授权」：ls 可读不代表 TCC 真的放行。
	ok="false"
	if [ "$denied" -gt 0 ]; then
		reason="有 $denied 个受保护路径不可读（TCC 拒绝或权限不足）；TCC 权限只能人工授予，脚本只报告现状（verified:false），需人工在「系统设置 → 隐私与安全性」处理"
	else
		reason="只读探测完成：受保护路径当前可读；但 ls 可读不等于 TCC 已授权，权限步骤只报告、不视为已验证（verified:false），TCC 权限只能人工授予"
	fi
	record_step permissions "$ok" false "$reason"
}

# 判断 nvram -p 的输出里有没有某个键（只 fork 一次 nvram）。
nvram_has() {
	local dump
	dump="$(nvram -p 2>/dev/null)"
	case "$dump" in
		*"$1"*) return 0 ;;
	esac
	return 1
}

# ---------- 5. 开机提示音（best effort） ----------
run_startup_sound_step() {
	local product_version major arch readback attempt_ok manual_needed reason
	local attempts=()
	STEP_EXTRA=""
	product_version="$(sw_vers -productVersion 2>/dev/null)"
	major="${product_version%%.*}"
	case "$major" in
		'' | *[!0-9]*) major=0 ;;
	esac
	arch="$(uname -m 2>/dev/null)"
	attempt_ok=0
	manual_needed=0

	printf '开机提示音：系统 %s / 架构 %s\n' "${product_version:-unknown}" "${arch:-unknown}"

	if [ "$MODE" != "apply" ]; then
		if [ "$arch" = "arm64" ] || [ "$major" -ge 14 ]; then
			printf '[dry-run] 将尝试：sudo /usr/bin/defaults write /Library/Preferences/Audio/com.apple.audio.SystemSettings PlayStartupSound -bool false\n'
			printf '[dry-run] 将尝试：sudo /usr/sbin/nvram SystemAudioVolume=%%00\n'
			attempts+=("dry-run：macOS ${product_version:-unknown} / ${arch:-unknown} 走 defaults + nvram 尽力尝试（Apple Silicon 上 nvram 通常无效）")
		else
			printf '[dry-run] 将尝试：sudo nvram StartupMute=%%01\n'
			printf '[dry-run] 将尝试：sudo nvram SystemAudioVolume=%%00\n'
			attempts+=("dry-run：Intel 机型走 nvram StartupMute/SystemAudioVolume")
		fi
		json_array "${attempts[@]:-}"
		step_extra "\"attempts\":$JSON_ARRAY"
		step_extra '"method":"dry-run"'
		step_extra '"reliable":false'
		record_step startupSound true true "dry-run 只打印计划；--apply 会按机型和系统版本尽力关闭"
		return 0
	fi

	if [ "$arch" = "arm64" ] || [ "$major" -ge 14 ]; then
		# macOS 14+/Apple Silicon：系统设置里只有「启动时播放声音」开关，
		# 没有 Apple 官方文档化的 CLI 键。先尽力写一个常见的候选键并读回，
		# 写不进去/读回不一致就如实报告需要人工。
		plan_cmd "sudo /usr/bin/defaults write /Library/Preferences/Audio/com.apple.audio.SystemSettings PlayStartupSound -bool false"
		if sudo /usr/bin/defaults write /Library/Preferences/Audio/com.apple.audio.SystemSettings PlayStartupSound -bool false >/dev/null 2>&1; then
			readback="$(sudo /usr/bin/defaults read /Library/Preferences/Audio/com.apple.audio.SystemSettings PlayStartupSound 2>/dev/null)"
			case "$readback" in
				0 | false)
					attempts+=("defaults:PlayStartupSound 已写入，读回 $readback（非 Apple 官方文档键，需重启后人工确认）")
					attempt_ok=1
					;;
				*)
					attempts+=("defaults:PlayStartupSound 写入后读回异常（${readback:-空}）")
					;;
			esac
		else
			attempts+=("defaults:PlayStartupSound 写入失败（需要 NOPASSWD sudo 或该键不可写）")
		fi
		plan_cmd "sudo /usr/sbin/nvram SystemAudioVolume=%00"
		if sudo /usr/sbin/nvram SystemAudioVolume=%00 >/dev/null 2>&1 && nvram_has SystemAudioVolume; then
			attempts+=("nvram:SystemAudioVolume=%00 已写入")
			attempt_ok=1
		else
			attempts+=("nvram:SystemAudioVolume=%00 不可用或未生效（Apple Silicon 常见）")
		fi
		manual_needed=1
	else
		# Intel 老机型：nvram StartupMute / SystemAudioVolume
		plan_cmd "sudo /usr/sbin/nvram StartupMute=%01"
		if sudo /usr/sbin/nvram StartupMute=%01 >/dev/null 2>&1 && nvram_has StartupMute; then
			attempts+=("nvram:StartupMute=%01 已写入")
			attempt_ok=1
		else
			attempts+=("nvram:StartupMute=%01 不可用或未生效")
		fi
		plan_cmd "sudo /usr/sbin/nvram SystemAudioVolume=%00"
		if sudo /usr/sbin/nvram SystemAudioVolume=%00 >/dev/null 2>&1 && nvram_has SystemAudioVolume; then
			attempts+=("nvram:SystemAudioVolume=%00 已写入")
			attempt_ok=1
		else
			attempts+=("nvram:SystemAudioVolume=%00 不可用或未生效")
		fi
	fi

	json_array "${attempts[@]:-}"
	step_extra "\"attempts\":$JSON_ARRAY"
	step_extra "\"reliable\":false"
	if [ "$attempt_ok" -eq 1 ]; then
		reason="已尽力写入一项设置，但开机提示音是否真正关闭需要重启后确认；若仍有声音，请人工在「系统设置 → 声音」关闭「启动时播放声音」"
		if [ "$manual_needed" -eq 1 ]; then
			MANUAL_ACTIONS+=("确认开机提示音：Apple Silicon/macOS 14+ 没有官方 CLI 键，必要时在「系统设置 → 声音」关闭「启动时播放声音」")
		fi
		record_step startupSound true false "$reason"
	else
		MANUAL_ACTIONS+=("开机提示音未确认关闭：请在「系统设置 → 声音」关闭「启动时播放声音」（Apple Silicon/macOS 14+ 没有可靠的 CLI 键）")
		record_step startupSound false false "没有可用的自动方法关闭开机提示音；需要人工在「系统设置 → 声音」关闭「启动时播放声音」"
	fi
	return 0
}

# ---------- 6. 开机自动登录（best effort） ----------
# 从 rent-agent.env 里读 RESET_TARGET_PASSWORD，结果放在 ENV_PASSWORD（不 fork grep）。
ENV_PASSWORD=""
read_env_password() {
	local line val
	ENV_PASSWORD=""
	[ -f "$1" ] || return 1
	while IFS= read -r line; do
		case "$line" in
			'' | '#'*) continue ;;
			RESET_TARGET_PASSWORD=*) val="${line#RESET_TARGET_PASSWORD=}" ;;
			*[[:space:]]RESET_TARGET_PASSWORD=*) val="${line##*RESET_TARGET_PASSWORD=}" ;;
			*) continue ;;
		esac
		case "$val" in
			\"*\") val="${val#\"}" val="${val%\"}" ;;
			\'*\') val="${val#\'}" val="${val%\'}" ;;
		esac
		[ -n "$val" ] || continue
		ENV_PASSWORD="$val"
		return 0
	done <"$1"
	return 1
}

read_target_password() {
	local f
	PASSWORD=""
	PASSWORD_SOURCE=""
	if [ -n "${RESET_TARGET_PASSWORD:-}" ]; then
		PASSWORD="$RESET_TARGET_PASSWORD"
		PASSWORD_SOURCE="env"
		return 0
	fi
	for f in "$HOME_NORM/.rent-agent/rent-agent.env" "$SCRIPT_DIR/rent-agent.env"; do
		if read_env_password "$f"; then
			PASSWORD="$ENV_PASSWORD"
			ENV_PASSWORD=""
			PASSWORD_SOURCE="$f"
			return 0
		fi
	done
	return 1
}

password_available() {
	local f
	if [ -n "${RESET_TARGET_PASSWORD:-}" ]; then
		return 0
	fi
	for f in "$HOME_NORM/.rent-agent/rent-agent.env" "$SCRIPT_DIR/rent-agent.env"; do
		if read_env_password "$f"; then
			ENV_PASSWORD=""
			return 0
		fi
	done
	return 1
}

# 从 rent-agent.env 里读取单个开关（handover 由 rent-agent 以子进程调用；rent-agent 只是
# source 而不 export，所以这里直接读文件，保证写进 rent-agent.env 的开关能生效）。
ENV_VALUE=""
read_env_value() {
	local key="$1" f line val
	ENV_VALUE=""
	for f in "$HOME_NORM/.rent-agent/rent-agent.env" "$SCRIPT_DIR/rent-agent.env"; do
		[ -f "$f" ] || continue
		while IFS= read -r line; do
			trim_into "$line"
			line="$TRIMMED"
			case "$line" in
				'' | '#'*) continue ;;
				"export $key"=*) val="${line#"export $key"=}" ;;
				"$key"=*) val="${line#"$key"=}" ;;
				*) continue ;;
			esac
			case "$val" in
				\"*\") val="${val#\"}" val="${val%\"}" ;;
				\'*\') val="${val#\'}" val="${val%\'}" ;;
			esac
			trim_into "$val"
			val="${TRIMMED%%[[:space:]]*}"
			[ -n "$val" ] || continue
			ENV_VALUE="$val"
			return 0
		done <"$f"
	done
	return 1
}

# 两个安全开关只认字面量 1：环境变量优先，其次 ~/.rent-agent/rent-agent.env（或脚本同目录）。
resolve_options() {
	local v
	AUTOLOGIN_OPT_IN=0
	REBOOT_CONFIRM=0
	if [ -n "${RESET_AUTOLOGIN:-}" ]; then
		v="$RESET_AUTOLOGIN"
	elif read_env_value RESET_AUTOLOGIN; then
		v="$ENV_VALUE"
	else
		v="0"
	fi
	trim_into "$v"
	[ "$TRIMMED" = "1" ] && AUTOLOGIN_OPT_IN=1
	if [ -n "${RESET_REBOOT_CONFIRM:-}" ]; then
		v="$RESET_REBOOT_CONFIRM"
	elif read_env_value RESET_REBOOT_CONFIRM; then
		v="$ENV_VALUE"
	else
		v="0"
	fi
	trim_into "$v"
	[ "$TRIMMED" = "1" ] && REBOOT_CONFIRM=1
}

# macOS 自动登录的 /etc/kcpassword：
#   · 固定 11 字节 key：7D 89 52 23 D2 BC DD EA A3 B9 1F；
#   · 明文先补 0x00 到 12 字节的整数倍，且至少补 1 个 0（len%12==0 时补 12 个）；
#   · 再逐字节与 key 循环 XOR（补的 0 也要 XOR，不是原样追加）。
# 已知识别向量："short" -> 0ee13d51a6bcddeaa3b91f7d（12 字节）；12 字节密码 -> 24 字节。
# 纯 bash 实现，不依赖 python/node；密码只在本进程内存和临时文件里出现。
KCP_KEY=(125 137 82 35 210 188 221 234 163 185 31)

write_kcpassword_file() {
	local pass="$1" out="$2" byte dec key count total
	: >"$out" || return 1
	count=0
	for byte in $(printf '%s' "$pass" | od -An -tu1 -v); do
		key="${KCP_KEY[$((count % 11))]}"
		dec=$((byte ^ key))
		printf "\\$(printf '%03o' "$dec")" >>"$out" || return 1
		count=$((count + 1))
	done
	# 至少补 1 个 0，并补到 12 的整数倍：count%12==0 时 12-(count%12) 正好是 12。
	total=$((count + 12 - (count % 12)))
	while [ "$count" -lt "$total" ]; do
		key="${KCP_KEY[$((count % 11))]}"
		dec=$((0 ^ key))
		printf "\\$(printf '%03o' "$dec")" >>"$out" || return 1
		count=$((count + 1))
	done
	chmod 600 "$out" 2>/dev/null || true
	return 0
}

install_kcpassword() {
	local tmp="$1" perms
	sudo /bin/cp "$tmp" /etc/kcpassword >/dev/null 2>&1 || return 1
	sudo /usr/sbin/chown root:wheel /etc/kcpassword >/dev/null 2>&1 || return 1
	sudo /bin/chmod 600 /etc/kcpassword >/dev/null 2>&1 || return 1
	perms="$(sudo /usr/bin/stat -f '%Su %Sg %Sp' /etc/kcpassword 2>/dev/null)"
	case "$perms" in
		"root wheel -rw-------"* | "root wheel 600"*) return 0 ;;
	esac
	return 1
}

run_auto_login_step() {
	local fdv filevault current reason tmp optin_json
	STEP_EXTRA=""
	filevault="unknown"
	current=""
	tmp=""
	optin_json="false"
	[ "$AUTOLOGIN_OPT_IN" -eq 1 ] && optin_json="true"

	if command -v fdesetup >/dev/null 2>&1; then
		fdv="$(fdesetup status 2>/dev/null)"
		case "$fdv" in
			*"FileVault is On"*) filevault="on" ;;
			*"FileVault is Off"*) filevault="off" ;;
			*) filevault="unknown" ;;
		esac
	fi
	step_extra "\"filevault\":\"$filevault\""
	step_extra "\"optIn\":$optin_json"
	step_extra '"verified":false'
	step_extra '"manualRequired":true'

	if [ "$filevault" = "on" ]; then
		MANUAL_ACTIONS+=("FileVault 已开启：自动登录不可行；脚本不会自动关闭 FileVault，也不会改任何安全设置；如需自动登录，请人工评估后关闭 FileVault 并重启，或接受不自动登录")
		record_step autoLogin false true "FileVault 已开启：预启动需要密码，自动登录不可能；脚本不会自动关闭 FileVault（不自动改安全设置），本次不写 autoLoginUser/kcpassword"
		return 0
	fi

	if [ "$MODE" != "apply" ]; then
		if [ "$AUTOLOGIN_OPT_IN" -ne 1 ]; then
			MANUAL_ACTIONS+=("自动登录默认不自动写入：请在「系统设置 → 用户与群组 → 自动登录」手动配置；或确认 FileVault 已关闭后设 RESET_AUTOLOGIN=1 并重跑")
			record_step autoLogin false true "dry-run：未设置 RESET_AUTOLOGIN=1，默认不写 autoLoginUser/kcpassword；只检测 FileVault=$filevault 并提示人工在系统设置配置"
			return 0
		fi
		if [ "$SUDO_OK" -ne 1 ]; then
			MANUAL_ACTIONS+=("自动登录已 opt-in 但 sudo 不可用：先按 README 配置 NOPASSWD sudo，或手动在「系统设置 → 用户与群组 → 自动登录」配置")
			record_step autoLogin false true "dry-run：已 opt-in 但 sudo 不可用（$SUDO_REASON），--apply 会跳过自动登录写入"
			return 0
		fi
		if password_available; then
			step_extra '"passwordAvailable":true'
			printf '[dry-run] 将执行：sudo /usr/bin/defaults write /Library/Preferences/com.apple.loginwindow autoLoginUser -string %s\n' "$TARGET_USER"
			printf '[dry-run] 将写入 /etc/kcpassword（600 root:wheel，密码不打印；11 字节 key XOR + 补零到 12 字节倍数）\n'
			MANUAL_ACTIONS+=("自动登录写入后需人工确认生效：重启后验证自动登录；若未生效，手动在「系统设置 → 用户与群组 → 自动登录」配置")
			record_step autoLogin true true "dry-run：已 opt-in 且 FileVault=$filevault；--apply 会写 autoLoginUser 与 /etc/kcpassword（密码不打印）"
		else
			step_extra '"passwordAvailable":false'
			MANUAL_ACTIONS+=("自动登录已 opt-in 但缺少 RESET_TARGET_PASSWORD：把密码写进 ~/.rent-agent/rent-agent.env（权限 600）后重跑，或人工在系统设置配置")
			record_step autoLogin false true "dry-run：已 opt-in，但缺少 RESET_TARGET_PASSWORD；--apply 时自动登录会跳过"
		fi
		return 0
	fi

	if [ "$AUTOLOGIN_OPT_IN" -ne 1 ]; then
		MANUAL_ACTIONS+=("自动登录默认不自动写入：请在「系统设置 → 用户与群组 → 自动登录」手动配置；如需脚本写入，设 RESET_AUTOLOGIN=1 并确保 FileVault 关闭；确认自动登录与权限已处理后设 RESET_REBOOT_CONFIRM=1 再重启")
		record_step autoLogin false true "未设置 RESET_AUTOLOGIN=1：默认不写 autoLoginUser/kcpassword，只提示人工配置（FileVault=$filevault）"
		return 0
	fi

	if [ "$SUDO_OK" -ne 1 ]; then
		MANUAL_ACTIONS+=("自动登录已 opt-in 但 sudo 不可用：先按 README 配置 NOPASSWD sudo，或手动在「系统设置 → 用户与群组 → 自动登录」配置")
		record_step autoLogin false true "已 opt-in 但 sudo 不可用（$SUDO_REASON），跳过自动登录写入（不尝试 sudo 写入）"
		return 0
	fi

	if [ "$filevault" != "off" ]; then
		MANUAL_ACTIONS+=("无法确认 FileVault 状态：自动登录保守跳过；请人工确认 FileVault 已关闭或接受不自动登录")
		record_step autoLogin false true "无法确认 FileVault 状态（fdesetup 不可用或状态异常），保守跳过自动登录"
		return 0
	fi

	if ! read_target_password; then
		MANUAL_ACTIONS+=("自动登录已 opt-in 但缺少 RESET_TARGET_PASSWORD：把密码写进 ~/.rent-agent/rent-agent.env（权限 600）后重跑，或手动在「系统设置 → 用户与群组 → 自动登录」配置")
		record_step autoLogin false false "缺少 RESET_TARGET_PASSWORD（环境变量或 ~/.rent-agent/rent-agent.env），无法生成 /etc/kcpassword；需人工配置自动登录"
		return 0
	fi
	step_extra '"passwordAvailable":true'

	current="$(sudo /usr/bin/defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser 2>/dev/null)"
	esc "$current"
	step_extra "\"currentUser\":\"$ESCAPED\""

	printf '自动登录：写入 autoLoginUser=%s（当前为 %s）\n' "$TARGET_USER" "${current:-未设置}"
	plan_cmd "sudo /usr/bin/defaults write /Library/Preferences/com.apple.loginwindow autoLoginUser -string $TARGET_USER"
	if ! sudo /usr/bin/defaults write /Library/Preferences/com.apple.loginwindow autoLoginUser -string "$TARGET_USER" >/dev/null 2>&1; then
		PASSWORD=""
		MANUAL_ACTIONS+=("自动登录未完成：sudo defaults write 失败，参考 README 的 sudoers 建议或手动在「系统设置 → 用户与群组」配置")
		record_step autoLogin false false "写入 autoLoginUser 失败（可能缺少 NOPASSWD sudo）"
		return 0
	fi

	tmp="$(mktemp "${TMPDIR:-/tmp}/handover-kcp.XXXXXX" 2>/dev/null)"
	if [ -z "$tmp" ]; then
		PASSWORD=""
		MANUAL_ACTIONS+=("自动登录未完成：创建 /etc/kcpassword 临时文件失败；请手动配置")
		record_step autoLogin false false "创建 /etc/kcpassword 临时文件失败"
		return 0
	fi
	KCP_TMP="$tmp"
	if ! write_kcpassword_file "$PASSWORD" "$tmp"; then
		cleanup_kcpassword_tmp
		PASSWORD=""
		MANUAL_ACTIONS+=("自动登录未完成：生成 /etc/kcpassword 内容失败；请手动配置")
		record_step autoLogin false false "生成 /etc/kcpassword 内容失败"
		return 0
	fi
	plan_cmd "sudo /bin/cp <临时文件> /etc/kcpassword && sudo /usr/sbin/chown root:wheel /etc/kcpassword && sudo /bin/chmod 600 /etc/kcpassword"
	if ! install_kcpassword "$tmp"; then
		cleanup_kcpassword_tmp
		PASSWORD=""
		MANUAL_ACTIONS+=("自动登录未完成：/etc/kcpassword 写入失败，参考 README 的 sudoers 建议或手动配置")
		record_step autoLogin false false "写入 /etc/kcpassword 失败（可能缺少 NOPASSWD sudo）"
		return 0
	fi
	cleanup_kcpassword_tmp
	PASSWORD=""
	PASSWORD_SOURCE=""
	MANUAL_ACTIONS+=("自动登录写入后需人工确认生效：重启后验证自动登录；若未生效，优先检查 FileVault/密码/sudo，并手动在「系统设置 → 用户与群组 → 自动登录」配置")

	reason="已写入 autoLoginUser 和 /etc/kcpassword（600 root:wheel）；重启后应能自动登录"
	if [ "$current" != "$TARGET_USER" ]; then
		reason="已将 autoLoginUser 从「${current:-未设置}」改为 $TARGET_USER 并写入 /etc/kcpassword；重启后应能自动登录"
	fi
	record_step autoLogin true false "$reason"
	return 0
}

# ---------- 7. sudo / 重启 ----------
probe_sudo() {
	local sudo_json="false" sudo_reason="sudo -n /usr/bin/true 失败：需要给 handover 用到的命令（含 /usr/bin/true）配 NOPASSWD（见 sudoersSuggested / README）"
	STEP_EXTRA=""
	SUDO_OK=0
	if ! command -v sudo >/dev/null 2>&1; then
		SUDO_REASON="找不到 sudo 命令"
	elif sudo -n /usr/bin/true >/dev/null 2>&1; then
		SUDO_OK=1
		sudo_json="true"
		sudo_reason="sudo -n /usr/bin/true 可用"
	fi
	step_extra "\"available\":$sudo_json"
	record_step sudo "$sudo_json" false "$sudo_reason"
}

run_reboot_step() {
	local confirm_json="false" reboot_reason
	STEP_EXTRA=""
	if [ "$REBOOT_CONFIRM" -eq 1 ]; then
		confirm_json="true"
	fi
	if [ "$MODE" != "apply" ]; then
		printf '[dry-run] 将执行：%s\n' "$REBOOT_COMMAND"
		step_extra '"initiated":false'
		step_extra "\"confirmed\":$confirm_json"
		if [ "$NO_REBOOT" -eq 0 ] && [ "$SUDO_OK" -ne 1 ]; then
			record_step reboot false true "dry-run：sudo 不可用（$SUDO_REASON），--apply 将无法重启；需配 NOPASSWD（见 sudoersSuggested）"
			HARD_FAIL=1
			HARD_REASON="sudo 不可用，无法重启"
			MANUAL_ACTIONS+=("给 handover 配 NOPASSWD sudo（见 sudoersSuggested / README「交付收尾」；含 /usr/bin/true），否则无法自动重启/自动登录")
			return 0
		fi
		record_step reboot true true "dry-run 不重启；--apply 且硬前置通过、sudo 可用并显式设置 RESET_REBOOT_CONFIRM=1 时才会执行 $REBOOT_COMMAND"
		return 0
	fi
	if [ "$NO_REBOOT" -eq 1 ]; then
		step_extra '"initiated":false'
		step_extra "\"confirmed\":$confirm_json"
		record_step reboot true true "--no-reboot：前置检查通过，未发起重启（不需要 RESET_REBOOT_CONFIRM）"
		return 0
	fi
	if [ "$HARD_FAIL" -ne 0 ]; then
		step_extra '"initiated":false'
		step_extra "\"confirmed\":$confirm_json"
		record_step reboot false true "前置检查未通过，不重启：$HARD_REASON"
		return 0
	fi
	if [ "$SUDO_OK" -ne 1 ]; then
		step_extra '"initiated":false'
		step_extra "\"confirmed\":$confirm_json"
		record_step reboot false true "sudo 不可用（$SUDO_REASON），未重启；需给 handover 配 NOPASSWD（见 sudoersSuggested）"
		HARD_FAIL=1
		HARD_REASON="sudo 不可用，无法重启"
		MANUAL_ACTIONS+=("给 handover 配 NOPASSWD sudo（见 sudoersSuggested / README「交付收尾」；含 /usr/bin/true），否则无法自动重启/自动登录")
		return 0
	fi
	if [ "$REBOOT_CONFIRM" -ne 1 ]; then
		step_extra '"initiated":false'
		step_extra '"confirmed":false'
		record_step reboot false true "缺少人工确认：未设置 RESET_REBOOT_CONFIRM=1，拒绝重启（fail closed）"
		HARD_FAIL=1
		HARD_REASON="缺少人工重启确认（RESET_REBOOT_CONFIRM=1）"
		MANUAL_ACTIONS+=("重启人工确认：确认自动登录（已按需配置或明确接受不自动登录）与必要权限（TCC/FileVault）已处理，再在 rent-agent.env 设 RESET_REBOOT_CONFIRM=1 后重跑；缺省一律不重启")
		return 0
	fi
	step_extra '"confirmed":true'
	printf '即将执行：%s（已人工确认 RESET_REBOOT_CONFIRM=1）\n' "$REBOOT_COMMAND"
	if sudo /sbin/shutdown -r +1 >/dev/null 2>&1; then
		step_extra '"initiated":true'
		record_step reboot true false "已人工确认并已发起重启（1 分钟后；JSON 输出后本进程立即退出）"
		printf '收尾：已发起重启（1 分钟后）。\n'
		return 0
	fi
	printf 'shutdown 失败，尝试 sudo /sbin/reboot\n'
	if sudo /sbin/reboot >/dev/null 2>&1; then
		step_extra '"initiated":true'
		record_step reboot true false "已人工确认并已发起重启（reboot）"
		printf '收尾：已发起重启。\n'
		return 0
	fi
	step_extra '"initiated":false'
	record_step reboot false false "重启命令执行失败（shutdown 和 reboot 都失败）"
	HARD_FAIL=1
	HARD_REASON="重启命令执行失败"
	return 0
}

# ---------- 主流程 ----------
usage() {
	sed -n '2,/^set -uo pipefail$/p' "${BASH_SOURCE[0]}" 2>/dev/null | sed 's/^# \{0,1\}//' | sed '$d'
}

main() {
	local arg
	while [ "$#" -gt 0 ]; do
		case "$1" in
			--apply) MODE="apply" ;;
			--dry-run) MODE="dry-run" ;;
			--no-reboot) NO_REBOOT=1 ;;
			--reset-json)
				if [ "$#" -lt 2 ]; then
					emit_fail 2 "参数 --reset-json 缺少文件路径"
				fi
				RESET_JSON_FILE="$2"
				shift
				;;
			--reset-json=*)
				RESET_JSON_FILE="${1#--reset-json=}"
				;;
			-h | --help)
				EMITTED=1
				usage
				exit 0
				;;
			*)
				emit_fail 2 "未知参数：$1（只接受 --dry-run / --apply / --no-reboot / --reset-json FILE）"
				;;
		esac
		shift
	done
	if [ "${HANDOVER_NO_REBOOT:-0}" = "1" ]; then
		NO_REBOOT=1
	fi
	if [ -z "$RESET_JSON_FILE" ] && [ -n "${HANDOVER_RESET_JSON_FILE:-}" ]; then
		RESET_JSON_FILE="$HANDOVER_RESET_JSON_FILE"
	fi

	resolve_home_from_dscl
	validate_base
	resolve_options
	build_sudoers_lines
	build_exclusions
	check_platform_for_apply
	print_banner
	probe_sudo

	run_data_step
	if [ "$HARD_FAIL" -ne 0 ]; then
		record_step appsClosed false true "数据未确认已清，拒绝继续关应用/收尾"
		record_step autostart false true "数据未确认已清，拒绝继续"
		run_permissions_step
		record_step startupSound false true "数据未确认已清，拒绝继续"
		record_step autoLogin false true "数据未确认已清，拒绝继续"
		step_extra '"initiated":false'
		record_step reboot false true "前置检查未通过，不重启"
		finish 1 "$HARD_REASON"
	fi

	run_apps_step
	run_autostart_step
	run_permissions_step

	if [ "$HARD_FAIL" -ne 0 ]; then
		record_step startupSound false true "自启动检查未通过（不会重启），跳过"
		record_step autoLogin false true "自启动检查未通过（不会重启），跳过"
		step_extra '"initiated":false'
		record_step reboot false true "前置检查未通过，不重启"
		finish 1 "$HARD_REASON"
	fi

	run_startup_sound_step
	run_auto_login_step
	run_reboot_step

	if [ "$HARD_FAIL" -ne 0 ]; then
		finish 1 "$HARD_REASON"
	fi
	if [ "$MODE" = "apply" ] && [ "$NO_REBOOT" -eq 0 ]; then
		finish 0 "收尾完成：数据已清、应用已关、自启动有效，已人工确认并已发起重启"
	fi
	finish 0 "收尾检查完成：前置条件通过（未重启）"
}

main "$@"
