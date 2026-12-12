#!/bin/bash
# rent-agent.sh —— Mac mini 端上报脚本
#
# 采集运行指标（CPU/内存/磁盘/流量/连接数/进程名），服务器判断有没有异常使用。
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
metrics="$(collect_metrics)"

payload="$(jq -n \
	--arg deviceId "$RENT_DEVICE_ID" \
	--argjson metrics "$metrics" \
	'{deviceId:$deviceId, metrics:$metrics}')"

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
