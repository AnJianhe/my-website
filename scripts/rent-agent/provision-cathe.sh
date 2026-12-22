#!/bin/bash
# CATHE 一键装机（macOS arm64）— 设备报名 + rent-agent/RustDesk/LaunchAgent 安装
#
# 这只负责「新机装机」，不会执行客户隔离 reset / wipe，不会调用交付或换码接口，
# 不会修改管理员密码（除非显式 --new-machine 且由操作者在系统提示里输入），
# 也不会自行重启机器。
#
# 安全约定：
#   · 装机码只从隐藏输入或 CATHE_ENROLL_CODE（自动化测试）读取，不写日志、不进 curl argv。
#   · 设备 token 只在内存 + 临时文件 + 最终 rent-agent.env(0600) 中出现，不打印；
#     curl 的 header/body 都通过 0700 临时目录里的 0600 配置文件传递。
#   · 过渡写入全部先写临时文件，校验通过后才原子替换；报名成功前不覆盖旧 env。
#   · RustDesk DMG / helper / 随包 jq / agent 脚本均按固定 SHA-256 校验。
#   · 兼容 macOS 自带 bash 3.2。
#
# 用法：bash provision-cathe.sh [--yes] [--offline] [--new-machine] [--help]
# 开发/自动化：CATHE_ENROLL_CODE、CATHE_ASSUME_YES=1、CATHE_RETRY_DELAY=0
# 仅测试使用：CATHE_TEST_MODE=1 及 CATHE_RENT_DIR / CATHE_LAUNCH_AGENTS_DIR /
#   CATHE_APPLICATIONS_DIR / CATHE_HELPER_DEST / CATHE_IPC_PATH 等路径重定向。
set -uo pipefail
set +o history 2>/dev/null || true
HISTFILE=/dev/null

ONECLICK_VERSION="0.1.1"
API_BASE="https://mycathe.cn"
AGENT_BASE="https://mycathe.cn/rent/agent"
RUSTDESK_VERSION="1.5.5"
RUSTDESK_FILE="rustdesk-1.5.5-aarch64.dmg"
RUSTDESK_URL="https://github.com/rustdesk/rustdesk/releases/download/1.5.5/rustdesk-1.5.5-aarch64.dmg"
RUSTDESK_SHA256="9ba7e31579d205f8e45aa2701f476f0bd42800f816a98167adec51202c98eb0a"
RENT_AGENT_VERSION="5.4"
RESET_VERSION="reset-2026-12-22-containers"
RENT_AGENT_SHA256="f27c8acebb9355ea4b36107cc7d1f9c6f8bf38e058f6389b93f149f7be5935d2"
RESET_SHA256="eecca08f9662015069cdc9f52a59ab1dff1a4c7982a0545d9fcb940a93f6e3db"
HELPER_SHA256="7c1adda01e72b607b36466a8c35efd7d06bdd2d0200fb428fce5b6dc52be4c80"
JQ_SHA256="0bbe619e663e0de2c550be2fe0d240d076799d6f8a652b70fa04aea8a8362e8a"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RESOURCE_DIR="$SCRIPT_DIR"

ASSUME_YES="${CATHE_ASSUME_YES:-0}"
OFFLINE="${CATHE_OFFLINE:-0}"
NEW_MACHINE="${CATHE_NEW_MACHINE:-0}"
TEST_MODE="${CATHE_TEST_MODE:-0}"
WINDOWS_FS_TEST="${CATHE_TEST_ALLOW_WINDOWS_FS:-0}"
ENROLL_MAX_ATTEMPTS="${CATHE_ENROLL_MAX_ATTEMPTS:-3}"
RETRY_DELAY="${CATHE_RETRY_DELAY:-2}"

WORK_DIR=""
MOUNT_DIR=""
MOUNTED=0
ENROLL_TOKEN=""
ENROLL_CODE=""
JQ_BIN=""
JQ_BUNDLED=0
CURRENT_UID=""
USER_NAME=""
HOME_DIR="${HOME:-}"
RUSTDESK_APP=""
HELPER_DEST=""
IPC_PATH=""
LAUNCH_AGENTS_DIR=""

STATUS_NAMES=()
STATUS_STATES=()
STATUS_NOTES=()
FAIL_COUNT=0
MANUAL_COUNT=0

usage() {
	cat <<'EOF'
CATHE 一键装机（macOS arm64，MVP 0.1.1）

用法：
  bash provision-cathe.sh [--yes] [--offline] [--new-machine]

选项：
  -y, --yes         跳过硬件序列号确认（装机码仍需隐藏输入或 CATHE_ENROLL_CODE）
      --offline     跳过从 mycathe.cn 下载 agent/reset 脚本，改用 App 内嵌、同样按
                    固定 SHA-256 校验的 v5.4 / reset-2026-12-22-containers 副本
      --new-machine 允许交互调用 macOS 官方 sysadminctl（-newPassword -）设置当前
                    管理员账号初始密码；脚本不读取/记录该密码，未自动核验，默认不调用
  -h, --help        显示本帮助

环境变量（仅开发/自动化）：
  CATHE_ENROLL_CODE    一次性装机码（不会写日志；建议只在自动化测试中使用）
  CATHE_ASSUME_YES=1   等同于 --yes
  CATHE_OFFLINE=1      等同于 --offline
  CATHE_NEW_MACHINE=1  等同于 --new-machine

本脚本不会自动执行 reset/wipe、交付、换码或重启；不会绕过 UU 验证码/2FA 或 TCC。
EOF
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		-y|--yes) ASSUME_YES=1 ;;
		--offline) OFFLINE=1 ;;
		--new-machine) NEW_MACHINE=1 ;;
		-h|--help) usage; exit 0 ;;
		*) printf '未知参数：%s\n' "$1" >&2; usage >&2; exit 64 ;;
	esac
	shift
done

# ---------- 输出 / 状态 ----------
if [[ -t 1 ]]; then
	C_RESET=$'\033[0m'; C_BOLD=$'\033[1m'; C_RED=$'\033[31m'; C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_DIM=$'\033[2m'
else
	C_RESET=""; C_BOLD=""; C_RED=""; C_GREEN=""; C_YELLOW=""; C_DIM=""
fi
say() { printf '%s\n' "$*"; }
info() { printf '  %s\n' "$*"; }
warn() { printf '%s! %s%s\n' "$C_YELLOW" "$*" "$C_RESET" >&2; }
err() { printf '%s✗ %s%s\n' "$C_RED" "$*" "$C_RESET" >&2; }
okmsg() { printf '%s✓ %s%s\n' "$C_GREEN" "$*" "$C_RESET"; }
section() { printf '\n%s== %s ==%s\n' "$C_BOLD" "$*" "$C_RESET"; }

record_status() { # name state note
	local n="${#STATUS_NAMES[@]}"
	STATUS_NAMES[$n]="$1"; STATUS_STATES[$n]="$2"; STATUS_NOTES[$n]="$3"
}
record_pass() { record_status "$1" "passed" "$2"; }
record_manual() { record_status "$1" "manual_required" "$2"; MANUAL_COUNT=$((MANUAL_COUNT + 1)); }
record_fail() { record_status "$1" "FAILED" "$2"; FAIL_COUNT=$((FAIL_COUNT + 1)); }

