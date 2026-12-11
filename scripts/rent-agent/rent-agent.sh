#!/bin/bash
# rent-agent.sh —— Mac mini 端上报脚本
#
# 做两件事：
#   1. 从 UU 远程 CLI 读出「设备码 + 验证码」，上报给服务器，客户就能在网页上看到
#   2. 采集运行指标（CPU/内存/磁盘/流量/连接数/进程名），服务器判断有没有异常使用
#
# 用法：
#   ./rent-agent.sh            # 跑一次
#   ./rent-agent.sh --dry-run  # 只打印，不发请求
#
# 环境变量（写在 rent-agent.env 里，权限 600）：
#   RENT_DEVICE_ID    设备编号，例如 mini-01（必须和服务端设备台账一致）
#   RENT_DEVICE_TOKEN 设备 token（后台「下发 token」时给的 64 位串）
#   RENT_API_BASE     默认 https://mycathe.com
#
# 依赖：curl、jq（brew install jq）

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
RENT_API_BASE="${RENT_API_BASE:-https://mycathe.com}"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }
die() { log "错误：$*"; exit 1; }

[[ -n "${RENT_DEVICE_ID:-}" ]] || die "缺少 RENT_DEVICE_ID"
[[ -n "${RENT_DEVICE_TOKEN:-}" ]] || die "缺少 RENT_DEVICE_TOKEN"
command -v jq >/dev/null || die "缺少 jq，请先 brew install jq"

# ---------- 1. 读 UU 远程凭据 ----------
# UU 远程官方 CLI 叫 uuyc-cli，装在应用目录的 bin 下。
# 不同版本的子命令名可能不同，这里按顺序尝试几种常见写法，拿到就停。
uu_code=""
uu_pass=""

find_uuyc_cli() {
	local candidates=(
		"/Applications/UU远程.app/Contents/Resources/bin/uuyc-cli"
		"/Applications/NetEaseUU.app/Contents/Resources/bin/uuyc-cli"
		"/Applications/UU.app/Contents/Resources/bin/uuyc-cli"
	)
	for c in "${candidates[@]}"; do
		[[ -x "$c" ]] && echo "$c" && return 0
	done
	command -v uuyc-cli 2>/dev/null && return 0
	return 1
}

read_uu_credentials() {
	local cli
	cli="$(find_uuyc_cli)" || { log "没找到 uuyc-cli，跳过 UU 凭据上报"; return 0; }

	# 依次尝试几种可能的查询命令，只要返回 JSON 里有验证码就算成功
	local out
	for sub in "assist info --json" "assist code --json" "remote code --json" "device code --json"; do
		# shellcheck disable=SC2086
		out="$("$cli" $sub 2>/dev/null)" || continue
		[[ -z "$out" ]] && continue
		local code pass
		code="$(echo "$out" | jq -r '(.device_id // .deviceId // .id // empty)' 2>/dev/null)"
		pass="$(echo "$out" | jq -r '(.code // .verify_code // .verifyCode // .password // empty)' 2>/dev/null)"
		if [[ -n "$code" ]]; then
			uu_code="$code"
			uu_pass="$pass"
			log "读到 UU 凭据（子命令：$sub）"
			return 0
		fi
	done
	log "uuyc-cli 存在但没解析出凭据，请检查子命令名（可在终端手动跑 '$cli --help' 确认）"
}

# ---------- 2. 采集运行指标 ----------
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
	procs="$(ps -A -o comm 2>/dev/null | awk -F/ '{print $NF}' | sort -u | head -80 | jq -R . | jq -s .)"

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

# ---------- 主流程 ----------
read_uu_credentials
metrics="$(collect_metrics)"

payload="$(jq -n \
	--arg deviceId "$RENT_DEVICE_ID" \
	--arg code "$uu_code" \
	--arg pass "$uu_pass" \
	--argjson metrics "$metrics" \
	'{deviceId:$deviceId} + (if $code != "" then {code:$code, pass:$pass} else {} end) + {metrics:$metrics}')"

if [[ $DRY_RUN -eq 1 ]]; then
	echo "$payload" | jq .
	exit 0
fi

resp="$(curl -sS --max-time 30 \
	-X POST \
	-H "Authorization: Bearer ${RENT_DEVICE_TOKEN}" \
	-H "Content-Type: application/json" \
	--data-binary "$payload" \
	"${RENT_API_BASE}/rent/api/device/report" 2>&1)"

log "上报结果：$resp"

# 401 说明 token 失效，提示但不退出非零（避免 launchd 反复重启刷日志）
if echo "$resp" | grep -q '"ok":true'; then
	exit 0
elif echo "$resp" | grep -q '设备认证失败'; then
	log "设备 token 无效，请到后台重新下发 token 并更新 $ENV_FILE"
	exit 2
else
	exit 1
fi
