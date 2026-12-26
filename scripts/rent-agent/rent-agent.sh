#!/bin/bash
# rent-agent.sh —— Mac mini 端上报脚本
#
# 每 5 分钟做这些事：
#   1. 上报运行指标（CPU/内存/磁盘/流量/连接数/进程名），服务器判断有没有异常使用；
#   2. 心跳响应里带交付待办（delivery）时，先做客户隔离重置并上报结果，
#      通过后才刷新一次 UU 远程验证码并回传给服务器，由服务器落订单后发给客户；
#   3. 心跳响应里带换新凭据待办（rotate）时（到期 / 退租 / 退款后），调用
#      `uuyc-cli assist reset-code` 换掉旧验证码并回传结果：旧凭据随即失效、换一个新凭据。
#      没有待办时只做第 1 件事，行为和以前完全一致。
#
# 用法：
#   ./rent-agent.sh            # 跑一次
#   ./rent-agent.sh --dry-run  # 只打印指标 payload，不发请求、不跑重置、不碰 UU 凭据
#   ./rent-agent.sh --uu-check # 只读检查 UU 是否已登录（会跑一次 assist id，不上报、不重置）
#
# 环境变量（写在 rent-agent.env 里，权限 600）：
#   RENT_DEVICE_ID    设备编号，例如 mini-01（必须和服务端设备台账一致）
#   RENT_DEVICE_TOKEN 设备 token（后台「下发 token」时给的 64 位串）
#   RENT_API_BASE     默认 https://mycathe.cn
#   UUYC_CLI          可选，uuyc-cli 路径，默认 /usr/local/bin/uuyc-cli
#                     （只给非标准安装路径和隔离测试用，正常部署不需要设）
#   RESET_SCRIPT      可选，客户隔离重置脚本路径，默认与本脚本同目录的
#                     reset-macos.sh（只给隔离测试/特殊部署用）
#   RESET_WIPE_USER_DATA  默认 1：交付前连租客的 文稿/下载/桌面/影片/音乐/图片 一起清
#                     设 0 可以关掉（只清登录态/会话/凭据/历史）
#   RESET_HANDOVER    交付收尾（重启）开关，默认 0 关闭：
#                       0        不改行为（只做重置+交付）
#                       1        交付成功后调用同目录 handover-macos.sh --apply
#                       dry-run  只跑 handover 的 dry-run（不停机，用来先在真机看计划）
#                     本期服务端接口不变，这个开关就是「服务端允许收尾」的本地占位；
#                     以后服务端在交付响应里返回 handover:true 时，把它换成读响应字段即可。
#   RESET_HANDOVER_NO_REBOOT=1  收尾时传 --no-reboot（只关应用/写设置，不重启，分步验证用）
#   HANDOVER_SCRIPT   可选，收尾脚本路径，默认与本脚本同目录的 handover-macos.sh
#   RESET_TARGET_PASSWORD  可选，自动登录密码；只给 handover-macos.sh 用（它自己也会读
#                     ~/.rent-agent/rent-agent.env），不会出现在代理日志/请求里
#
# 依赖：curl、jq（brew install jq）；交付和换新凭据时都需要 uuyc-cli（UU 远程自带）；
#       交付前需要同目录的 reset-macos.sh（bash 3.2 兼容，无需 jq/python）；
#       交付收尾需要同目录的 handover-macos.sh（可选，见 RESET_HANDOVER）
#
# 安全边界（改脚本前先读 README）：
#   · 协助 ID 和验证码只在本次进程内存和请求体里出现，绝不写日志、stderr、文件；
#   · 设备 token 不放进 curl 命令行参数：只写进 mktemp 创建的 0600 curl 配置文件，
#     由 curl -K 读取；脚本退出/失败/收到信号时由 trap 清理临时目录；
#     协助 ID/验证码与重置/交付/换码请求体只经 stdin 交给 curl，不进参数；
#   · 心跳响应、重置结果上报/交付响应体一律不写日志，日志里只有固定事件名；
#   · dry-run 在发心跳、跑重置、读任何 UU 凭据之前就退出；
#   · 重置未通过/上报失败、找不到 uuyc-cli、CLI 失败、凭据无效都只记固定事件，
#     只放弃本次交付，不影响指标上报的退出码；
#   · 换新凭据时只验证 `assist reset-code` 返回的号有效、不打印它；新码只留在 UU 端，
#     日志里只有「已换新码」这类固定事件，失败也绝不阻塞后续心跳。

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${SCRIPT_DIR}/rent-agent.env"
DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1

# ---------- 加载配置 ----------
if [[ -f "$ENV_FILE" ]]; then
	# shellcheck disable=SC1090
	source "$ENV_FILE"
fi
RENT_API_BASE="${RENT_API_BASE:-https://mycathe.cn}"
UUYC_CLI="${UUYC_CLI:-/usr/local/bin/uuyc-cli}"
RUSTDESK_BIN="${RUSTDESK_BIN:-/Applications/RustDesk.app/Contents/MacOS/rustdesk}"
OPENSSL_BIN="${OPENSSL_BIN:-/usr/bin/openssl}"
# 可选：由管理员安装的 root helper，从 stdin 读取新验证码并调用 RustDesk --password。
RUSTDESK_ADMIN_HELPER="${RUSTDESK_ADMIN_HELPER:-}"
# 可选：固定 RustDesk 永久密码（8–64 位字母数字，保存在 0600 env）。设置后交付只回传该值，
# 到期/退租/退款只确认轮换待办而不改写本机密码，管理员恢复下发也不覆盖。留空时维持原来的
# 随机生成 + 真实轮换行为。密码本身不进日志、请求之外的 argv。
RUSTDESK_STATIC_PASSWORD="${RUSTDESK_STATIC_PASSWORD:-}"
# 默认使用自有 RustDesk；仅在迁移/回退时显式设 REMOTE_PROVIDER=uu。
REMOTE_PROVIDER="${REMOTE_PROVIDER:-rustdesk}"
RESET_SCRIPT="${RESET_SCRIPT:-${SCRIPT_DIR}/reset-macos.sh}"
# 默认连租客文件一起清（用户明确要求）；设 RESET_WIPE_USER_DATA=0 退回「只清登录态/会话」
RESET_WIPE_USER_DATA="${RESET_WIPE_USER_DATA:-1}"
# 交付收尾（关应用/写自启动与自动登录/重启）。默认关闭，行为与旧版完全一致。
HANDOVER_SCRIPT="${HANDOVER_SCRIPT:-${SCRIPT_DIR}/handover-macos.sh}"
RESET_HANDOVER="${RESET_HANDOVER:-0}"
RESET_HANDOVER_NO_REBOOT="${RESET_HANDOVER_NO_REBOOT:-0}"
# 代理版本：5.0 = 交付前客户隔离重置 + 到期/退租/退款后换新 UU 验证码；
#           以后按 5.1、5.2 小版本递增，不再跳到 6、7；4 = 只有交付前隔离重置；3 = 更早
#           5.2 = 设备 token 不进 curl argv（0600 -K 配置），心跳响应不再写日志
#           5.5 = 管理员远程恢复：心跳响应带临时 RustDesk 密码时经 root 助手写入本机
#           5.6 = 把恢复执行结果放进下一次心跳（recoverReport）便于排查
#           5.6.2 = 可选 RUSTDESK_STATIC_PASSWORD：固定 RustDesk 永久密码，不再随机覆盖
AGENT_VERSION="5.6.2"
# 仅当 reset-macos.sh 没输出 scriptVersion 时兜底；必须与 reset-macos.sh 的 RESET_VERSION 一致。
RESET_SCRIPT_VERSION="reset-2026-12-24-preserveremote"
# 自动更新：每次真实心跳前拉取同目录的两个脚本；只接受版本号更高且 bash -n 通过的脚本。
RENT_AGENT_AUTO_UPDATE="${RENT_AGENT_AUTO_UPDATE:-1}"
RENT_AGENT_UPDATE_BASE="${RENT_AGENT_UPDATE_BASE:-https://mycathe.cn/rent/agent}"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }
die() { log "错误：$*"; exit 1; }