print_summary() {
	section "结果汇总（$ONECLICK_VERSION）"
	local i
	if [[ ${#STATUS_NAMES[@]} -eq 0 ]]; then
		info "（无步骤记录）"
	else
		for ((i=0; i<${#STATUS_NAMES[@]}; i++)); do
			printf '  %-20s %-16s %s\n' "${STATUS_NAMES[$i]}" "${STATUS_STATES[$i]}" "${STATUS_NOTES[$i]}"
		done
	fi
	printf '\n'
	if [[ "$FAIL_COUNT" -gt 0 ]]; then
		printf '%s必需步骤失败：%s 项；manual_required：%s 项。%s\n' "$C_RED" "$FAIL_COUNT" "$MANUAL_COUNT" "$C_RESET"
	else
		printf '%s自动步骤完成；manual_required：%s 项（见上，不代表已自动完成）。%s\n' "$C_GREEN" "$MANUAL_COUNT" "$C_RESET"
	fi
}

cleanup() {
	trap - EXIT INT TERM HUP
	if [[ "$MOUNTED" -eq 1 && -n "$MOUNT_DIR" ]]; then
		hdiutil detach "$MOUNT_DIR" -quiet >/dev/null 2>&1 || true
		MOUNTED=0
	fi
	if [[ -n "$WORK_DIR" && -d "$WORK_DIR" ]]; then
		rm -rf -- "$WORK_DIR" 2>/dev/null || true
	fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
umask 077

sanitize_text() {
	printf '%s' "$1" | tr '\r\n\t' '   ' | cut -c1-320
}

# ---------- 文件 / 哈希 ----------
file_mode() {
	if stat -c '%a' "$1" >/dev/null 2>&1; then
		stat -c '%a' "$1" 2>/dev/null
	else
		# BSD/macOS：%OLp 才是权限位（如 600/700）；%Lp 在部分版本含文件类型位。
		stat -f '%OLp' "$1" 2>/dev/null
	fi
}

sha256_file() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" 2>/dev/null | awk '{print $1; exit}'
	elif command -v shasum >/dev/null 2>&1; then
		shasum -a 256 "$1" 2>/dev/null | awk '{print $1; exit}'
	else
		return 1
	fi
}

find_embedded_file() {
	local name="$1" p
	for p in "$RESOURCE_DIR/$name" "$RESOURCE_DIR/vendor/$name"; do
		if [[ -f "$p" ]]; then
			printf '%s\n' "$p"
			return 0
		fi
	done
	return 1
}

verify_sha256() { # path expected label
	local actual
	actual="$(sha256_file "$1" 2>/dev/null || true)"
	if [[ -z "$actual" || "$actual" != "$2" ]]; then
		err "$3 SHA-256 校验失败（期望 $2，实际 ${actual:-<无法计算>}）"
		return 1
	fi
	return 0
}

atomic_install() { # src dest mode
	local src="$1" dest="$2" mode="$3" dir tmp
	dir="$(dirname "$dest")"
	mkdir -p "$dir" || return 1
	tmp="$(mktemp "$dir/.cathe-install.XXXXXX" 2>/dev/null)" || return 1
	if ! cp "$src" "$tmp"; then rm -f "$tmp"; return 1; fi
	if ! chmod "$mode" "$tmp"; then rm -f "$tmp"; return 1; fi
	if ! mv -f "$tmp" "$dest"; then rm -f "$tmp"; return 1; fi
	return 0
}

# ---------- 预检 ----------
preflight() {
	local os arch ver major groups dscl_out missing c
	os="$(uname -s 2>/dev/null || true)"
	if [[ "$os" != "Darwin" ]]; then
		err "仅支持 macOS（Darwin）；当前系统：${os:-未知}。本脚本不能也不会在 Windows/Linux 上执行装机。"
		return 1
	fi
	arch="$(uname -m 2>/dev/null || true)"
	if [[ "$arch" != "arm64" ]]; then
		err "仅支持 Apple Silicon arm64；当前架构：${arch:-未知}。"
		return 1
	fi
	ver="$(sw_vers -productVersion 2>/dev/null || true)"
	major="$(printf '%s' "$ver" | cut -d. -f1)"
	[[ "$major" =~ ^[0-9]+$ ]] || major=0
	if [[ "$major" -lt 11 ]]; then
		err "需要 macOS 11 或更新版本；当前：${ver:-未知}。"
		return 1
	fi
	USER_NAME="$(id -un 2>/dev/null || true)"
	CURRENT_UID="$(id -u 2>/dev/null || true)"
	if [[ -z "$USER_NAME" || -z "$CURRENT_UID" ]]; then
		err "无法确定当前登录用户。"
		return 1
	fi
	if [[ "$CURRENT_UID" == "0" ]]; then
		err "请不要以 root 运行安装器；请用拥有管理员权限的普通账号运行，由 sudo 请求授权。"
		return 1
	fi
	groups="$(id -Gn 2>/dev/null || true)"
	if ! printf '%s\n' "$groups" | tr ' ' '\n' | grep -qx 'admin'; then
		dscl_out="$(dscl . -read /Groups/admin GroupMembership 2>/dev/null || true)"
		if ! printf '%s\n' "$dscl_out" | tr ' ' '\n' | grep -qx -- "$USER_NAME"; then
			err "当前用户 $USER_NAME 不在管理员组 admin；请改用管理员账号运行。"
			return 1
		fi
	fi
	HOME_DIR="${HOME:-}"
	if [[ -z "$HOME_DIR" ]]; then
		err "HOME 未设置，无法确定用户目录。"
		return 1
	fi
	HOME_DIR="${HOME_DIR%/}"
	if [[ "$HOME_DIR" != /* ]]; then
		err "HOME 不是绝对路径：$HOME_DIR"
		return 1
	fi

	missing=""
	for c in ioreg curl awk sed grep tr cut head mktemp install chmod mv cp rm mkdir; do
		if ! command -v "$c" >/dev/null 2>&1; then
			missing="$missing $c"
		fi
	done
	if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
		missing="$missing shasum/sha256sum"
	fi
	command -v find >/dev/null 2>&1 || missing="$missing find"
	if [[ -n "$missing" ]]; then
		err "缺少系统命令：$missing"
		return 1
	fi
	RUSTDESK_APP="${CATHE_APPLICATIONS_DIR:-/Applications}/RustDesk.app"
	HELPER_DEST="${CATHE_HELPER_DEST:-/usr/local/libexec/cathe-rustdesk-password}"
	IPC_PATH="${CATHE_IPC_PATH:-/tmp/RustDesk-service/ipc_service}"
	LAUNCH_AGENTS_DIR="${CATHE_LAUNCH_AGENTS_DIR:-$HOME_DIR/Library/LaunchAgents}"
	record_pass "preflight" "macOS ${ver} / arm64 / 管理员 ${USER_NAME} / 非 root"
	return 0
}

ensure_jq() {
	local src dest
	if command -v jq >/dev/null 2>&1; then
		JQ_BIN="$(command -v jq)"
		record_pass "jq" "使用系统 jq（$JQ_BIN）"
		return 0
	fi
	if ! src="$(find_embedded_file jq-macos-arm64)"; then
		err "缺少 jq，且 App 内没有内嵌 jq-macos-arm64；无法安全解析报名响应。"
		record_fail "jq" "系统无 jq 且内嵌副本缺失"
		return 1
	fi
	if ! verify_sha256 "$src" "$JQ_SHA256" "jq-macos-arm64"; then
		record_fail "jq" "内嵌 jq 哈希校验失败"
		return 1
	fi
	dest="$HOME_DIR/.rent-agent/bin/jq"
	if ! atomic_install "$src" "$dest" 0755; then
		err "无法安装 jq 到 $dest"
		record_fail "jq" "安装随包 jq 失败"
		return 1
	fi
	if [[ ! -x "$dest" ]]; then
		err "jq 安装后不可执行：$dest"
		record_fail "jq" "随包 jq 安装后不可执行"
		return 1
	fi
	JQ_BIN="$dest"
	JQ_BUNDLED=1
	record_pass "jq" "随包 jq 1.7.1 已校验并安装到 $dest"
	return 0
}

# ---------- 硬件 SN ----------
read_hardware_identity() {
	local out raw uuid
	out="$(ioreg -c IOPlatformExpertDevice -d 2 2>/dev/null)" || {
		err "无法读取 ioreg 硬件信息。"
		return 1
	}
	raw="$(printf '%s\n' "$out" | awk -F'"' '/"IOPlatformSerialNumber"/ {print $4; exit}')"
	SERIAL="$(printf '%s' "$raw" | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
	if [[ -z "$SERIAL" ]]; then
		err "ioreg 输出中没有 IOPlatformSerialNumber；无法确认本机序列号，已中止。"
		return 1
	fi
	SERIAL_NORMALIZED="$(printf '%s' "$SERIAL" | tr -d '[:space:]-' | tr '[:lower:]' '[:upper:]')"
	raw="$(printf '%s\n' "$out" | awk -F'"' '/"IOPlatformUUID"/ {print $4; exit}')"
	uuid="$(printf '%s' "$raw" | tr -d '\r\n' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
	HW_UUID=""
	if [[ "$uuid" =~ ^[A-Za-z0-9_-]{1,64}$ ]]; then
		HW_UUID="$uuid"
	fi
	MODEL="$(sysctl -n hw.model 2>/dev/null | tr -d '\r\n' | cut -c1-120 || true)"
	LABEL="$(printf '%s' "${CATHE_DEVICE_LABEL:-}" | tr -d '\r\n' | cut -c1-120)"
	return 0
}

# ---------- 报名 ----------
json_escape() {
	printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/[[:cntrl:]]/ /g'
}

write_enroll_body() {
	local dest="$1"
	{
		printf '{"serial":"%s"' "$(json_escape "$SERIAL")"
		if [[ -n "$MODEL" ]]; then
			printf ',"model":"%s"' "$(json_escape "$MODEL")"
		fi
		if [[ -n "$LABEL" ]]; then
			printf ',"label":"%s"' "$(json_escape "$LABEL")"
		fi
		if [[ -n "$HW_UUID" ]]; then
			printf ',"hardwareUuid":"%s"' "$(json_escape "$HW_UUID")"
		fi
		printf '}\n'
	} > "$dest"
	chmod 600 "$dest" 2>/dev/null || true
}

parse_error_message() { # file
	"$JQ_BIN" -r '.error // empty' "$1" 2>/dev/null | tr '\r\n\t' '   ' | cut -c1-320
}

enroll_device() {
	local attempt=1 cfg body resp code rc curl_err device_id token token_updated delivery ok_msg parsed err_msg
	body="$WORK_DIR/enroll-request.json"
	write_enroll_body "$body" || { record_fail "enrollment" "无法生成报名请求体"; return 1; }

	while :; do
		cfg="$WORK_DIR/enroll-$(printf '%02d' "$attempt").curl"
		resp="$WORK_DIR/enroll-$(printf '%02d' "$attempt").resp"
		curl_err="$WORK_DIR/enroll-$(printf '%02d' "$attempt").stderr"
		rm -f "$cfg" "$resp" "$curl_err"
		{
			printf 'url = "%s/rent/api/enroll"\n' "$API_BASE"
			printf 'request = "POST"\n'
			printf 'header = "Content-Type: application/json"\n'
			printf 'header = "Accept: application/json"\n'
			printf 'header = "x-enroll-code: %s"\n' "$ENROLL_CODE"
			printf 'data-binary = "@%s"\n' "$body"
		} > "$cfg"
		chmod 600 "$cfg" "$body" 2>/dev/null || true

		# 装机码和请求体都只在 0600 配置文件里；argv 只有配置路径、响应输出和状态码格式。
		code="$(curl -q -sS --connect-timeout 10 --max-time 30 --max-filesize 262144 -K "$cfg" -o "$resp" -w '%{http_code}' 2>"$curl_err")"
		rc=$?
		if [[ "$rc" -ne 0 ]]; then
			# 安全起见，不打印 curl 配置，也不打印可能含敏感信息的错误正文；只报告退出码。
			if [[ "$attempt" -lt "$ENROLL_MAX_ATTEMPTS" ]]; then
				warn "报名请求传输失败（curl exit $rc）；使用同一装机码重试（第 $attempt/$ENROLL_MAX_ATTEMPTS 次）。"
				attempt=$((attempt + 1))
				[[ "$RETRY_DELAY" == "0" ]] || sleep "$RETRY_DELAY"
				continue
			fi
			record_fail "enrollment" "网络请求失败（curl exit $rc，已用同一码重试 $attempt 次）；未写入配置"
			rm -f "$cfg" "$body" "$resp" "$curl_err"
			return 1
		fi
		if [[ ! "$code" =~ ^[0-9]{3}$ ]]; then
			record_fail "enrollment" "报名响应缺少有效 HTTP 状态码；未写入配置"
			rm -f "$cfg" "$body" "$resp" "$curl_err"
			return 1
		fi

		if [[ "$code" == "200" ]]; then
			ok_msg="$("$JQ_BIN" -r '.ok // empty' "$resp" 2>/dev/null)" || ok_msg=""
			device_id="$("$JQ_BIN" -r '.deviceId // empty' "$resp" 2>/dev/null || true)"
			token="$("$JQ_BIN" -r '.token // empty' "$resp" 2>/dev/null || true)"
			# 注意不能用 `// empty`：jq 会把 false 当作空值；false 是合法的 tokenUpdated。
			token_updated="$("$JQ_BIN" -r '.tokenUpdated' "$resp" 2>/dev/null || true)"
			delivery="$("$JQ_BIN" -r '.credentialDelivery // empty' "$resp" 2>/dev/null || true)"
			if [[ "$ok_msg" != "true" ||
				! "$device_id" =~ ^[A-Za-z0-9_-]{6,64}$ ||
				! "$token" =~ ^[0-9a-f]{64}$ ||
				( "$token_updated" != "true" && "$token_updated" != "false" ) ||
				"$delivery" != "server-only" ]]; then
				record_fail "enrollment" "HTTP 200 但响应字段不符合约定；未写入配置"
				rm -f "$cfg" "$body" "$resp" "$curl_err"
				return 1
			fi
			ENROLLED_DEVICE_ID="$device_id"
			ENROLL_TOKEN="$token"
			ENROLL_TOKEN_UPDATED="$token_updated"
			ENROLL_DELIVERY="$delivery"
			unset token device_id token_updated delivery ok_msg
			rm -f "$cfg" "$body" "$resp" "$curl_err"
			record_pass "enrollment" "报名成功：deviceId=$ENROLLED_DEVICE_ID（token 不显示）"
			return 0
		fi

		err_msg="$(parse_error_message "$resp")"
		[[ -n "$err_msg" ]] || err_msg="（后端未返回 error 字段）"
		case "$code" in
			429|502|503|504)
				if [[ "$attempt" -lt "$ENROLL_MAX_ATTEMPTS" ]]; then
					warn "报名服务暂时不可用（HTTP $code：$err_msg）；使用同一装机码重试（第 $attempt/$ENROLL_MAX_ATTEMPTS 次）。"
					attempt=$((attempt + 1))
					[[ "$RETRY_DELAY" == "0" ]] || sleep "$RETRY_DELAY"
					continue
				fi
				record_fail "enrollment" "HTTP $code：$err_msg（已用同一码重试 $attempt 次）；未写入配置"
				;;
			401)
				record_fail "enrollment" "HTTP 401：装机码不存在或已过期（$err_msg）；未写入配置"
				;;
			409)
				record_fail "enrollment" "HTTP 409：装机码已被使用，或设备已有活跃订单/SN 绑定冲突（$err_msg）；未写入配置。若此前请求超时，旧码可能已核销，请管理员重新签发新码。"
				;;
			400|403|404|405)
				record_fail "enrollment" "HTTP $code：$err_msg；未写入配置"
				;;
			*)
				record_fail "enrollment" "HTTP $code：$err_msg；未写入配置"
				;;
		esac
		rm -f "$cfg" "$body" "$resp" "$curl_err"
		return 1
	done
}

# ---------- env 原子写 ----------
ENV_FILE=""
ENV_BACKUP=""

write_env_file() {
	local rent_dir="$HOME_DIR/.rent-agent" old="" tmp bak now
	local id="$ENROLLED_DEVICE_ID" tok="$ENROLL_TOKEN" base="$API_BASE" helper="${HELPER_DEST}"
	ENV_FILE="$rent_dir/rent-agent.env"
	mkdir -p "$rent_dir" || { record_fail "env" "无法创建 $rent_dir"; return 1; }
	chmod 700 "$rent_dir" 2>/dev/null || true
	now="$(date +%Y%m%d-%H%M%S 2>/dev/null || printf 'backup')"
	if [[ -f "$ENV_FILE" ]]; then
		bak="$ENV_FILE.bak-$now-$$"
		if ! cp -p "$ENV_FILE" "$bak"; then
			record_fail "env" "备份旧配置失败；未覆盖原 rent-agent.env"
			return 1
		fi
		chmod 600 "$bak" 2>/dev/null || true
		ENV_BACKUP="$bak"
		old="$ENV_FILE"
	fi
	tmp="$(mktemp "$rent_dir/.rent-agent.env.XXXXXX" 2>/dev/null)" || {
		record_fail "env" "无法创建 env 临时文件；未覆盖原配置"
		return 1
	}
	# 保留所有非受管设置/注释；丢弃旧受管 key（含旧 REMOTE_PROVIDER=uu），最后追加新块。
	{
		if [[ -n "$old" ]]; then
			awk '
				/^[[:space:]]*(export[[:space:]]+)?(RENT_DEVICE_ID|RENT_DEVICE_TOKEN|RENT_API_BASE|RUSTDESK_ADMIN_HELPER|REMOTE_PROVIDER)=/ { next }
				{ print }
			' "$old"
		fi
		printf '\n# --- CATHE 一键装机 managed block (v%s) ---\n' "$ONECLICK_VERSION"
		printf 'RENT_DEVICE_ID=%s\n' "$id"
		printf 'RENT_DEVICE_TOKEN=%s\n' "$tok"
		printf 'RENT_API_BASE=%s\n' "$base"
		printf 'RUSTDESK_ADMIN_HELPER=%s\n' "$helper"
	} > "$tmp"
	if [[ ! -s "$tmp" ]]; then
		rm -f "$tmp"
		record_fail "env" "生成新配置失败；未覆盖原配置"
		return 1
	fi
	chmod 600 "$tmp" || { rm -f "$tmp"; record_fail "env" "无法设置 env 权限；未覆盖原配置"; return 1; }
	if ! mv -f "$tmp" "$ENV_FILE"; then
		rm -f "$tmp"
		record_fail "env" "原子替换 rent-agent.env 失败；原配置保留"
		return 1
	fi
	# 只回读非敏感字段和设备号，不回显 token。
	local got_id got_mode got_helper env_mode_ok=0
	got_id="$(awk -F= '/^RENT_DEVICE_ID=/{print $2; exit}' "$ENV_FILE" 2>/dev/null || true)"
	got_mode="$(file_mode "$ENV_FILE")"
	got_helper="$(awk -F= '/^RUSTDESK_ADMIN_HELPER=/{print $2; exit}' "$ENV_FILE" 2>/dev/null || true)"
	if [[ "$got_mode" == "600" ]]; then
		env_mode_ok=1
	elif [[ "$WINDOWS_FS_TEST" == "1" && ( "$got_mode" == "644" || "$got_mode" == "666" ) ]]; then
		# Git Bash on NTFS 无法真实反映 chmod 600；仅测试允许。macOS/Linux 必须严格 600。
		env_mode_ok=1
	fi
	if [[ "$got_id" != "$id" || "$env_mode_ok" != "1" || "$got_helper" != "$helper" ]]; then
		record_fail "env" "写入后校验失败（mode=$got_mode）；请检查 $ENV_FILE"
		return 1
	fi
	if [[ -n "$ENV_BACKUP" ]]; then
		record_pass "env" "已原子写入 rent-agent.env(0600)，保留旧设置；备份：$ENV_BACKUP"
	else
		record_pass "env" "已原子写入 rent-agent.env(0600)，保留旧设置（原无 env）"
	fi
	return 0
}

# ---------- agent/reset 脚本 ----------
verify_agent_scripts() { # rent_file reset_file source_label
	local rf="$1" rs="$2" src="$3" actual
	if ! bash -n "$rf"; then
		err "$src rent-agent.sh 未通过 bash -n"
		return 1
	fi
	if ! bash -n "$rs"; then
		err "$src reset-macos.sh 未通过 bash -n"
		return 1
	fi
	if ! grep -q "^AGENT_VERSION=\"$RENT_AGENT_VERSION\"$" "$rf"; then
		err "$src rent-agent.sh 版本不是 v$RENT_AGENT_VERSION"
		return 1
	fi
	if ! grep -q "^RESET_SCRIPT_VERSION=\"$RESET_VERSION\"$" "$rf"; then
		err "$src rent-agent.sh 的 RESET_SCRIPT_VERSION 不是 $RESET_VERSION"
		return 1
	fi
	if ! grep -q "^RESET_VERSION=\"$RESET_VERSION\"$" "$rs"; then
		err "$src reset-macos.sh 的 RESET_VERSION 不是 $RESET_VERSION"
		return 1
	fi
	actual="$(sha256_file "$rf" 2>/dev/null || true)"
	if [[ "$actual" != "$RENT_AGENT_SHA256" ]]; then
		err "$src rent-agent.sh SHA-256 校验失败（期望 $RENT_AGENT_SHA256，实际 ${actual:-<无法计算>}）"
		return 1
	fi
	actual="$(sha256_file "$rs" 2>/dev/null || true)"
	if [[ "$actual" != "$RESET_SHA256" ]]; then
		err "$src reset-macos.sh SHA-256 校验失败（期望 $RESET_SHA256，实际 ${actual:-<无法计算>}）"
		return 1
	fi
	return 0
}

install_agent_scripts() {
	local rent_dir="$HOME_DIR/.rent-agent" rf rs src_label embedded_rf embedded_rs
	rf="$WORK_DIR/rent-agent.download.sh"
	rs="$WORK_DIR/reset-macos.download.sh"
	rm -f "$rf" "$rs"
	if [[ "$OFFLINE" == "1" ]]; then
		if ! embedded_rf="$(find_embedded_file rent-agent.sh)" || ! embedded_rs="$(find_embedded_file reset-macos.sh)"; then
			record_fail "agent_scripts" "离线模式找不到内嵌 rent-agent.sh / reset-macos.sh"
			return 1
		fi
		cp "$embedded_rf" "$rf" || { record_fail "agent_scripts" "无法读取内嵌 rent-agent.sh"; return 1; }
		cp "$embedded_rs" "$rs" || { record_fail "agent_scripts" "无法读取内嵌 reset-macos.sh"; return 1; }
		src_label="内嵌副本"
		if ! verify_agent_scripts "$rf" "$rs" "$src_label"; then
			record_fail "agent_scripts" "内嵌脚本校验失败；未替换现有脚本"
			return 1
		fi
	else
		src_label="在线下载"
		if ! curl -q -fsSL --connect-timeout 10 --max-time 60 --retry 2 --retry-delay 2 "$AGENT_BASE/rent-agent.sh" -o "$rf" 2>"$WORK_DIR/agent-curl.err"; then
			record_fail "agent_scripts" "下载 rent-agent.sh 失败；未替换现有脚本（可检查网络后重试，或使用 --offline 内嵌副本）"
			return 1
		fi
		if ! curl -q -fsSL --connect-timeout 10 --max-time 60 --retry 2 --retry-delay 2 "$AGENT_BASE/reset-macos.sh" -o "$rs" 2>"$WORK_DIR/agent-curl.err"; then
			record_fail "agent_scripts" "下载 reset-macos.sh 失败；未替换现有脚本"
			return 1
		fi
		if ! verify_agent_scripts "$rf" "$rs" "在线下载"; then
			record_fail "agent_scripts" "在线脚本校验失败；未替换现有脚本"
			return 1
		fi
	fi
	if ! atomic_install "$rf" "$rent_dir/rent-agent.sh" 0700; then
		record_fail "agent_scripts" "原子安装 rent-agent.sh 失败"
		return 1
	fi
	if ! atomic_install "$rs" "$rent_dir/reset-macos.sh" 0700; then
		record_fail "agent_scripts" "原子安装 reset-macos.sh 失败"
		return 1
	fi
	# 再次核对最终路径的权限与哈希，避免半套替换。
	local m1 m2 h1 h2 modes_ok=1
	m1="$(file_mode "$rent_dir/rent-agent.sh")"; m2="$(file_mode "$rent_dir/reset-macos.sh")"
	h1="$(sha256_file "$rent_dir/rent-agent.sh" 2>/dev/null || true)"
	h2="$(sha256_file "$rent_dir/reset-macos.sh" 2>/dev/null || true)"
	if [[ "$m1" != "700" || "$m2" != "700" ]]; then
		if [[ "$WINDOWS_FS_TEST" == "1" && ( "$m1" == "644" || "$m1" == "666" ) && ( "$m2" == "644" || "$m2" == "666" ) ]]; then
			modes_ok=1
		else
			modes_ok=0
		fi
	fi
	if [[ "$modes_ok" != "1" || "$h1" != "$RENT_AGENT_SHA256" || "$h2" != "$RESET_SHA256" ]]; then
		record_fail "agent_scripts" "安装后校验失败（mode=$m1/$m2）；请检查 ~/.rent-agent"
		return 1
	fi
	record_pass "agent_scripts" "rent-agent.sh v$RENT_AGENT_VERSION / reset-macos.sh ($RESET_VERSION) 已校验并原子安装（$src_label）"
	return 0
}

# ---------- RustDesk ----------
rustdesk_installed_version() {
	defaults read "$RUSTDESK_APP/Contents/Info" CFBundleShortVersionString 2>/dev/null | tr -d '\r\n' | head -n 1
}

wait_for_ipc() {
	local waited=0 limit="${CATHE_IPC_TIMEOUT:-30}"
	while [[ "$waited" -lt "$limit" ]]; do
		if [[ "$TEST_MODE" == "1" ]]; then
			[[ -e "$IPC_PATH" ]] && return 0
		else
			[[ -S "$IPC_PATH" ]] && return 0
		fi
		sleep 1
		waited=$((waited + 1))
	done
	[[ "$TEST_MODE" == "1" && -e "$IPC_PATH" ]] && return 0
	[[ -S "$IPC_PATH" ]]
}

install_rustdesk() {
	local dmg="$WORK_DIR/$RUSTDESK_FILE" mnt="$WORK_DIR/rustdesk-mount" stage="$WORK_DIR/rustdesk-stage/RustDesk.app" src_app installed_ver expected_sha
	mkdir -p "$mnt" "$(dirname "$stage")" || { record_fail "rustdesk" "无法创建临时目录"; return 1; }

	installed_ver="$(rustdesk_installed_version || true)"
	if [[ "$installed_ver" == "$RUSTDESK_VERSION" && -x "$RUSTDESK_APP/Contents/MacOS/rustdesk" ]]; then
		info "RustDesk $RUSTDESK_VERSION 已安装，跳过 DMG 下载/复制。"
		RUSTDESK_INSTALL_NOTE="已有 $RUSTDESK_VERSION，跳过复制"
	else
		if [[ -n "${CATHE_RUSTDESK_DMG:-}" ]]; then
			cp "${CATHE_RUSTDESK_DMG}" "$dmg" || { record_fail "rustdesk" "无法读取本地 CATHE_RUSTDESK_DMG"; return 1; }
			info "使用本地 RustDesk DMG：${CATHE_RUSTDESK_DMG}（仍会校验 SHA-256）"
		else
			info "下载官方 RustDesk $RUSTDESK_VERSION arm64 DMG（约 30 MB）…"
			if ! curl -q -fL --connect-timeout 15 --max-time 300 --retry 2 --retry-delay 2 "$RUSTDESK_URL" -o "$dmg" 2>"$WORK_DIR/rustdesk-curl.err"; then
				record_fail "rustdesk" "下载 RustDesk DMG 失败；未安装/替换应用"
				return 1
			fi
		fi
		if ! verify_sha256 "$dmg" "$RUSTDESK_SHA256" "RustDesk $RUSTDESK_VERSION DMG"; then
			rm -f "$dmg"
			record_fail "rustdesk" "RustDesk DMG 哈希校验失败；拒绝安装"
			return 1
		fi
		MOUNT_DIR="$mnt"
		if ! hdiutil attach -nobrowse -readonly -mountpoint "$mnt" "$dmg" >"$WORK_DIR/hdiutil.out" 2>"$WORK_DIR/hdiutil.err"; then
			record_fail "rustdesk" "挂载 RustDesk DMG 失败；未安装"
			return 1
		fi
		MOUNTED=1
		src_app="$mnt/RustDesk.app"
		if [[ ! -d "$src_app" ]]; then
			# DMG 布局偶有差异，兜底查找一层；只接受唯一 RustDesk.app。
			src_app="$(find "$mnt" -maxdepth 2 -type d -name 'RustDesk.app' 2>/dev/null | head -n 1)"
		fi
		if [[ -z "$src_app" || ! -d "$src_app" ]]; then
			record_fail "rustdesk" "DMG 内找不到 RustDesk.app；未安装"
			return 1
		fi
		if ! ditto "$src_app" "$stage"; then
			record_fail "rustdesk" "复制 RustDesk.app 到暂存目录失败；未安装"
			return 1
		fi
		# 替换前尽量让正在运行的旧版退出；失败不阻塞（新版本会由 LaunchServices 重新拉起）。
		osascript -e 'tell application "RustDesk" to quit' >/dev/null 2>&1 || true
		mkdir -p "$(dirname "$RUSTDESK_APP")" 2>/dev/null || true
		if ! sudo rm -rf "$RUSTDESK_APP" || ! sudo ditto "$stage" "$RUSTDESK_APP"; then
			record_fail "rustdesk" "安装 RustDesk.app 到 $RUSTDESK_APP 失败"
			return 1
		fi
		if ! sudo chown -R root:wheel "$RUSTDESK_APP" 2>/dev/null; then
			# 部分管理员环境允许写 /Applications 但不允许 chown；不把 chown 失败当作安装失败。
			warn "未能将 $RUSTDESK_APP 属主设为 root:wheel（不影响运行时可继续尝试启动）。"
		fi
		RUSTDESK_INSTALL_NOTE="已安装官方 $RUSTDESK_VERSION（DMG SHA-256 已校验）"
	fi

	# 尝试启动并等待 RustDesk IPC socket。
	if ! open -a "$RUSTDESK_APP" >/dev/null 2>&1; then
		open -b com.rustdesk.rustdesk >/dev/null 2>&1 || true
	fi
	if ! wait_for_ipc; then
		record_fail "rustdesk" "$RUSTDESK_INSTALL_NOTE，但启动后未发现 IPC：$IPC_PATH（请确认已打开 RustDesk 并授予必要权限）"
		return 1
	fi
	record_pass "rustdesk" "$RUSTDESK_INSTALL_NOTE；已启动并检测到 IPC：$IPC_PATH"
	return 0
}

# ---------- root helper ----------
helper_install() {
	local src dest new actual owner_mode
	if ! src="$(find_embedded_file rustdesk-password-helper)"; then
		record_fail "helper" "App 内缺少 rustdesk-password-helper；未安装"
		return 1
	fi
	if ! verify_sha256 "$src" "$HELPER_SHA256" "rustdesk-password-helper"; then
		record_fail "helper" "helper 哈希校验失败；拒绝安装"
		return 1
	fi
	dest="$HELPER_DEST"
	new="${dest}.new"
	if ! sudo install -d -o root -g wheel -m 0755 "$(dirname "$dest")"; then
		record_fail "helper" "无法创建 $(dirname "$dest")（需要管理员授权）"
		return 1
	fi
	if ! sudo install -o root -g wheel -m 4755 "$src" "$new"; then
		record_fail "helper" "安装 helper 到 $new 失败"
		return 1
	fi
	sudo chown root:wheel "$new" 2>/dev/null || true
	sudo chmod 4755 "$new" 2>/dev/null || true
	if ! sudo mv -f "$new" "$dest"; then
		sudo rm -f "$new" 2>/dev/null || true
		record_fail "helper" "原子替换 helper 到 $dest 失败"
		return 1
	fi
	if [[ "$TEST_MODE" == "1" ]]; then
		# 在 Git Bash/Linux 模拟环境里 setuid/属主位不可验证；命令参数由测试断言。
		if [[ ! -x "$dest" ]]; then
			record_fail "helper" "helper 安装后不可执行：$dest"
			return 1
		fi
	else
		owner_mode="$(sudo stat -f '%Su:%Sg:%Sp' "$dest" 2>/dev/null || true)"
		if [[ "$owner_mode" != "root:wheel:-rwsr-xr-x" ]]; then
			record_fail "helper" "helper 属主/权限校验失败（$owner_mode，期望 root:wheel:-rwsr-xr-x）"
			return 1
		fi
	fi

	# 普通用户自检：pipe 随机 12 位小写 hex，stdout 必须恰好 Done!；不记录密码。
	local pw out attempt=1 max="${CATHE_HELPER_TEST_ATTEMPTS:-3}" test_ok=0
	if ! command -v openssl >/dev/null 2>&1; then
		record_fail "helper" "helper 已安装，但缺少 openssl，无法做随机密码自检"
		return 1
	fi
	while [[ "$attempt" -le "$max" ]]; do
		pw="$(openssl rand -hex 6 2>/dev/null | tr -d '\r\n' | tr '[:upper:]' '[:lower:]')"
		if [[ ! "$pw" =~ ^[0-9a-f]{12}$ ]]; then
			record_fail "helper" "helper 已安装，但无法生成合法随机密码做自检"
			return 1
		fi
		out="$(printf '%s\n' "$pw" | "$dest" 2>/dev/null)" || out="__HELPER_EXIT_NONZERO__"
		unset pw
		if [[ "$out" == "Done!" ]]; then
			test_ok=1
			break
		fi
		if [[ "$attempt" -lt "$max" ]]; then
			sleep 1
		fi
		attempt=$((attempt + 1))
	done
	if [[ "$test_ok" != "1" ]]; then
		local shown
		shown="$(printf '%s' "${out:-}" | cut -c1-120)"
		if [[ "$shown" == "__HELPER_EXIT_NONZERO__" ]]; then shown="exit non-zero"; fi
		record_fail "helper" "helper 已安装，但普通用户自检未输出恰好 Done!（实际：${shown:-<空>}）；请确认 RustDesk 空闲/新机且已启动"
		return 1
	fi
	record_pass "helper" "root:wheel 4755 helper 已安装到 $dest；普通用户 pipe 随机密码自检输出 Done!"
	return 0
}

# ---------- UU Remote（只读检测，不伪造自动登录） ----------
check_uu() {
	local cli="" app="${CATHE_UU_APP:-/Applications/UURemote.app}" cand out rc code assist
	for cand in "${CATHE_UU_CLI:-}" "$app/Contents/Helpers/uuyc-cli" "/usr/local/bin/uuyc-cli" "/Applications/UU远程.app/Contents/Resources/bin/uuyc-cli" "/Applications/NetEaseUU.app/Contents/Resources/bin/uuyc-cli" "/Applications/UU.app/Contents/Resources/bin/uuyc-cli"; do
		if [[ -n "$cand" && -x "$cand" ]]; then cli="$cand"; break; fi
	done
	if [[ ! -d "$app" && -z "$cli" ]]; then
		record_manual "uu_remote" "未检测到 UURemote.app/uuyc-cli。官方安装包与本机图形界面登录无法无交互完成，请人工安装并登录 UU Remote（https://uuyc.163.com/download/）；不会绕过验证码/2FA。"
		return 0
	fi
	if [[ -z "$cli" ]]; then
		record_manual "uu_remote" "已检测到 UU Remote 应用，但找不到 uuyc-cli。请打开 UU Remote 并在本机界面完成/确认登录；脚本不会绕过验证码/2FA。"
		return 0
	fi
	# 只读：与 rent-agent --uu-check 同一命令。不抓 key、不读 keychain、不调用 reset-code。
	out="$WORK_DIR/uu-check.json"
	if ! "$cli" assist id --json >"$out" 2>/dev/null; then
		record_manual "uu_remote" "已检测到 UU Remote，但 assist id 失败（未登录/未授权/服务未就绪）。请在本机界面手动完成登录（含验证码/2FA）后重试；脚本不会绕过验证码/2FA。"
		return 0
	fi
	code="$("$JQ_BIN" -r '.code // empty' "$out" 2>/dev/null || true)"
	assist="$("$JQ_BIN" -r '.data.assistId // empty' "$out" 2>/dev/null || true)"
	if [[ "$code" == "0" && -n "$assist" ]]; then
		unset assist
		record_pass "uu_remote" "UU Remote 已安装，且 assist id 只读检查成功（登录态可用；未打印协助 ID）"
	else
		record_manual "uu_remote" "已检测到 UU Remote，但未取得可用登录态（assist id 为空/异常）。请在本机界面手动登录；不会绕过验证码/2FA。"
	fi
	return 0
}

# ---------- LaunchAgent ----------
xml_escape() {
	printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}
sed_repl_escape() {
	printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'
}

render_launch_agent() { # output_file
	local out="$1" template tmp home_xml home_repl user_xml user_repl new_path path_repl
	template="$(find_embedded_file com.cathe.rentagent.plist)" || return 1
	if ! grep -q '<string>com.cathe.rentagent</string>' "$template" || ! grep -q 'REPLACE_ME' "$template"; then
		err "LaunchAgent 模板缺少固定 label 或 REPLACE_ME 占位符"
		return 1
	fi
	home_xml="$(xml_escape "$HOME_DIR")"; home_repl="$(sed_repl_escape "$home_xml")"
	user_xml="$(xml_escape "$USER_NAME")"; user_repl="$(sed_repl_escape "$user_xml")"
	new_path="$HOME_DIR/.rent-agent/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
	path_repl="$(sed_repl_escape "$new_path")"
	tmp="$WORK_DIR/com.cathe.rentagent.rendered.plist"

	# 先渲染 /Users/REPLACE_ME → 实际 HOME，再兜底剩余的 REPLACE_ME → 用户名。
	sed -e "s|/Users/REPLACE_ME|$home_repl|g" -e "s|REPLACE_ME|$user_repl|g" "$template" > "$tmp" || return 1
	if ! grep -q '<string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>' "$tmp"; then
		err "LaunchAgent 模板 PATH 与预期不一致，无法安全注入随包 jq 路径"
		return 1
	fi
	sed "s|<string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>|<string>$path_repl</string>|" "$tmp" > "$out" || return 1
	if ! grep -Fq "<string>$home_xml/.rent-agent/rent-agent.sh</string>" "$out"; then
		err "渲染后的 LaunchAgent 未指向当前 HOME 的 rent-agent.sh"
		return 1
	fi
	if command -v plutil >/dev/null 2>&1; then
		if ! plutil -lint "$out" >/dev/null 2>&1; then
			err "plutil -lint 校验 LaunchAgent 失败"
			return 1
		fi
	fi
	return 0
}

install_launch_agent() {
	local rent_dir="$HOME_DIR/.rent-agent" agents_dir="$LAUNCH_AGENTS_DIR" rendered="$WORK_DIR/com.cathe.rentagent.plist" target="$LAUNCH_AGENTS_DIR/com.cathe.rentagent.plist" domain="gui/$CURRENT_UID" label="com.cathe.rentagent" uid
	uid="$CURRENT_UID"
	if ! render_launch_agent "$rendered"; then
		record_fail "launch_agent" "生成/校验 LaunchAgent 失败；未改动现有服务"
		return 1
	fi
	if ! mkdir -p "$agents_dir" "$rent_dir"; then
		record_fail "launch_agent" "无法创建 LaunchAgents 目录：$agents_dir"
		return 1
	fi
	chmod 755 "$agents_dir" 2>/dev/null || true
	chmod 700 "$rent_dir" 2>/dev/null || true
	# ~/.rent-agent/ 留一份模板；真正注册的是 ~/Library/LaunchAgents/。
	if ! atomic_install "$rendered" "$rent_dir/com.cathe.rentagent.plist" 0644; then
		record_fail "launch_agent" "写入模板副本失败"
		return 1
	fi
	if ! atomic_install "$rendered" "$target" 0644; then
		record_fail "launch_agent" "写入 $target 失败"
		return 1
	fi
	# 只重载服务，不重启机器。重装时先 bootout 再 bootstrap。
	launchctl bootout "$domain" "$target" >/dev/null 2>&1 || true
	launchctl enable "$domain/$label" >/dev/null 2>&1 || true
	if ! launchctl bootstrap "$domain" "$target" >/dev/null 2>&1; then
		record_fail "launch_agent" "launchctl bootstrap 失败（label=$label）；plist 已写入 $target"
		return 1
	fi
	launchctl kickstart -k "$domain/$label" >/dev/null 2>&1 || true
	if ! launchctl print "$domain/$label" >/dev/null 2>&1; then
		record_fail "launch_agent" "launchctl print 未找到 $label；服务可能未加载"
		return 1
	fi
	record_pass "launch_agent" "已安装并重载固定服务 $label（plist：$target；未重启机器）"
	return 0
}

# ---------- TCC 只读探测 ----------
check_tcc() {
	local p blocked=0 readable=0 missing=0 fda_state db db_state="unreadable" entries=""
	local tcc_dir="$HOME_DIR/Library/Application Support/com.apple.TCC"
	for p in "$HOME_DIR/Library/Safari" "$HOME_DIR/Library/Mail" "$HOME_DIR/Library/Messages" "$tcc_dir"; do
		if [[ -e "$p" ]]; then
			if ls "$p" >/dev/null 2>&1; then readable=$((readable + 1)); else blocked=$((blocked + 1)); fi
		else
			missing=$((missing + 1))
		fi
	done
	if [[ "$blocked" -gt 0 ]]; then fda_state="blocked"; elif [[ "$readable" -gt 0 ]]; then fda_state="readable_not_proof"; else fda_state="inconclusive"; fi

	db="$tcc_dir/TCC.db"
	if command -v sqlite3 >/dev/null 2>&1; then
		if [[ -r "$db" ]]; then
			entries="$(sqlite3 "$db" "SELECT service || '=' || client || ':' || auth_value FROM access WHERE service IN ('kTCCServiceScreenCapture','kTCCServiceAccessibility','kTCCServiceSystemPolicyAllFiles') AND (lower(client) LIKE '%rustdesk%' OR lower(client) LIKE '%uuremote%' OR lower(client) LIKE '%netease%' OR client LIKE '%Terminal%' OR client LIKE '%iTerm%') ORDER BY service, client;" 2>/dev/null)" && db_state="queried" || db_state="query_failed"
		else
			db_state="unreadable"
		fi
	else
		db_state="sqlite3_missing"
	fi
	if [[ -n "$entries" ]]; then
		entries="$(printf '%s' "$entries" | tr '\n\t' '  ' | cut -c1-220)"
	else
		entries="none_matched"
	fi
	# 不自动授权，也不把 ls 可读当作 TCC 已授权证明。
	record_manual "tcc" "FDA 只读探测=$fda_state (readable=$readable blocked=$blocked missing=$missing)；TCC.db=$db_state ($entries)。需人工在系统设置授予 FDA/ScreenCapture/Accessibility 并确认。"
	return 0
}

# ---------- 管理员初始密码 ----------
handle_admin_password() {
	local ans rc
	if [[ "$NEW_MACHINE" != "1" ]]; then
		record_manual "admin_password" "默认不自动改管理员密码。按需求将本机管理员初始密码设为 123456 属新机人工步骤：请在确认是全新 Mac 后，用 --new-machine 交互调用官方 sysadminctl，或在系统设置手动修改并自行核对；服务器已保存密文，安装器不回传密文。"
		return 0
	fi
	if [[ ! -t 0 || ! -t 1 ]]; then
		record_manual "admin_password" "已指定 --new-machine，但当前不是交互终端；未调用 sysadminctl。请在 Terminal 中运行或人工设置管理员初始密码为 123456。"
		return 0
	fi
	printf '\n%s管理员初始密码（新机模式）%s\n' "$C_BOLD" "$C_RESET"
	say "  将调用 macOS 官方 /usr/sbin/sysadminctl（-newPassword -）为当前管理员账号 $USER_NAME 设置初始密码。"
	say "  系统会直接向终端询问密码；请按需求输入 123456 并按提示确认。"
	say "  本脚本不读取、不记录、不向服务器发送该密码；- 方式不把密码放进 argv/命令历史。"
	say "  执行后仍需你自行验证 sudo/登录；本脚本不会把此步宣称为已自动核验。"
	read -r -p "确认这台是全新 Mac 并现在调用 sysadminctl？[y/N] " ans || ans=""
	case "$ans" in
		y|Y|yes|YES)
			if sudo /usr/sbin/sysadminctl -resetPasswordFor "$USER_NAME" -newPassword -; then
				record_manual "admin_password" "已交互调用官方 sysadminctl（密码由操作者在系统提示中输入，未记录）；值是否为 123456 未自动核验，请用新密码验证 sudo/登录。"
			else
				rc=$?
				record_manual "admin_password" "sysadminctl 交互调用失败（exit $rc）；未修改或未确认成功，请人工在系统设置设置初始密码 123456。"
			fi
			;;
		*)
			record_manual "admin_password" "已取消 sysadminctl；请人工设置管理员初始密码为 123456 并自行验证。"
			;;
	esac
	return 0
}

# ---------- 主流程 ----------
# Terminal-launched copies have reached this line without the top-level value;
# re-assert it here so strict mode cannot stop the installer before preflight.
ONECLICK_VERSION="${ONECLICK_VERSION:-0.1.1}"
section "CATHE 一键装机 $ONECLICK_VERSION（macOS arm64）"
say "仅执行报名、agent/RustDesk/helper/LaunchAgent 安装；不执行 reset/wipe、不触发交付/换码、不重启机器。"
say "提示：请把一次性装机码当作密码；输入时不回显、不写 shell 历史。"
say ""

if ! preflight; then
	print_summary
	exit 3
fi
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cathe-oneclick.XXXXXX" 2>/dev/null)" || {
	err "无法创建 0700 临时目录；已中止。"
	record_fail "tempdir" "无法创建临时目录"
	print_summary
	exit 3
}
chmod 700 "$WORK_DIR" 2>/dev/null || true
section "1) 读取本机硬件序列号"
if ! read_hardware_identity; then
	record_fail "hardware" "无法读取硬件序列号"
	print_summary
	exit 3
fi
say "  IOPlatformSerialNumber : $SERIAL"
if [[ "$SERIAL_NORMALIZED" != "$SERIAL" ]]; then
	say "  服务端将按规则规范化  : $SERIAL_NORMALIZED（最终以服务端为准；发送原始 SN）"
else
	say "  服务端规范化结果预览  : $SERIAL_NORMALIZED（最终以服务端为准）"
fi
[[ -n "$MODEL" ]] && say "  机型                    : $MODEL"
[[ -n "$HW_UUID" ]] && say "  硬件 UUID               : $HW_UUID（报名只上传哈希）"

if [[ "$ASSUME_YES" == "1" ]]; then
	say "  已通过 --yes / CATHE_ASSUME_YES=1 确认本机序列号（开发/自动化）。"
else
	if [[ ! -t 0 ]]; then
		err "当前不是交互终端，无法确认本机序列号；请在 Terminal 中运行，或开发/自动化使用 --yes。"
		record_fail "confirm" "非交互环境未确认序列号"
		print_summary
		exit 3
	fi
	read -r -p "确认这是要装机的 Mac（SN 如上）？[y/N] " ans || ans=""
	case "$ans" in
		y|Y|yes|YES) ;;
		*) err "用户取消。"; record_status "confirm" "aborted" "用户未确认序列号"; print_summary; exit 3 ;;
	esac
fi

# 先准备 jq 与管理员授权，再做任何会消耗装机码的请求。
if ! ensure_jq; then
	print_summary
	exit 3
fi

section "2) 管理员授权"
if ! sudo -v; then
	err "未取得管理员授权（sudo -v 失败）；已中止，未发送报名请求。"
	record_fail "admin_auth" "sudo -v 失败；未报名"
	print_summary
	exit 3
fi
record_pass "admin_auth" "已通过 sudo -v 取得管理员授权（用于安装 helper/RustDesk）"

section "3) 读取一次性装机码"
if [[ -n "${CATHE_ENROLL_CODE:-}" ]]; then
	ENROLL_CODE="$CATHE_ENROLL_CODE"
	unset CATHE_ENROLL_CODE
	say "  开发模式：已从环境变量 CATHE_ENROLL_CODE 读取装机码（不显示、不写日志）。"
else
	if [[ ! -t 0 ]]; then
		err "当前不是交互终端，无法隐藏读取装机码；请用 Terminal 运行，或开发/自动化设置 CATHE_ENROLL_CODE。"
		record_fail "enrollment" "非交互环境未提供 CATHE_ENROLL_CODE"
		print_summary
		exit 3
	fi
	printf '请输入管理员签发的一次性装机码（输入不回显）：' >&2
	IFS= read -rs ENROLL_CODE || ENROLL_CODE=""
	printf '\n' >&2
fi
ENROLL_CODE="$(printf '%s' "$ENROLL_CODE" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
if [[ ! "$ENROLL_CODE" =~ ^enr_[0-9a-fA-F]{64}$ ]]; then
	ENROLL_CODE=""
	err "装机码格式无效（应为 enr_ 后 64 位十六进制）；未发送请求，未写入配置。"
	record_fail "enrollment" "装机码格式无效；未发送请求"
	print_summary
	exit 3
fi

section "4) 向 $API_BASE 报名（header/body 不进 argv、不写日志）"
if ! enroll_device; then
	ENROLL_CODE=""
	print_summary
	exit 4
fi
ENROLL_CODE=""
say "  deviceId: $ENROLLED_DEVICE_ID；tokenUpdated=$ENROLL_TOKEN_UPDATED；credentialDelivery=$ENROLL_DELIVERY"
say "  设备 token 已收到但不会显示；接下来才原子写入 env。"

# 报名已成功，旧 token 在服务端可能已轮换；立即备份并原子落盘新 env。
if ! write_env_file; then
	unset ENROLL_TOKEN
	print_summary
	exit 2
fi
unset ENROLL_TOKEN

section "5) 安装/更新 rent-agent.sh 与 reset-macos.sh"
SCRIPTS_OK=0
if install_agent_scripts; then SCRIPTS_OK=1; fi

section "6) 安装官方 RustDesk $RUSTDESK_VERSION 并验证 IPC"
RUSTDESK_OK=0
if install_rustdesk; then RUSTDESK_OK=1; fi

section "7) 安装 root helper 并自检"
HELPER_OK=0
if helper_install; then HELPER_OK=1; fi

section "8) UU Remote 检测（只读；不绕过验证码/2FA）"
check_uu

section "9) 安装/重载 LaunchAgent"
if [[ "$SCRIPTS_OK" != "1" ]]; then
	record_fail "launch_agent" "agent/reset 脚本未成功安装，未加载 LaunchAgent"
elif install_launch_agent; then
	:
else
	:
fi

section "10) TCC 权限只读探测（不静默授权）"
check_tcc

section "11) 管理员初始密码（不自动宣称完成）"
handle_admin_password

print_summary
if [[ "$FAIL_COUNT" -gt 0 ]]; then
	exit 2
fi
exit 0
