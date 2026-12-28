#!/bin/bash
# reset-macos.sh —— 交付前清理上一租客的「用户级」数据（默认 dry-run）
#
# 用途：在一台即将交给新租客的 Mac 上，用租客账户（默认 rent）运行一次，
#   清理该账户下可枚举的用户级残留数据，**降低上一租客的数据残留**。
#
# 这不是、也不应被描述为「保证隔离 / 彻底清除」：
#   · 只清理当前账户可枚举的用户级文件，不清理系统级残留（/Library、
#     /Applications、系统日志、其他账户、系统级偏好等），不做整盘擦除，
#     不碰 recovery 分区、SMC/NVRAM；
#   · 不注销当前会话，不结束正在运行的浏览器/应用，也不重启/关机；
#   · 不删除 Keychains、Cookies、WebKit，因为它们可能保存 UU Remote / RustDesk
#     的登录态；任何路径名与 UU Remote / RustDesk 或其服务相关的数据均保留；
#   · 永久保留 ~/.rent-agent（代理脚本、配置 rent-agent.env、日志）和
#     ~/Library/LaunchAgents/com.cathe.rentagent.plist，以及脚本自身目录；
#   · /Users/Shared 只删除其直接子项（保留目录本身）。其中 macOS 管理的
#     「SC Info」是 App Store 元数据、不属于租客数据，跳过不删；
#   · 默认 dry-run：只打印计划，不删除、不移动任何文件；
#   · 仅支持 macOS；非 Darwin 一律拒绝，--apply 不执行任何删除。
#
# 用法：
#   ./reset-macos.sh            # dry-run：打印计划，退出 0
#   ./reset-macos.sh --apply    # 真正清理；先做安全检查，任一失败即不删除、非零退出
#   ./reset-macos.sh --dry-run  # 同上 dry-run
#   ./reset-macos.sh --apply --wipe-user-data
#                               # 连租客的 文稿/下载/桌面/影片/音乐/图片 一起清。
#                               # 默认**不清**：这台机器可能老板自己在用，误删就是丢真实数据。
#
# 环境变量：
#   RESET_TARGET_USER  期望的租客账户名，默认 rent（仅 --apply 校验）
#   RESET_WIPE_USER_DATA=1  等价于 --wipe-user-data（LaunchAgent 传不了参数时用）
#
# 输出：stdout 最后一行永远是单行 JSON：
#   {"passed":bool,"items":[...],"reason":"..."}
# items 是已清理（--apply）或计划清理（dry-run）的纯文本路径，最多 48 条，
# 超出时追加一条「其余 N 项省略」；不含任何凭据、token 或 rent-agent.env 内容。
# 依赖：只用 macOS 自带的 bash + coreutils，不需要 jq / python / node。
#
# 安全边界：
#   · 只删「校验过的租客主目录内的白名单路径」或「/Users/Shared 的直接子项」；
#   · 永远不删主目录本身、/Users/Shared 本身，不跟随符号链接（删链接本身，
#     绝不删链接指向的目标），rm -rf 不带尾部斜杠；
#   · 每项删除前用 cd -P 校验父目录的真实路径仍在租客主目录（或 /Users/Shared）内；
#   · 不调用 kill / killall / taskkill / sudo / launchctl bootout / shutdown /
#     reboot / logout，不重启、不注销任何东西；
#   · 删完后重新检查所有原本存在的路径，有残留即 passed:false 并非零退出。

set -uo pipefail

TARGET_USER="${RESET_TARGET_USER:-rent}"
EXPECTED_HOME="/Users/${TARGET_USER}"
SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P)" || SCRIPT_DIR=""
HOME_RAW="${HOME:-}"
HOME_NORM=""
HOME_RESOLVED=""
MODE="dry-run"
# 脚本自身版本：写进输出 JSON，方便从后台确认某台机器装的是哪一版
RESET_VERSION="reset-2026-12-24-protect-remote"
EMITTED=0
# 受系统保护（TCC / 属主不符 / 只读卷）未能删除的路径；默认仍判失败，--allow-blocked 才放行
BLOCKED=()
ALLOW_BLOCKED=0
# 是否连租客的文稿/下载/桌面等文件一起清。默认 0：只清登录态与会话，
# 因为这台机器也可能是老板自己在用，误删就是丢真实数据。
WIPE_USER_DATA=0
# /Users/Shared 下不属于当前账户的条目：是 App/系统级共享资源，不是租客数据，跳过但列出来
SHARED_SKIPPED=()
# 删掉后又被系统自动重建的空壳（securityd 重建 login keychain、containermanagerd 重建 Safari 容器）：
# 旧数据已清除，重建的是空的新东西，不算残留。
RECREATED=()
WIPE_CONTAINERS=()
ITEMS=()
CANDIDATES=()
FAIL_REASON=""
HOME_INVALID=""