[[ -n "${RENT_DEVICE_ID:-}" ]] || die "缺少 RENT_DEVICE_ID"
[[ -n "${RENT_DEVICE_TOKEN:-}" ]] || die "缺少 RENT_DEVICE_TOKEN"
command -v jq >/dev/null || die "缺少 jq，请先 brew install jq"
# 若 token 是被父进程导出的环境变量，别让它再传给 curl/jq 等子进程；正常安装不会导出。
export -n RENT_DEVICE_TOKEN 2>/dev/null || true

# ---------- 认证临时文件清理 ----------
AUTH_TMP_DIR=""
AUTH_CONFIG=""
cleanup_auth_tmp() {
	if [[ -n "${AUTH_TMP_DIR:-}" ]]; then
		rm -rf -- "$AUTH_TMP_DIR" 2>/dev/null || true
		AUTH_TMP_DIR=""
		AUTH_CONFIG=""
	fi
}
trap cleanup_auth_tmp EXIT
trap 'cleanup_auth_tmp; exit 130' INT
trap 'cleanup_auth_tmp; exit 143' TERM
trap 'cleanup_auth_tmp; exit 129' HUP

# ---------- 自动更新 ----------
# 仅比较脚本内版本标记，下载到临时目录并通过 bash -n + 必要标记校验后才原子替换。
# 自更新发生在执行原脚本的进程里：当前一轮继续用旧代码，下次心跳自然运行新版本。
version_gt() {
	local IFS=. a b i n x y
	local -a av bv
	av=($1); bv=($2); n=${#av[@]}; [[ ${#bv[@]} -gt $n ]] && n=${#bv[@]}
	for ((i=0;i<n;i++)); do
		x="${av[i]:-0}"; y="${bv[i]:-0}"
		[[ "$x" =~ ^[0-9]+$ && "$y" =~ ^[0-9]+$ ]] || return 1
		((x > y)) && return 0
		((x < y)) && return 1
	done
	return 1
}

auto_update_scripts() {
	[[ "$RENT_AGENT_AUTO_UPDATE" == "1" && "$DRY_RUN" -ne 1 ]] || return 0
	local tmp remote name local_ver remote_ver before after marker
	tmp="$(mktemp -d "${TMPDIR:-/tmp}/rent-agent-update.XXXXXX" 2>/dev/null)" || { log "自动更新：无法创建临时目录，跳过"; return 0; }
	for name in rent-agent.sh reset-macos.sh; do
		remote="$tmp/$name"
		if ! curl -fsSL --max-time 30 "$RENT_AGENT_UPDATE_BASE/$name" -o "$remote" 2>/dev/null; then
			log "自动更新：下载 $name 失败，继续使用本地版本"
			continue
		fi
		if ! /bin/bash -n "$remote" 2>/dev/null; then
			log "自动更新：$name 语法检查失败，保留本地版本"
			continue
		fi
		if [[ "$name" == "rent-agent.sh" ]]; then
			marker='^AGENT_VERSION="[0-9][0-9.]*"$'
			remote_ver="$(sed -n 's/^AGENT_VERSION="\([0-9][0-9.]*\)"$/\1/p' "$remote" | head -n 1)"
			local_ver="$AGENT_VERSION"
		else
			marker='^RESET_VERSION="reset-[0-9][0-9-]*-[A-Za-z0-9-]*"$'
			remote_ver="$(sed -n 's/^RESET_VERSION="\([^"]*\)"$/\1/p' "$remote" | head -n 1)"
			local_ver="$(sed -n 's/^RESET_VERSION="\([^"]*\)"$/\1/p' "$SCRIPT_DIR/reset-macos.sh" 2>/dev/null | head -n 1)"
			[[ -n "$local_ver" ]] || local_ver="$RESET_SCRIPT_VERSION"
		fi
		if [[ -z "$remote_ver" ]] || ! grep -Eq "$marker" "$remote"; then
			log "自动更新：$name 缺少版本标记，保留本地版本"
			continue
		fi
		if [[ "$name" == "rent-agent.sh" ]]; then
			if ! version_gt "$remote_ver" "$local_ver"; then
				continue
			fi
		else
			# reset 版本是固定格式日期+后缀，同长度字典序就是发布时间顺序。
			if [[ "$remote_ver" < "$local_ver" || "$remote_ver" == "$local_ver" ]]; then
				continue
			fi
		fi
		before="$(shasum -a 256 "$SCRIPT_DIR/$name" 2>/dev/null | awk '{print $1}')"
		if cp "$remote" "$SCRIPT_DIR/.$name.update.$$" 2>/dev/null && chmod 755 "$SCRIPT_DIR/.$name.update.$$" 2>/dev/null && mv -f "$SCRIPT_DIR/.$name.update.$$" "$SCRIPT_DIR/$name" 2>/dev/null; then
			after="$(shasum -a 256 "$SCRIPT_DIR/$name" 2>/dev/null | awk '{print $1}')"
			if [[ -n "$before" && "$before" == "$after" ]]; then
				log "自动更新：$name 版本标记较高但内容未变化"
			else
				log "自动更新：$name 已更新到 $remote_ver"
			fi
			if [[ "$name" == "reset-macos.sh" ]]; then RESET_SCRIPT_VERSION="$remote_ver"; fi
		else
			rm -f -- "$SCRIPT_DIR/.$name.update.$$" 2>/dev/null || true
			log "自动更新：$name 替换失败，保留本地版本"
		fi
	done
	rm -rf -- "$tmp" 2>/dev/null || true
	return 0
}

auto_update_scripts

# ---------- 采集运行指标 ----------
collect_metrics() {
	# CPU：取 1 秒采样后的 user+sys
	local cpu
	cpu="$(top -l 2 -n 0 -s 1 2>/dev/null | awk '/CPU usage/ {u=$3; s=$5; gsub("%","",u); gsub("%","",s); v=u+s} END {printf "%.0f", v}')"
	[[ -z "$cpu" ]] && cpu=0

	# 内存使用率
	local mem
	mem="$(memory_pressure 2>/dev/null | awk -F': ' '/System-wide memory free percentage/ {print 100-$2}' | tr -d '%')"
	[[ -z "$mem" ]] && mem=0

	# 磁盘
	local disk_used disk_total
	disk_total="$(df -k / | awk 'NR==2 {print $2}')"
	disk_used="$(df -k / | awk 'NR==2 {print $3}')"
	[[ -z "$disk_total" ]] && disk_total=0
	[[ -z "$disk_used" ]] && disk_used=0

	# 网络累计收发字节（服务端自己算差值）
	local net_rx net_tx
	net_rx="$(netstat -ib 2>/dev/null | awk '$1 !~ /^lo/ && $7 ~ /^[0-9]+$/ && $10 ~ /^[0-9]+$/ {rx+=$7; tx+=$10} END {printf "%.0f", rx}')"
	net_tx="$(netstat -ib 2>/dev/null | awk '$1 !~ /^lo/ && $7 ~ /^[0-9]+$/ && $10 ~ /^[0-9]+$/ {rx+=$7; tx+=$10} END {printf "%.0f", tx}')"
	[[ -z "$net_rx" ]] && net_rx=0
	[[ -z "$net_tx" ]] && net_tx=0

	# 对外连接数
	local conn_out
	conn_out="$(lsof -i -n -P 2>/dev/null | grep -c ESTABLISHED)"
	[[ -z "$conn_out" ]] && conn_out=0

	# 邮件端口出站
	local mail_ports
	mail_ports="$(lsof -i -n -P 2>/dev/null | grep ESTABLISHED | grep -Ec ':(25|465|587)\b')"
	[[ -z "$mail_ports" ]] && mail_ports=0

	# 进程名（只要名字，不要参数 —— 参数里可能有密钥）
	local procs
	# 字母序截断会把 NetEase(UU 远程)、ToDesk 这类排在后面的进程挤出去，
	# 于是"远程控制软件在不在跑"从心跳里根本看不出来。这里先取前 150 条，
	# 再把远程控制/监控类进程强制并进来（去重，总数仍设上限）。
	local all_procs watch_procs merged
	all_procs="$(ps -A -o comm 2>/dev/null | awk -F/ '{print $NF}' | sort -u)"
	watch_procs="$(printf '%s\n' "$all_procs" | grep -Ei 'uu|netease|gameviewer|todesk|anydesk|teamviewer|sunlogin|rustdesk|parsec|vnc' || true)"
	merged="$( { printf '%s\n' "$all_procs" | head -150; printf '%s\n' "$watch_procs"; } | awk 'NF && !seen[$0]++' | head -200 )"
	procs="$(printf '%s\n' "$merged" | jq -R . | jq -s .)"

	jq -n \
		--argjson cpu "$cpu" \
		--argjson mem "$mem" \
		--argjson diskUsed "$disk_used" \
		--argjson diskTotal "$disk_total" \
		--argjson netRx "$net_rx" \
		--argjson netTx "$net_tx" \
		--argjson connOut "$conn_out" \
		--argjson mailPorts "$mail_ports" \
		--argjson procs "$procs" \
		'{cpu:$cpu, mem:$mem, diskUsed:$diskUsed, diskTotal:$diskTotal, netRx:$netRx, netTx:$netTx, connOut:$connOut, mailPorts:$mailPorts, procs:$procs}'
}

# ---------- 小工具 ----------
# 从 JSON 里取一个字段；取不到（含输入不是 JSON）时输出空串。path 由脚本内部固定传入。
json_field() {
	local json="$1" path="$2"
	printf '%s' "$json" | jq -r "$path // empty" 2>/dev/null
}

# 把一段文本编码成 JSON 字符串字面量（带引号）。内容只经 stdin 交给 jq，
# 不经过命令行参数，避免协助 ID / 验证码出现在 ps 里。
json_string() {
	jq -R -s '.'
}

# 服务端生成的交付编号 / 订单号都是 16 位小写十六进制。
is_hex16() {
	case "$1" in
		*[!0-9a-f]*) return 1 ;;
	esac
	[[ ${#1} -eq 16 ]]
}

# ---------- curl 认证配置（不经 argv） ----------
# 设备 token 只写入 mktemp 私有目录里的 0600 curl 配置文件，curl 用 -K 读取；
# 参数里只有临时文件路径（随机名，不含 token）。退出/失败/信号由 trap 清理。
# 返回非零时不打印 token，由调用方只记固定事件。
setup_auth_config() {
	local token old_umask
	token="${RENT_DEVICE_TOKEN:-}"
	# 实际设备 token 是 64 位 hex；这里允许常见 token 字符，拒绝引号/反斜杠/换行/空白等
	# 可能破坏 curl 配置或请求头的字符。
	case "$token" in
		""|*[!A-Za-z0-9._+/=-]*) return 1 ;;
	esac
	old_umask="$(umask)" || old_umask=""
	umask 077
	AUTH_TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rent-agent-auth.XXXXXX" 2>/dev/null)" || AUTH_TMP_DIR=""
	if [[ -n "$old_umask" ]]; then umask "$old_umask"; fi
	[[ -n "$AUTH_TMP_DIR" ]] || return 1
	if ! chmod 700 "$AUTH_TMP_DIR" 2>/dev/null; then
		cleanup_auth_tmp
		return 1
	fi
	AUTH_CONFIG="${AUTH_TMP_DIR}/curl-auth.conf"
	if ! ( umask 077; printf 'header = "Authorization: Bearer %s"\n' "$token" > "$AUTH_CONFIG" ) 2>/dev/null; then
		cleanup_auth_tmp
		return 1
	fi
	if ! chmod 600 "$AUTH_CONFIG" 2>/dev/null; then
		cleanup_auth_tmp
		return 1
	fi
	return 0
}

# ---------- UU 登录自检（只读） ----------
# 心跳里的进程名只能说明「UU 在跑」，说明不了「UU 已登录」。
# 这个模式用和交付完全相同的那条命令（assist id）判断登录态：
# 拿到协助 ID = 已登录且能出码；失败 = 没登录 / 没授权 / CLI 不在。
# 只读：不重置、不上报、不刷新验证码，也不打印完整协助 ID。
run_uu_check() {
	if [[ ! -x "$UUYC_CLI" ]]; then
		echo "找不到可执行的 uuyc-cli：$UUYC_CLI（可用 UUYC_CLI=/实际/路径 指定）"
		return 2
	fi
	local out rc assist
	out="$("$UUYC_CLI" assist id --json 2>/dev/null)"
	rc=$?
	if [[ $rc -ne 0 ]]; then
		echo "UU 未登录或 CLI 调用失败（exit $rc）：请在 Mac 上打开 UU 远程并登录"
		return 1
	fi
	assist="$(json_field "$out" '.data.assistId')"
	if [[ -z "$assist" ]]; then
		echo "UU 有响应但拿不到协助 ID：可能没登录或未授权"
		return 1
	fi
	printf 'OK：UU 已登录，协助 ID %s***（长度 %d）\n' "${assist:0:4}" "${#assist}"
	return 0
}

if [[ "${1:-}" == "--uu-check" ]]; then
	run_uu_check
	exit $?
fi


# ---------- 交付收尾（可选，RESET_HANDOVER） ----------
# 只在「整条交付链都成功」（重置通过 → 重置结果上报成功 → 凭据回传成功）之后才调用：
#   · 收尾会重启机器，若在凭据回传前重启，本轮的协助 ID/验证码就丢了；
#   · 更要命的是「凭据一直失败 → 每次心跳都重启一次」的死循环，所以宁可晚一步。
# 服务端接口本期不改：RESET_HANDOVER=1 就是「服务端允许收尾」的本地占位，
# 以后服务端在交付响应里返回 handover:true 时，把下面的开关判断换成读那个字段即可。
#
# RESET_HANDOVER=1        → handover-macos.sh --apply [--no-reboot]
# RESET_HANDOVER=dry-run  → handover-macos.sh（只打印计划，不重启）
maybe_run_handover() {
	local reset_json="$1" handover_mode args tmp out last rc
	case "$RESET_HANDOVER" in
		1) handover_mode="apply" ;;
		dry-run) handover_mode="dry-run" ;;
		0 | "") return 0 ;;
		*)
			log "交付收尾：RESET_HANDOVER 取值无效，跳过"
			return 0
			;;
	esac
	if [[ ! -f "$HANDOVER_SCRIPT" ]]; then
		log "交付收尾：找不到 handover-macos.sh，跳过本次收尾"
		return 0
	fi
	# 只在拿到合法重置结果时传给 handover，避免它以为没清过又重跑一遍删数据
	if [[ -z "$reset_json" ]] || ! printf '%s' "$reset_json" | grep -q '"passed"'; then
		log "交付收尾：没有可用的重置结果，跳过本次收尾"
		return 0
	fi
	tmp="$(mktemp "${TMPDIR:-/tmp}/rent-handover.XXXXXX" 2>/dev/null)" || {
		log "交付收尾：创建临时文件失败，跳过本次收尾"
		return 0
	}
	chmod 600 "$tmp" 2>/dev/null
	printf '%s\n' "$reset_json" >"$tmp"
	args=(--reset-json "$tmp")
	[[ "$handover_mode" == "apply" ]] && args=(--apply "${args[@]}")
	[[ "${RESET_HANDOVER_NO_REBOOT:-0}" == "1" ]] && args+=(--no-reboot)
	log "交付收尾：开始执行 handover-macos.sh（$handover_mode）"
	if [[ -x "$HANDOVER_SCRIPT" ]]; then
		out="$("$HANDOVER_SCRIPT" "${args[@]}" 2>/dev/null)"
	else
		out="$(/bin/bash "$HANDOVER_SCRIPT" "${args[@]}" 2>/dev/null)"
	fi
	rc=$?
	rm -f "$tmp"
	last="$(printf '%s\n' "$out" | tail -n 1)"
	# 只记固定事件，不打印 handover 的完整 JSON（里面有本机路径）
	if [[ $rc -eq 0 ]]; then
		if printf '%s' "$last" | grep -q '"initiated":true'; then
			log "交付收尾：已发起重启，本轮代理退出"
		else
			log "交付收尾：前置检查通过，未发起重启"
		fi
	else
		log "交付收尾：前置检查未通过或重启失败，未重启"
	fi
	return 0
}

# ---------- 自有 RustDesk ----------
# 验证码只存在于当前进程内存；不打印、不写文件、不走日志。
generate_rustdesk_password() {
	local raw
	if [[ -n "$RUSTDESK_STATIC_PASSWORD" ]]; then
		[[ "$RUSTDESK_STATIC_PASSWORD" =~ ^[A-Za-z0-9]{8,64}$ ]] || return 1
		printf '%s' "$RUSTDESK_STATIC_PASSWORD"
		return 0
	fi
	raw="$("$OPENSSL_BIN" rand -hex 8 2>/dev/null)"
	raw="${raw:0:12}"
	[[ "$raw" =~ ^[a-f0-9]{12}$ ]] || return 1
	printf '%s' "$raw"
}

get_rustdesk_id() {
	local id
	[[ -x "$RUSTDESK_BIN" ]] || return 1
	id="$("$RUSTDESK_BIN" --get-id 2>/dev/null | tr -d '\r' | tail -n 1)"
	[[ "$id" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || return 1
	printf '%s' "$id"
}

# RustDesk 官方要求 installed + root 才能 --password；RUSTDESK_ADMIN_HELPER 是管理员一次性
# 安装的受限root助手（stdin接收验证码，不接收路径/命令）。未配置时直接调RustDesk（适合代理以root运行）。
set_rustdesk_password() {
	local password="$1" out rc
	if [[ -n "$RUSTDESK_ADMIN_HELPER" ]]; then
		[[ -x "$RUSTDESK_ADMIN_HELPER" ]] || return 1
		out="$(printf '%s\n' "$password" | "$RUSTDESK_ADMIN_HELPER" 2>/dev/null)"
		rc=$?
	else
		[[ -x "$RUSTDESK_BIN" ]] || return 1
		out="$("$RUSTDESK_BIN" --password "$password" 2>/dev/null)"
		rc=$?
	fi
	[[ $rc -eq 0 && "$(printf '%s' "$out" | tr -d '\r\n')" == "Done!" ]]
}

# ---------- 交付 ----------
# 一次交付：客户隔离重置 → 上报重置结果 → assist id → reset-code（只调一次）
#   → 回传凭据（同一份凭据最多再试 2 次）。
# 重置未通过或重置结果上报失败时直接放弃本次交付：不碰 UU 凭据、不回传凭据。
# 任何一步失败都只记固定事件；reset-code 之后失败才提示人工处理，绝不打印凭据。
run_delivery() {
	local delivery_id="$1"
	local reset_out reset_json reset_passed reset_reason reset_items
	local reset_script_ok reset_resp reset_rc reset_ok reset_passed_json reset_blocked reset_shared
	local device_esc reason_esc payload
	local assist_json reset_code_json assist_id code assist_esc code_esc
	local attempt ok resp rc

	# 全局标记：本轮交付是否已经成功执行 reset-code 换过新码。
	# 主流程据此判断同一轮心跳里的 rotate 待办是否已被这次交付顺手完成，
	# 避免再调一次 reset-code 把刚回传、即将发给客户的新验证码又刷掉。
	DELIVERY_FRESH_CODE=0

	# 0. 客户隔离重置：必须在碰 UU 凭据之前完成，并把结果上报给服务端。
	reset_script_ok=1
	# 只要求文件存在：仓库/GitHub Actions 里推上去的 .sh 默认没有可执行位（644），
	# 本机上用户也可能忘了 chmod。所以「有文件但不可执行」不算缺失，改用 bash 显式调用。
	if [[ ! -f "$RESET_SCRIPT" ]]; then
		reset_script_ok=0
		reset_json='{"passed":false,"items":[],"reason":"reset script missing"}'
		log "交付：找不到客户隔离重置脚本，放弃本次交付"
	else
		# 只捕获 stdout；stderr 不合并进来，最后一行才是重置 JSON。
				# 交付前的清理要连租客的文件一起清（默认开），可用 RESET_WIPE_USER_DATA=0 关掉。
		local reset_args
		reset_args=(--apply)
		if [[ "$RESET_WIPE_USER_DATA" != "0" ]]; then
			reset_args+=(--wipe-user-data)
		fi
		# 可选预审：先读取 dry-run 计划；失败不改变现有交付规则。
		local plan_out plan_json plan_items plan_payload plan_version plan_version_esc
		if [[ -x "$RESET_SCRIPT" ]]; then
			plan_out="$("$RESET_SCRIPT" --dry-run "${reset_args[@]:1}" 2>/dev/null)"
		else
			plan_out="$(/bin/bash "$RESET_SCRIPT" --dry-run "${reset_args[@]:1}" 2>/dev/null)"
		fi
		plan_json="$(printf '%s\n' "$plan_out" | tail -n 1)"
		plan_items="$(printf '%s' "$plan_json" | jq -c '.items' 2>/dev/null)"
		plan_version="$(json_field "$plan_json" '.scriptVersion')"
		plan_version_esc="$(printf '%s' "$plan_version" | json_string)"
		case "$plan_items" in
			\[*)
				device_esc="$(printf '%s' "$RENT_DEVICE_ID" | json_string)"
				if [[ -n "$device_esc" && -n "$plan_version_esc" ]]; then
					plan_payload="{\"deviceId\":$device_esc,\"deliveryId\":\"$delivery_id\",\"items\":$plan_items,\"scriptVersion\":$plan_version_esc}"
					printf '%s' "$plan_payload" | curl -sS --max-time 20 -K "$AUTH_CONFIG" -X POST -H "Content-Type: application/json" --data-binary @- "${RENT_API_BASE}/rent/api/device/reset-review" >/dev/null 2>&1 || true
				fi ;;
		esac
		if [[ -x "$RESET_SCRIPT" ]]; then
			reset_out="$("$RESET_SCRIPT" "${reset_args[@]}" 2>/dev/null)"
		else
			reset_out="$(/bin/bash "$RESET_SCRIPT" "${reset_args[@]}" 2>/dev/null)"
		fi
		reset_json="$(printf '%s\n' "$reset_out" | tail -n 1)"
	fi

	# 重置脚本自己会报版本；有就用它，没有就退回代理里的常量
	local reset_script_version
	reset_script_version="$(json_field "$reset_json" '.scriptVersion')"
	[ -n "$reset_script_version" ] || reset_script_version="$RESET_SCRIPT_VERSION"
	reset_passed="$(json_field "$reset_json" '.passed')"
	reset_reason="$(json_field "$reset_json" '.reason')"
	[[ -n "$reset_reason" ]] || reset_reason="reset result invalid"
	reset_reason="${reset_reason:0:200}"
	reset_items="$(printf '%s' "$reset_json" | jq -c '.items' 2>/dev/null)"
	case "$reset_items" in
		\[*) ;;
		*) reset_items='[]' ;;
	esac
	# 受系统保护、删不掉的项（新版脚本会单独给出 blocked）：也带上，前缀标明原因，
	# 否则后台只看到 passed:true，没人知道还有哪些没清。
	reset_blocked="$(printf '%s' "$reset_json" | jq -c '(.blocked // []) | map("blocked: " + .)' 2>/dev/null)"
	case "$reset_blocked" in
		\[*) ;;
		*) reset_blocked='[]' ;;
	esac
	# 共享目录里不属于租客账户的条目（例如 UU 远程自己的目录）：不阻塞交付，但一并上报，
	# 让后台能看到「这台机器上还有哪些不是我们清掉的东西」。
	reset_shared="$(printf '%s' "$reset_json" | jq -c '(.sharedSkipped // []) | map("shared: " + .)' 2>/dev/null)"
	case "$reset_shared" in
		\[*) ;;
		*) reset_shared='[]' ;;
	esac
	if [ "$reset_shared" != '[]' ]; then
		reset_items="$(printf '%s\n%s' "$reset_items" "$reset_shared" | jq -c -s 'add' 2>/dev/null)"
		case "$reset_items" in
			\[*) ;;
			*) reset_items='[]' ;;
		esac
	fi

	if [ "$reset_blocked" != '[]' ]; then
		reset_items="$(printf '%s\n%s' "$reset_items" "$reset_blocked" | jq -c -s 'add' 2>/dev/null)"
		case "$reset_items" in
			\[*) ;;
			*) reset_items='[]' ;;
		esac
	fi
	case "$reset_passed" in
		true) reset_passed_json='true' ;;
		*) reset_passed_json='false' ;;
	esac

	# 上报重置结果。请求体只经 stdin 交给 jq 和 curl；认证头由 0600 的 -K 配置文件读取，
	# 命令行参数里只有 URL 和临时配置路径（没有 token）；请求体和响应都不写日志。
	device_esc="$(printf '%s' "$RENT_DEVICE_ID" | json_string)"
	reason_esc="$(printf '%s' "$reset_reason" | json_string)"
	if [[ -z "$device_esc" || -z "$reason_esc" ]]; then
		log "交付：重置结果上报失败，放弃本次交付"
		return 0
	fi
	payload="{\"deviceId\":$device_esc,\"deliveryId\":\"$delivery_id\",\"passed\":$reset_passed_json,\"items\":$reset_items,\"reason\":$reason_esc,\"agentVersion\":\"$AGENT_VERSION\",\"scriptVersion\":\"$reset_script_version\"}"
	reset_resp="$(printf '%s' "$payload" | curl -sS --max-time 30 \
		-K "$AUTH_CONFIG" \
		-X POST \
		-H "Content-Type: application/json" \
		--data-binary @- \
		"${RENT_API_BASE}/rent/api/device/reset" 2>/dev/null)"
	reset_rc=$?
	reset_ok=0
	if [[ $reset_rc -eq 0 && -n "$reset_resp" ]] && printf '%s' "$reset_resp" | grep -q '"ok":true'; then
		reset_ok=1
	fi

	if [[ $reset_ok -ne 1 ]]; then
		log "交付：重置结果上报失败，放弃本次交付"
		return 0
	fi
	if [[ "$reset_passed" != "true" ]]; then
		# 脚本缺失对应的固定事件在上面已经记过，这里不重复。
		if [[ $reset_script_ok -eq 1 ]]; then
			log "交付：客户隔离重置未通过，放弃本次交付"
		fi
		return 0
	fi
	log "交付：客户隔离重置已通过，继续交付"

	if [[ "$REMOTE_PROVIDER" == "rustdesk" ]]; then
		# 自有远控主路径：读取真实设备 ID，生成新验证码并写入本机 RustDesk，成功后才允许回传。
		if [[ ! -x "$RUSTDESK_BIN" ]]; then
			log "交付：找不到 RustDesk，跳过本次交付"
			return 0
		fi
		if ! assist_id="$(get_rustdesk_id)"; then
			log "交付：读取 RustDesk ID 失败，跳过本次交付"
			return 0
		fi
		if ! code="$(generate_rustdesk_password)"; then
			log "交付：生成 RustDesk 验证码失败，跳过本次交付"
			return 0
		fi
		# 固定密码由管理员一次性设好；不在交付时重写，也不把固定密码交给只接受 12 位 hex 的 helper。
		if [[ -n "$RUSTDESK_STATIC_PASSWORD" ]]; then
			log "交付：使用配置的固定 RustDesk 密码，不重写本机"
		elif ! set_rustdesk_password "$code"; then
			log "交付：写入 RustDesk 验证码失败，跳过本次交付"
			return 0
		fi
		DELIVERY_FRESH_CODE=1
	elif [[ ! -x "$UUYC_CLI" ]]; then
		log "交付：找不到可用的 uuyc-cli，跳过本次交付"
		return 0
	else
		# 1. 协助 ID
		if ! assist_json="$("$UUYC_CLI" assist id --json 2>/dev/null)"; then
			log "交付：读取协助 ID 失败，跳过本次交付"
			return 0
		fi
		assist_id="$(json_field "$assist_json" '.data.assistId')"
		if [[ -z "$assist_id" || ${#assist_id} -gt 64 ]]; then
			log "交付：协助 ID 无效，跳过本次交付"
			return 0
		fi

		# 2. 刷新验证码：只调一次，失败不重试（重试会不停刷新凭据）
		if ! reset_code_json="$("$UUYC_CLI" assist reset-code --json 2>/dev/null)"; then
			log "交付：刷新验证码失败，跳过本次交付"
			return 0
		fi
		code="$(json_field "$reset_code_json" '.data.code')"
		if [[ -z "$code" || ${#code} -gt 64 ]]; then
			log "交付：验证码无效，跳过本次交付"
			return 0
		fi
		# 新验证码已经生成：旧码此时已经失效，和「到期/退租/退款后换新凭据」是同一件事。
		DELIVERY_FRESH_CODE=1
	fi

	# 3. 回传凭据。协助 ID / 验证码与请求体只经 stdin 进 jq、进 curl；token 在 0600 -K 配置里。
	assist_esc="$(printf '%s' "$assist_id" | json_string)"
	code_esc="$(printf '%s' "$code" | json_string)"
	if [[ -z "$assist_esc" || -z "$code_esc" ]]; then
		log "交付：凭据编码失败，跳过本次交付"
		return 0
	fi
	if [[ "$REMOTE_PROVIDER" == "rustdesk" ]]; then
		payload="{\"deviceId\":$device_esc,\"deliveryId\":\"$delivery_id\",\"provider\":\"rustdesk\",\"rustdeskId\":$assist_esc,\"rustdeskPassword\":$code_esc}"
	else
		payload="{\"deviceId\":$device_esc,\"deliveryId\":\"$delivery_id\",\"assistId\":$assist_esc,\"code\":$code_esc}"
	fi

	# 服务端幂等：同一 deliveryId + 同一份凭据重复提交视为成功，所以可以安全重试。
	attempt=1
	ok=0
	while [[ $attempt -le 3 ]]; do
		resp="$(printf '%s' "$payload" | curl -sS --max-time 30 \
			-K "$AUTH_CONFIG" \
			-X POST \
			-H "Content-Type: application/json" \
			--data-binary @- \
			"${RENT_API_BASE}/rent/api/device/delivery" 2>/dev/null)"
		rc=$?
		if [[ $rc -eq 0 && -n "$resp" ]] && printf '%s' "$resp" | grep -q '"ok":true'; then
			ok=1
			break
		fi
		if [[ $attempt -lt 3 ]]; then
			log "交付：凭据回传失败，重试"
		fi
		attempt=$((attempt + 1))
	done

	if [[ $ok -eq 1 ]]; then
		log "交付：凭据已回传，后台会发给客户"
		# 整条交付链成功后才做收尾（关应用/核对自启动/自动登录/重启）。
		# 默认关闭（RESET_HANDOVER=0），未开时行为和以前完全一致。
		maybe_run_handover "$reset_json"
	else
		log "交付凭据未能上报，请到后台人工处理"
	fi
	return 0
}

# 自有 RustDesk：到期/退租/退款后真的换掉本机验证码，不回传新码，旧客户随即失效。
run_rotate_rustdesk() {
	local rotate_reason="$1" fresh="${2:-0}"
	local device_esc error_esc payload resp rc attempt ready failure_reason code
	device_esc="$(printf '%s' "$RENT_DEVICE_ID" | json_string)"
	[[ -n "$device_esc" ]] || { log "换新凭据：设备号编码失败，跳过"; return 0; }
	ready=0
	failure_reason=""
	if [[ -n "$RUSTDESK_STATIC_PASSWORD" ]]; then
		if [[ "$RUSTDESK_STATIC_PASSWORD" =~ ^[A-Za-z0-9]{8,64}$ ]]; then
			# 用户明确要求永久密码保持不变：到期/退租/退款只确认服务端轮换待办，不改写本机。
			ready=1
			log "换新凭据：固定 RustDesk 密码保持不变"
		else
			failure_reason="rustdesk static password invalid"
		fi
	elif [[ "$fresh" == "1" ]]; then
		ready=1
		log "换新凭据：本轮交付已换新 RustDesk 验证码，直接上报"
	else
		if [[ ! -x "$RUSTDESK_BIN" ]]; then
			failure_reason="rustdesk not executable"
		else
			attempt=1
			while [[ $attempt -le 3 ]]; do
				if code="$(generate_rustdesk_password)" && set_rustdesk_password "$code"; then
					ready=1
					unset code
					break
				fi
				failure_reason="rustdesk set password failed"
				[[ $attempt -lt 3 ]] && log "换新凭据：写入 RustDesk 新验证码失败，重试"
				attempt=$((attempt + 1))
			done
			[[ $ready -eq 1 ]] && log "换新凭据：已换新 RustDesk 验证码"
		fi
	fi
	if [[ $ready -ne 1 ]]; then
		log "换新凭据：刷新 RustDesk 验证码失败，上报失败结果"
		error_esc="$(printf '%s' "${failure_reason:-rustdesk rotate failed}" | json_string)"
		payload="{\"deviceId\":$device_esc,\"provider\":\"rustdesk\",\"rotated\":false,\"error\":$error_esc}"
		printf '%s' "$payload" | curl -sS --max-time 30 -K "$AUTH_CONFIG" -X POST -H "Content-Type: application/json" --data-binary @- "${RENT_API_BASE}/rent/api/device/rotate" >/dev/null 2>&1
		return 0
	fi
	payload="{\"deviceId\":$device_esc,\"provider\":\"rustdesk\",\"rotated\":true}"
	attempt=1; ready=0
	while [[ $attempt -le 3 ]]; do
		resp="$(printf '%s' "$payload" | curl -sS --max-time 30 -K "$AUTH_CONFIG" -X POST -H "Content-Type: application/json" --data-binary @- "${RENT_API_BASE}/rent/api/device/rotate" 2>/dev/null)"
		rc=$?
		if [[ $rc -eq 0 && -n "$resp" ]] && printf '%s' "$resp" | grep -q '"ok":true'; then ready=1; break; fi
		[[ $attempt -lt 3 ]] && log "换新凭据：结果上报失败，重试"
		attempt=$((attempt + 1))
	done
	if [[ $ready -eq 1 ]]; then
		if [[ -n "$RUSTDESK_STATIC_PASSWORD" ]]; then log "换新凭据：固定 RustDesk 密码保持不变并上报"; else log "换新凭据：RustDesk 新码已生效并上报"; fi
	else log "换新凭据：RustDesk 新码已生效，但结果上报失败，下次心跳重试"; fi
	return 0
}

# ---------- 换新凭据（到期 / 退租 / 退款后重置 UU 验证码） ----------
# 服务端在设备记录上挂 uuRotatePending，心跳响应里带 rotate:{orderId, reason}。
# 代理调 `assist reset-code` 让旧验证码失效并换出新码，然后 POST /device/rotate 确认：
#   · 成功：rotated:true → 服务端清待办并记 uuRotatedAt / 订单 uuCredentialsRotatedAt；
#   · 失败：rotated:false + error → 服务端保留待办，下次心跳继续重试；
#   · 单轮心跳最多尝试 3 次，绝不阻塞后续心跳；新码只留在 UU 端，不打印、不落日志/文件。
# 参数：$1=orderId $2=reason $3=1 表示本轮交付已经 reset-code 换过新码（不用再调一次，
#       否则会把刚回传给客户的新验证码刷掉）。
run_rotate() {
	local rotate_order="$1" rotate_reason="$2" fresh="${3:-0}"
	local device_esc error_esc payload resp rc attempt ready failure_reason code reset_json

	if [[ "$REMOTE_PROVIDER" == "rustdesk" ]]; then
		run_rotate_rustdesk "$rotate_reason" "$fresh"
		return 0
	fi

	device_esc="$(printf '%s' "$RENT_DEVICE_ID" | json_string)"
	if [[ -z "$device_esc" ]]; then
		log "换新凭据：设备号编码失败，跳过"
		return 0
	fi

	ready=0
	failure_reason=""
	if [[ "$fresh" == "1" ]]; then
		# 本轮交付已经调过 reset-code，旧码已经失效、新码已经回传，直接确认即可。
		ready=1
		log "换新凭据：本轮交付已换新码，直接上报"
	else
		if [[ ! -x "$UUYC_CLI" ]]; then
			failure_reason="uuyc-cli not executable"
		else
			# 失败最多再试 2 次（共 3 次）。没换成功之前旧码仍在，重试不会凭空多出凭据。
			attempt=1
			while [[ $attempt -le 3 ]]; do
				# 只取 data.code 做有效性校验；原始输出不写日志、不进命令行参数。
				if reset_json="$("$UUYC_CLI" assist reset-code --json 2>/dev/null)"; then
					code="$(json_field "$reset_json" '.data.code')"
					if [[ -n "$code" && ${#code} -le 64 ]]; then
						ready=1
						break
					fi
					failure_reason="invalid code"
				else
					failure_reason="reset-code failed"
				fi
				if [[ $attempt -lt 3 ]]; then
					log "换新凭据：刷新验证码失败，重试"
				fi
				attempt=$((attempt + 1))
			done
			if [[ $ready -eq 1 ]]; then
				# 只记固定事件：绝不打印新验证码或 CLI 原始输出。
				log "换新凭据：已换新码"
			fi
		fi
	fi

	if [[ $ready -ne 1 ]]; then
		[[ -n "$failure_reason" ]] || failure_reason="reset-code failed"
		log "换新凭据：刷新验证码失败，上报失败结果"
		error_esc="$(printf '%s' "$failure_reason" | json_string)"
		payload="{\"deviceId\":$device_esc,\"rotated\":false,\"error\":$error_esc}"
		# 服务端收到失败只回 ok、不清待办；上报本身失败也不影响心跳退出码。
		printf '%s' "$payload" | curl -sS --max-time 30 \
			-K "$AUTH_CONFIG" \
			-X POST \
			-H "Content-Type: application/json" \
			--data-binary @- \
			"${RENT_API_BASE}/rent/api/device/rotate" >/dev/null 2>&1
		return 0
	fi

	# 换码成功后再确认。确认接口是幂等的：网络失败只重试 POST，绝不因此再刷一次验证码。
	payload="{\"deviceId\":$device_esc,\"rotated\":true}"
	attempt=1
	ready=0
	while [[ $attempt -le 3 ]]; do
		resp="$(printf '%s' "$payload" | curl -sS --max-time 30 \
			-K "$AUTH_CONFIG" \
			-X POST \
			-H "Content-Type: application/json" \
			--data-binary @- \
			"${RENT_API_BASE}/rent/api/device/rotate" 2>/dev/null)"
		rc=$?
		if [[ $rc -eq 0 && -n "$resp" ]] && printf '%s' "$resp" | grep -q '"ok":true'; then
			ready=1
			break
		fi
		if [[ $attempt -lt 3 ]]; then
			log "换新凭据：结果上报失败，重试"
		fi
		attempt=$((attempt + 1))
	done
	if [[ $ready -eq 1 ]]; then
		log "换新凭据：新码已生效并上报"
	else
		log "换新凭据：新码已生效，但结果上报失败，下次心跳重试"
	fi
	return 0
}

record_recover_report() {
	printf '%s' "$1" > "$SCRIPT_DIR/.recover-result.tmp" 2>/dev/null && mv -f "$SCRIPT_DIR/.recover-result.tmp" "$SCRIPT_DIR/recover-result" 2>/dev/null
	return 0
}

# 管理员远程恢复：心跳响应里带一次性临时 RustDesk 密码（recover.password）时，经 root 助手写入本机。
# 仅由已通过设备 token 认证的本机心跳触发；密码只进内存和 stdin，不写日志、不写文件。
# 结果只记固定事件 + 简短状态串（不含密码），下一次心跳作为 recoverReport 上报。
run_recover_rustdesk() {
	local pw="$1" out rc clean
	if [[ -n "$RUSTDESK_STATIC_PASSWORD" ]]; then
		# 固定密码模式下管理员恢复不能覆盖永久密码；上报固定标记，下一次心跳会带回。
		log "恢复：已配置固定 RustDesk 密码，保持现有密码不变"
		record_recover_report "ignored:fixed"
		return 0
	fi
	case "$pw" in
		''|*[!A-Za-z0-9]*) log "恢复：下发的临时密码格式无效，忽略"; record_recover_report "fail:format"; return 0 ;;
	esac
	if [[ ${#pw} -lt 8 || ${#pw} -gt 64 ]]; then
		log "恢复：下发的临时密码长度无效，忽略"
		record_recover_report "fail:len"
		return 0
	fi
	if [[ "$REMOTE_PROVIDER" != "rustdesk" ]]; then
		log "恢复：当前不是 RustDesk 模式，忽略临时密码"
		record_recover_report "fail:provider"
		return 0
	fi
	if [[ ! -x "$RUSTDESK_BIN" ]]; then
		log "恢复：找不到 RustDesk，跳过"
		record_recover_report "fail:nobin"
		return 0
	fi
	if [[ -n "$RUSTDESK_ADMIN_HELPER" ]]; then
		if [[ ! -x "$RUSTDESK_ADMIN_HELPER" ]]; then
			log "恢复：root 助手不可执行"
			record_recover_report "fail:nohelper"
			return 0
		fi
		out="$(printf '%s\n' "$pw" | "$RUSTDESK_ADMIN_HELPER" 2>&1)"
		rc=$?
	else
		out="$("$RUSTDESK_BIN" --password "$pw" 2>&1)"
		rc=$?
	fi
	clean="$(printf '%s' "$out" | tr -d '\r\n' | cut -c1-120)"
	if [[ $rc -eq 0 && "$clean" == "Done!" ]]; then
		log "恢复：已设置管理员临时 RustDesk 密码"
		record_recover_report "ok"
	else
		log "恢复：设置管理员临时 RustDesk 密码失败"
		record_recover_report "fail:rc=${rc}"
	fi
	return 0
}

# ---------- 主流程 ----------
metrics="$(collect_metrics)"

recover_report=""
if [[ -f "$SCRIPT_DIR/recover-result" ]]; then
	recover_report="$(head -c 180 "$SCRIPT_DIR/recover-result" 2>/dev/null | tr '\n' ' ')"
fi
if [[ -n "$recover_report" ]]; then
	payload="$(jq -n \
		--arg deviceId "$RENT_DEVICE_ID" \
		--arg agentVersion "$AGENT_VERSION" \
		--argjson metrics "$metrics" \
		--arg recoverReport "$recover_report" \
		'{deviceId:$deviceId, agentVersion:$agentVersion, metrics:$metrics, recoverReport:$recoverReport}')"
else
	payload="$(jq -n \
		--arg deviceId "$RENT_DEVICE_ID" \
		--arg agentVersion "$AGENT_VERSION" \
		--argjson metrics "$metrics" \
		'{deviceId:$deviceId, agentVersion:$agentVersion, metrics:$metrics}')"
fi

if [[ $DRY_RUN -eq 1 ]]; then
	echo "$payload" | jq .
	exit 0
fi

# 设备 token 只经 0600 的 curl 配置文件（-K）传递，不进 argv；请求体也只经 stdin。
if ! setup_auth_config; then
	log "认证配置初始化失败，跳过本次上报"
	exit 1
fi

resp="$(printf '%s' "$payload" | curl -sS --max-time 30 \
	-K "$AUTH_CONFIG" \
	-X POST \
	-H "Content-Type: application/json" \
	--data-binary @- \
	"${RENT_API_BASE}/rent/api/device/report" 2>&1)"

# 心跳响应只用于解析，绝不写日志（可能含待办/账号字段）；日志只记固定结果。
# 401 说明 token 失效，提示但 exit 2（launchd 由 KeepAlive 配置决定是否重启）。
if printf '%s' "$resp" | grep -q '"ok":true'; then
	log "上报结果：成功"
	rm -f "$SCRIPT_DIR/recover-result" 2>/dev/null || true
	recover_pw="$(json_field "$resp" '.recover.password')"
	if [[ -n "$recover_pw" ]]; then
		run_recover_rustdesk "$recover_pw"
	fi
	# 心跳成功后才看交付待办与换新凭据待办；没有对应字段时行为和纯指标上报完全一致。
	delivery_id="$(json_field "$resp" '.delivery.deliveryId')"
	order_id="$(json_field "$resp" '.delivery.orderId')"
	rotate_order="$(json_field "$resp" '.rotate.orderId')"
	rotate_reason="$(json_field "$resp" '.rotate.reason')"
	rotate_pending=0
	if [[ -n "$rotate_order" || -n "$rotate_reason" ]]; then rotate_pending=1; fi
	DELIVERY_FRESH_CODE=0
	if [[ -n "$delivery_id" || -n "$order_id" ]]; then
		if is_hex16 "$delivery_id" && is_hex16 "$order_id"; then
			run_delivery "$delivery_id"
		else
			log "交付：待办字段无效，跳过本次交付"
		fi
	fi
	if [[ $rotate_pending -eq 1 ]]; then
		# 交付刚好换了新码：旧码已经失效，直接确认即可，不再重复刷新
		# （否则会把刚回传、即将发给客户的新验证码又刷掉）。
		if [[ "$DELIVERY_FRESH_CODE" == "1" ]]; then
			run_rotate "$rotate_order" "$rotate_reason" 1
		else
			run_rotate "$rotate_order" "$rotate_reason" 0
		fi
	fi
	exit 0
elif printf '%s' "$resp" | grep -q '设备认证失败'; then
	log "上报结果：设备认证失败"
	log "设备 token 无效，请到后台重新下发 token 并更新 $ENV_FILE"
	exit 2
else
	log "上报结果：失败"
	exit 1
fi
