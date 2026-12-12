#!/bin/bash
# rent-agent.sh —— Mac mini 端上报脚本
#
# 每 5 分钟做两件事：
#   1. 上报运行指标（CPU/内存/磁盘/流量/连接数/进程名），服务器判断有没有异常使用；
#   2. 心跳响应里带交付待办（delivery）时，刷新一次 UU 远程验证码并回传给服务器，
#      由服务器落订单后发给客户。没有待办时只做第 1 件事，行为和以前完全一致。
#
# 用法：
#   ./rent-agent.sh            # 跑一次
#   ./rent-agent.sh --dry-run  # 只打印指标 payload，不发请求、不碰 UU 凭据
#
# 环境变量（写在 rent-agent.env 里，权限 600）：
#   RENT_DEVICE_ID    设备编号，例如 mini-01（必须和服务端设备台账一致）
#   RENT_DEVICE_TOKEN 设备 token（后台「下发 token」时给的 64 位串）
#   RENT_API_BASE     默认 https://mycathe.com
#   UUYC_CLI          可选，uuyc-cli 路径，默认 /usr/local/bin/uuyc-cli
#                     （只给非标准安装路径和隔离测试用，正常部署不需要设）
#
# 依赖：curl、jq（brew install jq）；交付时需要 uuyc-cli（UU 远程自带）
#
# 安全边界（改脚本前先读 README）：
#   · 协助 ID 和验证码只在本次进程内存和请求体里出现，绝不写日志、stderr、文件；
#   · 凭据只经 stdin 交给 jq 和 curl，不出现在命令行参数里（ps 看不到）；
#   · dry-run 不执行交付，也不读取任何 UU 凭据；
#   · 找不到 uuyc-cli、CLI 失败、凭据无效都只记固定事件，不影响指标上报。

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
UUYC_CLI="${UUYC_CLI:-/usr/local/bin/uuyc-cli}"
# 代理版本：服务端据此判断 Mac 上是不是已经换成能处理交付任务的新脚本（2 = 支持交付）
AGENT_VERSION="2"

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

# ---------- 交付 ----------
# 一次交付：assist id → reset-code（只调一次）→ 回传凭据（同一份凭据最多再试 2 次）。
# 任何一步失败都只记固定事件；reset-code 之后失败才提示人工处理，绝不打印凭据。
run_delivery() {
	local delivery_id="$1"
	local assist_json reset_json assist_id code
	local device_esc assist_esc code_esc payload resp rc attempt ok

	if [[ ! -x "$UUYC_CLI" ]]; then
		log "交付：找不到可用的 uuyc-cli，跳过本次交付"
		return 0
	fi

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
	if ! reset_json="$("$UUYC_CLI" assist reset-code --json 2>/dev/null)"; then
		log "交付：刷新验证码失败，跳过本次交付"
		return 0
	fi
	code="$(json_field "$reset_json" '.data.code')"
	if [[ -z "$code" || ${#code} -gt 64 ]]; then
		log "交付：验证码无效，跳过本次交付"
		return 0
	fi

	# 3. 回传凭据。值只经 stdin 进 jq、进 curl，命令行参数里只有设备号 / 交付编号。
	device_esc="$(printf '%s' "$RENT_DEVICE_ID" | json_string)"
	assist_esc="$(printf '%s' "$assist_id" | json_string)"
	code_esc="$(printf '%s' "$code" | json_string)"
	if [[ -z "$device_esc" || -z "$assist_esc" || -z "$code_esc" ]]; then
		log "交付：凭据编码失败，跳过本次交付"
		return 0
	fi
	payload="{\"deviceId\":$device_esc,\"deliveryId\":\"$delivery_id\",\"assistId\":$assist_esc,\"code\":$code_esc}"

	# 服务端幂等：同一 deliveryId + 同一份凭据重复提交视为成功，所以可以安全重试。
	attempt=1
	ok=0
	while [[ $attempt -le 3 ]]; do
		resp="$(printf '%s' "$payload" | curl -sS --max-time 30 \
			-X POST \
			-H "Authorization: Bearer ${RENT_DEVICE_TOKEN}" \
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
	else
		log "交付凭据未能上报，请到后台人工处理"
	fi
	return 0
}

# ---------- 主流程 ----------
metrics="$(collect_metrics)"

payload="$(jq -n \
	--arg deviceId "$RENT_DEVICE_ID" \
	--arg agentVersion "$AGENT_VERSION" \
	--argjson metrics "$metrics" \
	'{deviceId:$deviceId, agentVersion:$agentVersion, metrics:$metrics}')"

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
if printf '%s' "$resp" | grep -q '"ok":true'; then
	# 心跳成功后才看交付待办；没有 delivery 字段时行为和纯指标上报完全一致。
	delivery_id="$(json_field "$resp" '.delivery.deliveryId')"
	order_id="$(json_field "$resp" '.delivery.orderId')"
	if [[ -n "$delivery_id" || -n "$order_id" ]]; then
		if is_hex16 "$delivery_id" && is_hex16 "$order_id"; then
			run_delivery "$delivery_id"
		else
			log "交付：待办字段无效，跳过本次交付"
		fi
	fi
	exit 0
elif printf '%s' "$resp" | grep -q '设备认证失败'; then
	log "设备 token 无效，请到后台重新下发 token 并更新 $ENV_FILE"
	exit 2
else
	exit 1
fi