# ---------- JSON 输出 ----------
# 转义 JSON 字符串里的 \ 和 "（值只含纯文本路径/固定短语）。
# 文件名里如果带换行/回车/制表符，就地换成空格，保证最后一行仍是单行合法 JSON。
json_escape() {
	local s="$1"
	s="${s//\\/\\\\}"
	s="${s//\"/\\\"}"
	s="${s//$'\n'/ }"
	s="${s//$'\r'/ }"
	s="${s//$'\t'/ }"
	printf '%s' "$s"
}

# 把 ITEMS 拼成 JSON 数组：最多 48 条真实条目，超出追加「其余 N 项省略」。
json_items() {
	local out="" item count limit i
	count=${#ITEMS[@]}
	limit=$count
	i=0
	while [ "$i" -lt "$limit" ] && [ "$i" -lt 48 ]; do
		item="${ITEMS[$i]}"
		if [ "${#item}" -gt 160 ]; then
			item="${item:0:157}..."
		fi
		if [ "$i" -gt 0 ]; then
			out="$out,"
		fi
		out="$out\"$(json_escape "$item")\""
		i=$((i + 1))
	done
	if [ "$count" -gt 48 ]; then
		if [ "$i" -gt 0 ]; then
			out="$out,"
		fi
		out="$out\"其余 $((count - 48)) 项省略\""
	fi
	printf '[%s]' "$out"
}

json_blocked() {
	local out item first
	out=""
	first=1
	for item in "${BLOCKED[@]:-}"; do
		[ -n "$item" ] || continue
		if [ "$first" -eq 1 ]; then
			first=0
			out="\"$(json_escape "$item")\""
		else
			out="$out,\"$(json_escape "$item")\""
		fi
	done
	printf '[%s]' "$out"
}

json_recreated() {
	local out item first
	out=""
	first=1
	for item in "${RECREATED[@]:-}"; do
		[ -n "$item" ] || continue
		if [ "$first" -eq 1 ]; then
			first=0
			out="\"$(json_escape "$item")\""
		else
			out="$out,\"$(json_escape "$item")\""
		fi
	done
	printf '[%s]' "$out"
}

# 系统会自动重建的路径：删掉旧数据后立刻可能被重新创建（空的）。
# 只对这两类放宽，其余路径一样按残留算。
is_self_healing_path() {
	local p="$1"
	case "$p" in
		"$HOME_NORM"/Library/Keychains/*) return 0 ;;
		"$HOME_NORM"/Library/Containers/com.apple.Safari) return 0 ;;
	esac
	return 1
}

json_shared_skipped() {
	local out item first
	out=""
	first=1
	for item in "${SHARED_SKIPPED[@]:-}"; do
		[ -n "$item" ] || continue
		if [ "$first" -eq 1 ]; then
			first=0
			out="\"$(json_escape "$item")\""
		else
			out="$out,\"$(json_escape "$item")\""
		fi
	done
	printf '[%s]' "$out"
}

emit_result() {
	local passed="$1" reason="$2"
	EMITTED=1
	printf '{"passed":%s,"items":%s,"blocked":%s,"sharedSkipped":%s,"recreated":%s,"scriptVersion":"%s","reason":"%s"}\n' "$passed" "$(json_items)" "$(json_blocked)" "$(json_shared_skipped)" "$(json_recreated)" "$RESET_VERSION" "$(json_escape "$reason")"
}

# 兜底：任何意外退出都要保证 stdout 最后一行是合法 JSON。
on_exit() {
	if [ "${EMITTED:-0}" -eq 0 ]; then
		EMITTED=1
		printf '{"passed":false,"items":[],"scriptVersion":"%s","reason":"脚本异常终止"}\n' "$RESET_VERSION"
	fi
}
trap on_exit EXIT

emit_fail() {
	local code="$1" reason="$2"
	emit_result false "$reason"
	exit "$code"
}

# ---------- 主目录校验 ----------
# 基础校验：dry-run 也用它，只读，不做删除。
validate_home_basic() {
	HOME_INVALID=""
	if [ -z "$HOME_RAW" ]; then
		HOME_INVALID="主目录无效（HOME 为空）"
		return 1
	fi
	case "$HOME_RAW" in
		/*) ;;
		*)
			HOME_INVALID="主目录无效（HOME 不是绝对路径）"
			return 1
			;;
	esac
	HOME_NORM="$HOME_RAW"
	while [ "${#HOME_NORM}" -gt 1 ] && [ "${HOME_NORM%/}" != "$HOME_NORM" ]; do
		HOME_NORM="${HOME_NORM%/}"
	done
	case "$HOME_NORM" in
		/ | /Users | /Users/Shared)
			HOME_INVALID="主目录无效（拒绝危险路径）"
			return 1
			;;
	esac
	return 0
}

# 物理路径校验（--apply 用）：HOME 不能是解析到别处的符号链接。
validate_home_resolved() {
	HOME_INVALID=""
	if ! HOME_RESOLVED="$(cd -P -- "$HOME_NORM" 2>/dev/null && pwd -P)"; then
		HOME_INVALID="主目录无效（不可解析）"
		return 1
	fi
	# macOS 的 /Users 与 /System/Volumes/Data/Users 是 firmlink，两种写法都接受。
	case "$HOME_RESOLVED" in
		"$HOME_NORM" | "/System/Volumes/Data$HOME_NORM") ;;
		*)
			HOME_INVALID="主目录无效（符号链接指向别处）"
			return 1
			;;
	esac
	return 0
}

# launchd 启动的进程不保证带 HOME：--apply 时若 HOME 为空，就按账户记录取回
# 期望主目录（仍然要求账户记录精确等于 /Users/<TARGET_USER>，不放松安全性）。
resolve_home_for_apply() {
	local desk_home
	if [ -n "$HOME_RAW" ]; then
		return 0
	fi
	if ! command -v dscl >/dev/null 2>&1; then
		FAIL_REASON="租客账户不匹配（无法用 dscl 校验账户）"
		return 1
	fi
	desk_home="$(dscl . -read "/Users/$TARGET_USER" NFSHomeDirectory 2>/dev/null)"
	if [ "$desk_home" != "NFSHomeDirectory: $EXPECTED_HOME" ]; then
		FAIL_REASON="租客账户不匹配（账户主目录记录异常）"
		return 1
	fi
	HOME_RAW="$EXPECTED_HOME"
	return 0
}

# ---------- --apply 安全检查 ----------
check_platform() {
	local os_name
	os_name="$(uname -s 2>/dev/null)"
	if [ "$os_name" != "Darwin" ]; then
		FAIL_REASON="仅支持 macOS（Darwin），本次未清理"
		return 1
	fi
	return 0
}

check_account() {
	local current_user desk_home
	if [ -z "$TARGET_USER" ]; then
		FAIL_REASON="租客账户不匹配（租客账户名为空）"
		return 1
	fi
	case "$TARGET_USER" in
		*[!A-Za-z0-9._-]*)
			FAIL_REASON="租客账户不匹配（账户名含非法字符）"
			return 1
			;;
	esac
	current_user="$(id -un 2>/dev/null)"
	if [ "$current_user" != "$TARGET_USER" ]; then
		FAIL_REASON="租客账户不匹配（当前账户不是预期租客）"
		return 1
	fi
	if ! command -v dscl >/dev/null 2>&1; then
		FAIL_REASON="租客账户不匹配（无法用 dscl 校验账户）"
		return 1
	fi
	desk_home="$(dscl . -read "/Users/$TARGET_USER" NFSHomeDirectory 2>/dev/null)"
	if [ "$desk_home" != "NFSHomeDirectory: $EXPECTED_HOME" ]; then
		FAIL_REASON="租客账户不匹配（账户主目录记录异常）"
		return 1
	fi
	if [ "$HOME_RAW" != "$EXPECTED_HOME" ]; then
		FAIL_REASON="租客账户不匹配（HOME 与账户主目录不一致）"
		return 1
	fi
	return 0
}

# ---------- 计划 / 清理范围 ----------
# 每项只在存在（含悬空符号链接）时加入候选；不存在就静默跳过。
# UU Remote / RustDesk 的数据永不进入候选，也不参与残留判定。
is_remote_preserved_path() {
	local lower
	lower="$(printf '%s' "$1" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
	case "$lower" in
		*rustdesk*|*com.carriez*|*uuremote*|*uu-remote*|*uu_remote*|*uu远程*|*uu\ 远程*|*gameviewer*|*com.netease.uuremote*) return 0 ;;
	esac
	return 1
}

add_candidate() {
	local p="$1"
	if is_remote_preserved_path "$p"; then
		return 0
	fi
	if [ -e "$p" ] || [ -L "$p" ]; then
		CANDIDATES+=("$p")
	fi
}

collect_candidates() {
	local home="$1"
	local base entry containers kc

	# 浏览器 profile / 登录态
	base="$home/Library/Application Support"
	add_candidate "$base/Google"
	add_candidate "$base/Chromium"
	add_candidate "$base/Microsoft Edge"
	add_candidate "$base/Firefox"
	add_candidate "$base/BraveSoftware"
	add_candidate "$base/Arc"
	add_candidate "$base/Opera"
	add_candidate "$base/Vivaldi"

	# Safari；WebKit / Cookies 可能保存 UU Remote / RustDesk 登录态，整目录保留，不加入候选。
	add_candidate "$home/Library/Safari"

	# Safari / Chrome / Edge / Firefox 等容器目录
	containers="$home/Library/Containers"
	for entry in \
		com.apple.Safari \
		com.apple.Safari.SafeBrowsing \
		com.apple.SafariServices \
		com.google.Chrome \
		com.microsoft.edgemac \
		org.mozilla.firefox \
		com.brave.Browser \
		company.thebrowser.Browser \
		com.operasoftware.Opera \
		com.vivaldi.Vivaldi; do
		add_candidate "$containers/$entry"
	done

	# Keychain 条目可能被 UU Remote / RustDesk 用于保存登录态，整目录不清理。

	# 整目录
	add_candidate "$home/.ssh"
	add_candidate "$home/.aws"
	# .config 下可能存有 rustdesk / UURemote 的配置；逐项判断，避免整目录误删远控状态。
	if [ -L "$home/.config" ] || { [ -e "$home/.config" ] && [ ! -d "$home/.config" ]; }; then
		add_candidate "$home/.config"
	elif [ -d "$home/.config" ]; then
		for entry in "$home/.config"/* "$home/.config"/.[!.]* "$home/.config"/..?*; do
			if [ -e "$entry" ] || [ -L "$entry" ]; then
				add_candidate "$entry"
			fi
		done
	fi

	# AI 工具：只清「登录态」和「本地会话」，其余配置/技能/插件一律保留（用户明确要求）。
	# Codex：auth.json 是登录态，sessions 是会话；config.toml、skills、plugins 保留。
	add_candidate "$home/.codex/auth.json"
	add_candidate "$home/.codex/auth.json.lock"
	add_candidate "$home/.codex/sessions"
	add_candidate "$home/.codex/archived_sessions"
	add_candidate "$home/.codex/history.jsonl"
	add_candidate "$home/.codex/session_index.jsonl"
	# Claude Code：.credentials.json 是登录态，projects 是会话；settings.json 保留。
	add_candidate "$home/.claude/.credentials.json"
	add_candidate "$home/.claude/projects"
	add_candidate "$home/.claude/todos"
	add_candidate "$home/.claude/shell-snapshots"
	# DeepSeek Harness：.credentials.yaml 是登录态，sessions 是会话；AGENTS.md / profiles 保留。
	add_candidate "$home/.dsh/.credentials.yaml"
	add_candidate "$home/.dsh/.credentials.yaml.bak"
	add_candidate "$home/.dsh/sessions"

	# shell / 历史 / 令牌缓存类文件
	add_candidate "$home/.zsh_history"
	add_candidate "$home/.zsh_sessions"
	add_candidate "$home/.bash_history"
	add_candidate "$home/.bash_sessions"
	add_candidate "$home/.sh_history"
	add_candidate "$home/.python_history"
	add_candidate "$home/.node_repl_history"
	add_candidate "$home/.lesshst"
	add_candidate "$home/.viminfo"
	add_candidate "$home/.git-credentials"
	add_candidate "$home/.netrc"

	# 租客自己的文件（文稿/下载/桌面/影片/音乐/图片）。
	# 默认**不动**：机器可能是老板自己在用，误删就是丢真实数据。
	# 只有显式加 --wipe-user-data（或 RESET_WIPE_USER_DATA=1）才纳入清理范围，
	# 后台能看到这些路径出现在 items 里，知道这轮确实连文件一起清了。
	if [ "${WIPE_USER_DATA:-0}" = "1" ]; then
		# Contents only: macOS gives standard home folders an ACL
		# "group:everyone deny delete". rm -rf deletes their contents and then
		# fails removing the now-empty directory itself. Treat real folders as
		# containers to empty, NOT candidates to delete; otherwise an already
		# clean home is misreported as TCC-blocked forever. Symlinks/files with
		# these names remain ordinary candidates (delete the link, never follow).
		local wipe_dir entry
		for wipe_dir in "$home/Applications" "$home/Documents" "$home/Downloads" "$home/Desktop" "$home/Movies" "$home/Music" "$home/Pictures"; do
			if [ -L "$wipe_dir" ] || { [ -e "$wipe_dir" ] && [ ! -d "$wipe_dir" ]; }; then
				add_candidate "$wipe_dir"
			elif [ -d "$wipe_dir" ]; then
				WIPE_CONTAINERS+=("$wipe_dir")
				for entry in "$wipe_dir"/* "$wipe_dir"/.[!.]* "$wipe_dir"/..?*; do
					if [ -e "$entry" ] || [ -L "$entry" ]; then
						add_candidate "$entry"
					fi
				done
			fi
		done
	fi

	# /Users/Shared 的直接子项（保留目录本身；「SC Info」是 App Store 元数据，跳过）
	if [ -d "/Users/Shared" ] && [ ! -L "/Users/Shared" ]; then
		for entry in /Users/Shared/* /Users/Shared/.[!.]*; do
			if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then
				continue
			fi
			case "$(basename "$entry")" in
				'SC Info') continue ;;
				# 以点开头的是 macOS 自己写的标记文件（例如 .localized、.betamigrated），
				# 属主是 root、删了也没意义：不是租客数据，租客账户也无权删除。
				.*) continue ;;
			esac
			if is_remote_preserved_path "$entry"; then
				printf '保留 UU Remote / RustDesk 数据：%s\n' "$entry"
				continue
			fi
			# 属主不是当前账户的条目删不掉（/Users/Shared 有 sticky 位），
			# 直接归入「受系统保护」，由 blocked 列出，避免每轮都白撞一次。
			owner="$(stat -f %Su "$entry" 2>/dev/null)"
			if [ "$owner" != "$(id -un)" ]; then
				# 属主不是当前账户的条目，租客账户删不掉（/Users/Shared 有 sticky 位）。
				# 必须按属主身份区分，不能一刀切「跳过」：
				#   · root / admin 组 → 系统或管理员放的共享资源（例如 UU 远程自己的目录），
				#     不是租客数据，跳过并单独上报，不参与「残留」判定；
				#   · 其他普通用户 → 很可能是上一位租客（另一个本地账户）留下的东西，
				#     这是真正的数据残留，必须挡住闸门交人工处理，绝不能悄悄放行。
				if [ "$owner" = "root" ] || id -Gn "$owner" 2>/dev/null | tr ' ' '\n' | grep -qx admin; then
					SHARED_SKIPPED+=("$entry")
					printf '共享目录条目属主为 %s（系统/管理员），跳过：%s\n' "$owner" "$entry"
					continue
				fi
				BLOCKED+=("$entry")
				printf '共享目录条目属主为 %s（非管理员），可能是上一位租客数据，需人工删除：%s\n' "$owner" "$entry"
				continue
			fi
			CANDIDATES+=("$entry")
		done
	fi
}

# 硬性保护：代理脚本/配置/日志、LaunchAgent plist、脚本自身目录。
is_protected_path() {
	local p="$1"
	case "$p" in
		"$HOME_NORM/.rent-agent" | "$HOME_NORM/.rent-agent/"*) return 0 ;;
		"$HOME_NORM/Library/LaunchAgents/com.cathe.rentagent.plist") return 0 ;;
	esac
	if [ -n "$SCRIPT_DIR" ]; then
		case "$p" in
			"$SCRIPT_DIR" | "$SCRIPT_DIR/"*) return 0 ;;
		esac
		# 候选路径是脚本目录的祖先时也保护，避免间接删掉脚本自身所在目录。
		case "$SCRIPT_DIR" in
			"$p"/*) return 0 ;;
		esac
	fi
	return 1
}

# 允许删除的范围：租客主目录内的白名单路径，或 /Users/Shared 的直接子项。
is_allowed_path() {
	local p="$1" parent
	case "$p" in
		"$HOME_NORM"/*) return 0 ;;
	esac
	parent="$(dirname "$p")"
	if [ "$parent" = "/Users/Shared" ]; then
		return 0
	fi
	return 1
}

# 删除单项：先校验父目录物理路径，再删；符号链接只删链接本身。
remove_candidate() {
	local p="$1" parent phys
	parent="$(dirname "$p")"
	if ! phys="$(cd -P -- "$parent" 2>/dev/null && pwd -P)"; then
		return 1
	fi
	case "$phys" in
		"$HOME_RESOLVED" | "$HOME_RESOLVED"/*) ;;
		"$HOME_NORM" | "$HOME_NORM"/*) ;;
		/Users/Shared | /System/Volumes/Data/Users/Shared) ;;
		*) return 1 ;;
	esac
	if is_protected_path "$p"; then
		return 1
	fi
	if is_remote_preserved_path "$p"; then
		return 1
	fi
	if ! is_allowed_path "$p"; then
		return 1
	fi
	local err
	if [ -L "$p" ]; then
		err="$(rm -f -- "$p" 2>&1)" || {
			# 返回 2 表示「受系统保护，当前进程无权删除」（TCC / 只读 / 属主不符），调用方会记录下来而不是当成普通失败
			case "$err" in
				*"Operation not permitted"*|*"Permission denied"*|*"Read-only file system"*) return 2 ;;
				*) return 1 ;;
			esac
		}
	else
		err="$(rm -rf -- "$p" 2>&1)" || {
			case "$err" in
				*"Operation not permitted"*|*"Permission denied"*|*"Read-only file system"*) return 2 ;;
				*) return 1 ;;
			esac
		}
	fi
	return 0
}

# ---------- 人类可读输出 ----------
print_banner() {
	local mode_label="$1"
	printf '%s\n' '客户隔离重置（macOS 租客账户用户级数据）'
	printf '%s\n' '说明：只降低上一租客的数据残留，不代表彻底清除或保证隔离。'
	printf '%s\n' '      系统级残留、recovery 分区、整盘擦除、注销会话、结束运行中的程序、'
	printf '%s\n' '      账户登录态/keychain 的完全清除都不在能力范围内。'
	printf '%s\n' "模式：$mode_label"
	printf '%s\n' "租客账户（期望）：$TARGET_USER"
	if [ -n "$HOME_RESOLVED" ] && [ "$HOME_RESOLVED" != "$HOME_NORM" ]; then
		printf '%s\n' "主目录：${HOME_NORM}（解析为 ${HOME_RESOLVED}）"
	else
		printf '%s\n' "主目录：$HOME_NORM"
	fi
	printf '\n'
}

print_protected() {
	printf '\n受保护、不会删除：\n'
	printf '  %s\n' "$HOME_NORM/.rent-agent"
	printf '  %s\n' "$HOME_NORM/Library/LaunchAgents/com.cathe.rentagent.plist"
	if [ -n "$SCRIPT_DIR" ]; then
		printf '  %s\n' "$SCRIPT_DIR"
	fi
	printf '%s\n' '  UU Remote / RustDesk 的配置、凭据、登录态、共享数据（含 Keychains / Cookies / WebKit）'
}

# ---------- 主流程 ----------
run_dry_run() {
	validate_home_basic || emit_fail 5 "$HOME_INVALID"

	# dry-run 也把物理路径解析出来用于提示，但不因解析差异拒绝（只读，不会删除）。
	if ! HOME_RESOLVED="$(cd -P -- "$HOME_NORM" 2>/dev/null && pwd -P)"; then
		HOME_RESOLVED=""
	fi

	print_banner "dry-run（只打印计划，不删除、不移动任何文件）"
	printf '%s\n' 'dry-run 不校验租客账户；--apply 会校验平台、账户、账户主目录记录和 HOME。'
	printf '\n'

	collect_candidates "$HOME_NORM"
	ITEMS=()
	if [ "${#CANDIDATES[@]}" -gt 0 ]; then
		ITEMS=("${CANDIDATES[@]}")
	fi

	if [ "${#CANDIDATES[@]}" -eq 0 ]; then
		printf '%s\n' '没有发现需要清理的路径。'
	else
		printf '将会清理以下 %d 项：\n' "${#CANDIDATES[@]}"
		local p
		for p in "${CANDIDATES[@]}"; do
			printf '  %s\n' "$p"
		done
	fi

	print_protected
	printf '\n备注：不会清理系统级路径、其他账户、recovery 分区；不整盘擦除；\n'
	printf '%s\n' '      不注销会话、不结束运行中的浏览器/应用；Keychains、Cookies、WebKit 因可能含远控登录态而保留。'
	printf '%s\n' '      本模式未删除任何文件。'
	emit_result false "dry-run（未执行）"
	exit 0
}

# 只读检查：列出这几家 AI 工具与 UU 的真实目录结构，用来在删之前确认路径。
# 不删除、不移动、不读取文件内容，只输出条目名。
run_inspect() {
	validate_home_basic || emit_fail 5 "$HOME_INVALID"
	local d entry count
	for d in "$HOME_NORM/.codex" "$HOME_NORM/.claude" "$HOME_NORM/.dsh" "$HOME_NORM/Library/Application Support/Claude" "$HOME_NORM/Library/Application Support/UURemote"; do
		if [ -d "$d" ] && [ ! -L "$d" ]; then
			printf '目录：%s\n' "$d"
			count=0
			for entry in "$d"/* "$d"/.[!.]*; do
				[ -e "$entry" ] || [ -L "$entry" ] || continue
				[ "$count" -ge 40 ] && { printf '  …（条目过多，已省略）\n'; break; }
				printf '  %s\n' "$(basename "$entry")"
				count=$((count + 1))
			done
		else
			printf '目录不存在：%s\n' "$d"
		fi
	done
	printf '\n注意：本次为只读检查，未删除任何文件。\n'
	emit_result false "inspect（只读，未删除）"
	exit 0
}

run_apply() {
	check_platform || emit_fail 3 "$FAIL_REASON"
	resolve_home_for_apply || emit_fail 4 "$FAIL_REASON"
	validate_home_basic || emit_fail 5 "$HOME_INVALID"
	check_account || emit_fail 4 "$FAIL_REASON"
	validate_home_resolved || emit_fail 5 "$HOME_INVALID"

	print_banner "apply（会真正删除）"
	printf '%s\n' '安全检查通过：macOS 平台、租客账户、账户主目录记录、HOME、主目录解析。'
	printf '\n'

	collect_candidates "$HOME_NORM"
	print_protected

	if [ "${#CANDIDATES[@]}" -eq 0 ]; then
		printf '\n没有发现需要清理的路径。\n'
		emit_result true "清理完成（无待清理项）"
		exit 0
	fi

	# 先记下必须保留的东西，删除后回查。
	local env_file="$HOME_NORM/.rent-agent/rent-agent.env"
	local agent_dir="$HOME_NORM/.rent-agent"
	local plist_file="$HOME_NORM/Library/LaunchAgents/com.cathe.rentagent.plist"
	local env_existed=0 agent_dir_existed=0 plist_existed=0 shared_existed=0
	[ -e "$env_file" ] && env_existed=1
	[ -e "$agent_dir" ] && agent_dir_existed=1
	[ -e "$plist_file" ] && plist_existed=1
	[ -d "/Users/Shared" ] && shared_existed=1

	printf '\n开始清理（共 %d 项）：\n' "${#CANDIDATES[@]}"
	local p removed failed rc
	local del_ok
	removed=0
	failed=0
	del_ok=()
	for p in "${CANDIDATES[@]}"; do
		rc=0
		remove_candidate "$p" || rc=$?
		if [ "$rc" -eq 0 ]; then
			ITEMS+=("$p")
			del_ok+=("$p")
			removed=$((removed + 1))
			printf '已清理：%s\n' "$p"
		elif [ "$rc" -eq 2 ]; then
			# 受系统保护（TCC / 属主不符 / 只读卷）：记录下来，由调用方决定是否放行
			BLOCKED+=("$p")
			printf '受系统保护，未能清理：%s\n' "$p"
		else
			failed=$((failed + 1))
			printf '清理失败：%s\n' "$p"
		fi
	done
	printf '删除完成：成功 %d 项，受保护 %d 项，失败 %d 项。\n' "$removed" "${#BLOCKED[@]}" "$failed"

	# 残留校验：原本存在（或本次应删）的路径必须已经不存在。
	local residual
	residual=0
	for p in "${CANDIDATES[@]}"; do
		if [ -e "$p" ] || [ -L "$p" ]; then
			# 本次确实删掉了、随后又被系统重建的（空壳）：旧数据已清除，不算残留。
			if is_self_healing_path "$p" && [ "${#del_ok[@]}" -gt 0 ]; then
				local was_deleted=0 d
				for d in "${del_ok[@]}"; do
					[ "$d" = "$p" ] && was_deleted=1 && break
				done
				if [ "$was_deleted" -eq 1 ]; then
					RECREATED+=("$p")
					printf '已删除后被系统重建（空壳，不计残留）：%s\n' "$p"
					continue
				fi
			fi
			residual=$((residual + 1))
			printf '仍有残留：%s\n' "$p"
		fi
	done
	if [ "$env_existed" -eq 1 ] && { [ ! -e "$env_file" ] || [ -L "$env_file" ]; }; then
		residual=$((residual + 1))
		printf '受保护文件异常丢失：%s\n' "$env_file"
	fi
	if [ "$agent_dir_existed" -eq 1 ] && [ ! -d "$agent_dir" ]; then
		residual=$((residual + 1))
		printf '受保护目录异常丢失：%s\n' "$agent_dir"
	fi
	if [ "$plist_existed" -eq 1 ] && { [ ! -e "$plist_file" ] || [ -L "$plist_file" ]; }; then
		residual=$((residual + 1))
		printf '受保护文件异常丢失：%s\n' "$plist_file"
	fi
	if [ "$shared_existed" -eq 1 ] && [ ! -d "/Users/Shared" ]; then
		residual=$((residual + 1))
		printf '共享目录异常丢失：/Users/Shared\n'
	fi
	# Standard home folders are intentionally kept (ACL deny-delete). Verify
	# every one that existed before is still a real directory and is empty.
	local wipe_dir remaining remaining_all entry
	for wipe_dir in "${WIPE_CONTAINERS[@]:-}"; do
		[ -n "$wipe_dir" ] || continue
		if [ ! -d "$wipe_dir" ] || [ -L "$wipe_dir" ]; then
			residual=$((residual + 1))
			printf '受保护标准目录异常丢失或变为符号链接：%s\n' "$wipe_dir"
			continue
		fi
		if ! remaining_all="$(find "$wipe_dir" -mindepth 1 -maxdepth 1 -print 2>/dev/null)"; then
			residual=$((residual + 1))
			printf '标准目录无法检查残留：%s\n' "$wipe_dir"
		else
			remaining=""
			while IFS= read -r entry; do
				[ -n "$entry" ] || continue
				is_remote_preserved_path "$entry" && continue
				remaining="$entry"
				break
			done <<< "$remaining_all"
			if [ -n "$remaining" ]; then
				residual=$((residual + 1))
				printf '标准目录仍有残留：%s\n' "$wipe_dir"
			fi
		fi
	done

	if [ "$failed" -gt 0 ]; then
		printf '残留校验失败：失败 %d 项，残留 %d 项。\n' "$failed" "$residual"
		emit_result false "清理失败 $failed 项"
		exit 1
	fi
	# 只剩「受系统保护」的项：默认仍然判失败（那确实可能是上一位租客的数据），
	# 除非运维显式设置 RESET_ALLOW_BLOCKED=1 或在参数里加 --allow-blocked——
	# 这样放行是可见的、写在 JSON 的 blocked 里，不会悄悄当成干净。
	if [ "$residual" -gt 0 ]; then
		if [ "$ALLOW_BLOCKED" -eq 1 ] && [ "${#BLOCKED[@]}" -gt 0 ]; then
			printf '残留 %d 项全部为受系统保护项，按 --allow-blocked 放行。\n' "$residual"
			emit_result true "已清理可控项；$residual 项受系统保护未能删除（见 blocked）"
			exit 0
		fi
		printf '残留校验失败：失败 %d 项，残留 %d 项（其中 %d 项受系统保护）。\n' "$failed" "$residual" "${#BLOCKED[@]}"
		emit_result false "残留校验失败：$residual 项未清除（受系统保护 ${#BLOCKED[@]} 项）"
		exit 1
	fi

	# 收集阶段就被 blocked 的条目（例如 /Users/Shared 下属于其他普通用户、租客账户删不掉的
	# 上一位租客数据）不在 CANDIDATES 里，residual 会是 0——不能因此当成清理干净放行。
	if [ "${#BLOCKED[@]}" -gt 0 ]; then
		if [ "$ALLOW_BLOCKED" -eq 1 ]; then
			printf '%d 项被跳过/受保护（见 blocked），按 --allow-blocked 放行。\n' "${#BLOCKED[@]}"
			emit_result true "已清理可控项；${#BLOCKED[@]} 项被 blocked（受保护或共享目录属主不可删），已按 --allow-blocked 放行"
			exit 0
		fi
		printf '残留校验失败：%d 项被 blocked（受保护或共享目录属主不可删，见 blocked）。\n' "${#BLOCKED[@]}"
		emit_result false "残留校验失败：${#BLOCKED[@]} 项被 blocked（没有清理干净，需人工处理或显式 --allow-blocked）"
		exit 1
	fi

	printf '残留校验通过：所有计划删除的路径均已清除。\n'
	emit_result true "清理完成"
	exit 0
}

main() {
	local arg
	for arg in "$@"; do
		case "$arg" in
			"" | --dry-run) MODE="dry-run" ;;
			--apply) MODE="apply" ;;
			--allow-blocked) ALLOW_BLOCKED=1 ;;
			--wipe-user-data) WIPE_USER_DATA=1 ;;
			--inspect) MODE="inspect" ;;
			*)
				printf '未知参数：%s（只接受 --dry-run / --apply / --allow-blocked / --wipe-user-data）\n' "$arg" >&2
				emit_fail 2 "未知参数"
				;;
		esac
	done
	# 环境变量兜底：LaunchAgent 里没法传参数时用
	if [ "${RESET_ALLOW_BLOCKED:-0}" = "1" ]; then ALLOW_BLOCKED=1; fi
	if [ "${RESET_WIPE_USER_DATA:-0}" = "1" ]; then WIPE_USER_DATA=1; fi

	if [ "$MODE" = "apply" ]; then
		run_apply
	elif [ "$MODE" = "inspect" ]; then
		run_inspect
	else
		run_dry_run
	fi
}

main "$@"
