#!/bin/bash
# install-ai-tools.sh —— 检测并补装 DSH / Codex / Claude（CLI + 桌面应用）
#
# 设计目标：
#   · 只补缺失项：已经在常见位置且 --version 可运行的 CLI、已存在的 .app 不重复下载/覆盖。
#   · CLI 装到当前用户的 ~/.local/bin（不用 sudo）；DSH CLI 使用脚本自带的私有 Node，
#     不依赖也不改动系统 Node。
#   · 桌面应用装到 /Applications（当前账户可写时）或 ~/Applications；只从官方 HTTPS 下载完整
#     安装包（DMG），挂载后先 codesign 校验并核对开发者 Team ID，再复制安装。
#   · 不读取 ~/.rent-agent/rent-agent.env，不写 API key / 登录态 / 租客凭据；安装器拿不到
#     设备 token。失败只把脱敏后的末尾日志写到 ~/.rent-agent/ai-tools-last-failure.log。
#   · 与 rent-agent.sh 心跳完全独立：由单独的 LaunchAgent（com.cathe.rentagent.tools）
#     每小时/登录时运行，下载再慢也不会阻塞每 5 分钟一次的心跳。
#
# 用法：
#   ./install-ai-tools.sh             # 只检查，不安装（= --check）
#   ./install-ai-tools.sh --check     # 只检查：列出已装/缺失/不支持；有缺失或不支持退出 10
#   ./install-ai-tools.sh --apply     # 安装缺失的 CLI 和桌面应用
#   ./install-ai-tools.sh --apply --quiet       # 给 LaunchAgent 用（只保留警告/错误）
#   ./install-ai-tools.sh --apply --cli-only    # 只装 CLI
#   ./install-ai-tools.sh --apply --desktop-only
#   ./install-ai-tools.sh --offline --apply     # 离线安装；默认找脚本同目录 payload/
#   ./install-ai-tools.sh --offline --check --bundle /path/to/payload
#
# 离线模式（--offline / --bundle）：
#   · 不调用 curl；只从 payload 读取 Node、npm 离线缓存和桌面 DMG；npm 用 --offline --
#     ignore-scripts（不执行第三方生命周期脚本），因此安装阶段不主动联网。
#   · payload 必须带 manifest.env 与 SHA256SUMS；启动时先校验整个 payload 的 SHA-256。
#   · CLI 用 payload 的 npm 缓存离线安装（--offline --cache --registry ...）；桌面端用 payload/desktop/ 的 DMG。
#   · 离线包由 scripts/rent-agent/build-ai-tools-offline.ps1 构建（Windows 双击 .cmd 即可）。
#
# 可选环境变量（一般不用设置）：
#   AI_TOOLS_PREFIX        默认 $HOME/.local（CLI 装到 $PREFIX/bin）
#   AI_TOOLS_APPS_DIR      默认 /Applications（当前账户可写时）或 $HOME/Applications
#   AI_TOOLS_STATE_DIR     默认 $HOME/.rent-agent（锁、缓存、最后一次失败诊断）
#   AI_TOOLS_CACHE_DIR     默认 $STATE_DIR/ai-tools-cache
#   AI_TOOLS_LOCK_DIR      默认 $STATE_DIR/ai-tools.lock
#   AI_TOOLS_NODE_VERSION  默认 24.24.0（DSH CLI 需要 Node ^24.22.3 || >=26.13.1）
#   AI_TOOLS_DSH_VERSION   默认 0.3.0-rc.2
#   AI_TOOLS_CODEX_CLI_VERSION / AI_TOOLS_CLAUDE_CLI_VERSION
#                          离线模式 CLI 的 npm 包版本；由离线包 manifest.env 覆盖
#   AI_TOOLS_NPM_REGISTRY  离线 npm 缓存对应的 registry，默认 https://registry.npmjs.org
#                          必须与构建器生成缓存时的 registry 一致；由 manifest.env 覆盖
#   AI_TOOLS_OFFLINE=1 / AI_TOOLS_BUNDLE_DIR=... 等价于 --offline / --bundle
#   AI_TOOLS_CODEX_VERSION 默认 latest（传给官方安装器的 CODEX_RELEASE）
#   AI_TOOLS_CLAUDE_TARGET 默认空（官方安装器默认 latest；不要用 stable，避免重复下载）
#   AI_TOOLS_DSH_DESKTOP_URL / AI_TOOLS_CODEX_DESKTOP_URL / AI_TOOLS_CLAUDE_DESKTOP_URL
#                          覆盖下载地址（必须 https；仍要求官方 Team ID 签名）
#   AI_TOOLS_DOWNLOAD_TIMEOUT 单个大文件下载超时秒数，默认 1800
#   AI_TOOLS_SKIP_PROFILE=1  不改 shell 的 PATH 配置（测试/手工管理 PATH 时用）
#   AI_TOOLS_KEEP_CACHE=1    安装成功后保留缓存的安装包
#   AI_TOOLS_SKIP_SYSTEM_PATHS=1 / AI_TOOLS_SYSTEM_APPS_DIR=...
#                          测试/隔离用：不查系统 CLI 位置与 /Applications
#   AI_TOOLS_ALLOW_ROOT=1    允许 root 运行（默认拒绝；只在测试/容器里用）
#
# 代理：脚本不读取也不改写代理设置；如果环境里有 HTTPS_PROXY / ALL_PROXY，curl、npm 和
# 官方安装器会自行继承。不要把带账号密码的代理地址写进仓库或日志。
#
# 退出码：0 = 已完成（apply）或全部已装/已支持（check）；10 = check 发现缺失或不支持的桌面端；
#         1 = 安装失败；3 = 环境/用法错误。

set -uo pipefail
umask 077

MODE="check"
QUIET=0
CLI_ONLY=0
DESKTOP_ONLY=0
OFFLINE="${AI_TOOLS_OFFLINE:-0}"
BUNDLE_DIR="${AI_TOOLS_BUNDLE_DIR:-}"
AI_TOOLS_ALLOW_ROOT="${AI_TOOLS_ALLOW_ROOT:-0}"

while [ "$#" -gt 0 ]; do
	case "$1" in
		--check) MODE="check"; shift ;;
		--apply) MODE="apply"; shift ;;
		--quiet) QUIET=1; shift ;;
		--cli-only) CLI_ONLY=1; shift ;;
		--desktop-only) DESKTOP_ONLY=1; shift ;;
		--offline) OFFLINE=1; shift ;;
		--bundle)
			[ "$#" -ge 2 ] || { printf '--bundle 需要一个 payload 目录。\n' >&2; exit 3; }
			OFFLINE=1
			BUNDLE_DIR="$2"
			shift 2
			;;
		--help|-h)
			awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
			exit 0
			;;
		*) printf '未知参数：%s（用 --help 查看用法）\n' "$1" >&2; exit 3 ;;
	esac
done

if [ "$CLI_ONLY" = 1 ] && [ "$DESKTOP_ONLY" = 1 ]; then
	printf '不能同时指定 --cli-only 和 --desktop-only。\n' >&2
	exit 3
fi

PREFIX="${AI_TOOLS_PREFIX:-$HOME/.local}"
BIN_DIR="$PREFIX/bin"
SHARE_DIR="$PREFIX/share/rent-agent-ai-tools"
NODE_DIR="$SHARE_DIR/node"
NODE_VERSION="${AI_TOOLS_NODE_VERSION:-24.24.0}"
DSH_VERSION="${AI_TOOLS_DSH_VERSION:-0.3.0-rc.2}"
CODEX_VERSION="${AI_TOOLS_CODEX_VERSION:-latest}"
CODEX_CLI_VERSION="${AI_TOOLS_CODEX_CLI_VERSION:-0.177.4}"
CLAUDE_CLI_VERSION="${AI_TOOLS_CLAUDE_CLI_VERSION:-2.1.347}"
# 离线 npm 缓存按 registry URL 建 key；构建器与 Mac 端必须使用同一个 registry。
NPM_REGISTRY="${AI_TOOLS_NPM_REGISTRY:-https://registry.npmjs.org}"
CLAUDE_TARGET="${AI_TOOLS_CLAUDE_TARGET:-}"
STATE_DIR="${AI_TOOLS_STATE_DIR:-$HOME/.rent-agent}"
CACHE_DIR="${AI_TOOLS_CACHE_DIR:-$STATE_DIR/ai-tools-cache}"
OFFLINE_NPM_CACHE_DIR="$STATE_DIR/npm-cache"
LOCK_DIR="${AI_TOOLS_LOCK_DIR:-$STATE_DIR/ai-tools.lock}"
KEEP_CACHE="${AI_TOOLS_KEEP_CACHE:-0}"
SKIP_SYSTEM_PATHS="${AI_TOOLS_SKIP_SYSTEM_PATHS:-0}"
SYSTEM_APPS_DIR="${AI_TOOLS_SYSTEM_APPS_DIR:-/Applications}"

# 离线包：默认找脚本同目录的 payload/；--bundle 指定时以指定目录为准。
SCRIPT_DIR="$(cd "$(dirname "$0")" 2>/dev/null && pwd || true)"
if [ "$OFFLINE" = 1 ] && [ -z "$BUNDLE_DIR" ] && [ -d "$SCRIPT_DIR/payload" ]; then
	BUNDLE_DIR="$SCRIPT_DIR/payload"
fi
if [ "$OFFLINE" = 1 ] && [ -n "$BUNDLE_DIR" ]; then
	if ! BUNDLE_DIR="$(cd "$BUNDLE_DIR" 2>/dev/null && pwd)"; then
		BUNDLE_DIR=""
	fi
fi
BUNDLE_FORMAT=""
BUNDLE_ARCH=""
BUNDLE_NODE_VERSION=""
BUNDLE_DSH_VERSION=""
BUNDLE_CODEX_CLI_VERSION=""
BUNDLE_CLAUDE_CLI_VERSION=""
BUNDLE_HAS_DSH_DESKTOP="0"
BUNDLE_NPM_REGISTRY=""
BUNDLE_ID=""

# 不把设备 token / 自动登录密码传给任何安装器。
unset RENT_DEVICE_TOKEN RESET_TARGET_PASSWORD 2>/dev/null || true

PLATFORM="${AI_TOOLS_PLATFORM:-$(uname -s 2>/dev/null || printf 'unknown')}"
ARCH_RAW="${AI_TOOLS_ARCH:-$(uname -m 2>/dev/null || printf 'unknown')}"
if [ "$PLATFORM" = "Darwin" ] && [ -z "${AI_TOOLS_ARCH:-}" ] && [ "$ARCH_RAW" = "x86_64" ]; then
	if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = "1" ]; then
		ARCH_RAW="arm64"
	fi
fi
case "$ARCH_RAW" in
	arm64|aarch64) ARCH="arm64" ;;
	x86_64|amd64) ARCH="x86_64" ;;
	*) ARCH="$ARCH_RAW" ;;
esac

if [ -n "${AI_TOOLS_APPS_DIR:-}" ]; then
	APPS_DIR="$AI_TOOLS_APPS_DIR"
elif [ "$SKIP_SYSTEM_PATHS" != 1 ] && [ "$PLATFORM" = "Darwin" ] && [ -d "$SYSTEM_APPS_DIR" ] && [ -w "$SYSTEM_APPS_DIR" ]; then
	APPS_DIR="$SYSTEM_APPS_DIR"
else
	APPS_DIR="$HOME/Applications"
fi

export PATH="$BIN_DIR:$NODE_DIR/bin:$PATH"

# curl 只允许 HTTPS，重定向也不许降级到 HTTP。
CURL_TLS=(--proto '=https' --proto-redir '=https')

WORK_DIR=""
LOCK_HELD=0
LOCK_BUSY=0
MOUNT_DIR=""
MISSING=0
FAILED=0
UNAVAILABLE=0

log() {
	[ "$QUIET" = 1 ] && return 0
	printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"
}

warn() {
	printf '[%s] 警告：%s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >&2
}

err() {
	printf '[%s] 错误：%s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >&2
}

require_https() {
	case "$1" in
		https://*) return 0 ;;
		*) warn "拒绝非 HTTPS 下载地址（只接受官方 HTTPS）"; return 1 ;;
	esac
}

read_bundle_manifest() {
	local key value
	while IFS='=' read -r key value; do
		key="${key%$'\r'}"
		value="${value%$'\r'}"
		case "$key" in
			FORMAT) BUNDLE_FORMAT="$value" ;;
			ARCH) BUNDLE_ARCH="$value" ;;
			NODE_VERSION) BUNDLE_NODE_VERSION="$value" ;;
			DSH_VERSION) BUNDLE_DSH_VERSION="$value" ;;
			CODEX_CLI_VERSION) BUNDLE_CODEX_CLI_VERSION="$value" ;;
			CLAUDE_CLI_VERSION) BUNDLE_CLAUDE_CLI_VERSION="$value" ;;
			HAS_DSH_DESKTOP) BUNDLE_HAS_DSH_DESKTOP="$value" ;;
			NPM_REGISTRY) BUNDLE_NPM_REGISTRY="$value" ;;
			BUNDLE_ID) BUNDLE_ID="$value" ;;
		esac
	done <"$1"
}

bundle_version_ok() {
	case "$1" in
		''|*[!0-9A-Za-z._-]*) return 1 ;;
		*) return 0 ;;
	esac
}

verify_offline_bundle() {
	local current_node_arch archive node_tar
	if [ "$OFFLINE" != 1 ]; then
		return 0
	fi
	if [ -z "$BUNDLE_DIR" ] || [ ! -d "$BUNDLE_DIR" ]; then
		err "离线模式找不到 payload 目录：${BUNDLE_DIR:-（未指定）}（需要 --bundle 或脚本同目录的 payload/）"
		return 1
	fi
	for archive in manifest.env SHA256SUMS; do
		if [ ! -f "$BUNDLE_DIR/$archive" ]; then
			err "离线包缺少：$BUNDLE_DIR/$archive"
			return 1
		fi
	done
	if ! (cd "$BUNDLE_DIR" && shasum -a 256 -c SHA256SUMS >/dev/null 2>&1); then
		err "离线包 SHA-256 校验失败：$BUNDLE_DIR/SHA256SUMS"
		return 1
	fi
	read_bundle_manifest "$BUNDLE_DIR/manifest.env"
	if [ "$BUNDLE_FORMAT" != "1" ]; then
		err "离线包格式不支持：${BUNDLE_FORMAT:-空}（需要 FORMAT=1）"
		return 1
	fi
	case "$BUNDLE_ARCH" in
		arm64) current_node_arch="arm64" ;;
		x86_64|x64) current_node_arch="x64" ;;
		*) err "离线包架构不合法：${BUNDLE_ARCH:-空}"; return 1 ;;
	esac
	case "$ARCH" in
		arm64) archive="arm64" ;;
		x86_64) archive="x64" ;;
		*) archive="$ARCH" ;;
	esac
	if [ "$current_node_arch" != "$archive" ]; then
		err "离线包架构不匹配：包含 ${current_node_arch}，本机是 $archive"
		return 1
	fi
	for archive in "$BUNDLE_NODE_VERSION" "$BUNDLE_DSH_VERSION" "$BUNDLE_CODEX_CLI_VERSION" "$BUNDLE_CLAUDE_CLI_VERSION"; do
		if ! bundle_version_ok "$archive"; then
			err "离线包 manifest 版本号不合法：${archive:-空}"
			return 1
		fi
	done
	case "$BUNDLE_HAS_DSH_DESKTOP" in
		0|1) ;;
		*) err "离线包 HAS_DSH_DESKTOP 不合法：${BUNDLE_HAS_DSH_DESKTOP:-空}（只能是 0 或 1）"; return 1 ;;
	esac
	[ -n "$BUNDLE_NPM_REGISTRY" ] || BUNDLE_NPM_REGISTRY="https://registry.npmjs.org"
	case "$BUNDLE_NPM_REGISTRY" in
		https://*) ;;
		*) err "离线包 NPM_REGISTRY 必须是 HTTPS：${BUNDLE_NPM_REGISTRY:-空}"; return 1 ;;
	esac
	NODE_VERSION="$BUNDLE_NODE_VERSION"
	DSH_VERSION="$BUNDLE_DSH_VERSION"
	CODEX_CLI_VERSION="$BUNDLE_CODEX_CLI_VERSION"
	CLAUDE_CLI_VERSION="$BUNDLE_CLAUDE_CLI_VERSION"
	NPM_REGISTRY="${BUNDLE_NPM_REGISTRY%/}"
	# 除 SHA256SUMS 外再显式检查必需文件，避免“清单漏列”被当成完整包。
	node_tar="node-v$NODE_VERSION-darwin-$current_node_arch.tar.gz"
	for archive in "node/$node_tar" "npm-cache.tar.gz" "desktop/Codex-$ARCH.dmg" "desktop/Claude-Desktop.dmg"; do
		if [ ! -f "$BUNDLE_DIR/$archive" ]; then
			err "离线包缺少必需文件：$BUNDLE_DIR/$archive"
			return 1
		fi
	done
	if [ "$BUNDLE_HAS_DSH_DESKTOP" = "1" ] && [ ! -f "$BUNDLE_DIR/desktop/DSH-arm64.dmg" ]; then
		err "离线包缺少必需文件：$BUNDLE_DIR/desktop/DSH-arm64.dmg"
		return 1
	fi
	[ -n "$BUNDLE_ID" ] || BUNDLE_ID="${BUNDLE_ARCH}-${NODE_VERSION}-${DSH_VERSION}-${CODEX_CLI_VERSION}-${CLAUDE_CLI_VERSION}"
	log "离线包校验通过：${BUNDLE_DIR}（${BUNDLE_ARCH}，NODE ${NODE_VERSION}，DSH ${DSH_VERSION}，Codex ${CODEX_CLI_VERSION}，Claude ${CLAUDE_CLI_VERSION}，registry ${NPM_REGISTRY}）"
	return 0
}

unmount_current() {
	if [ -n "${MOUNT_DIR:-}" ]; then
		if ! hdiutil detach "$MOUNT_DIR" >>"${WORK_DIR:-/tmp}/rent-ai-tools-detach.log" 2>&1; then
			if ! hdiutil detach -force "$MOUNT_DIR" >>"${WORK_DIR:-/tmp}/rent-ai-tools-detach.log" 2>&1; then
				warn "无法卸载 DMG：${MOUNT_DIR}；保留挂载点，稍后自动重试"
				return 1
			fi
		fi
		rmdir "$MOUNT_DIR" 2>/dev/null || true
		MOUNT_DIR=""
	fi
	return 0
}

cleanup() {
	local detach_ok=1
	if [ -n "${MOUNT_DIR:-}" ] && [ -d "$MOUNT_DIR" ]; then
		unmount_current || detach_ok=0
	fi
	if [ -n "${WORK_DIR:-}" ] && [ -d "$WORK_DIR" ]; then
		if [ "$detach_ok" = 1 ] && [ -z "${MOUNT_DIR:-}" ]; then
			rm -rf -- "$WORK_DIR"
		else
			# 挂载点还没卸掉：只删挂载点以外的临时文件，绝不递归删除挂载点内部。
			find "$WORK_DIR" -mindepth 1 -maxdepth 1 ! -path "$MOUNT_DIR" -exec rm -rf -- {} + 2>/dev/null || true
		fi
	fi
	if [ "$LOCK_HELD" = 1 ] && [ -n "${LOCK_DIR:-}" ]; then
		rm -rf -- "$LOCK_DIR"
	fi
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

acquire_lock() {
	if ! mkdir -p "$STATE_DIR" "$CACHE_DIR" "$BIN_DIR" 2>/dev/null; then
		err "无法创建 $STATE_DIR / $CACHE_DIR / $BIN_DIR"
		return 1
	fi
	if mkdir "$LOCK_DIR" 2>/dev/null; then
		printf '%s\n' "$$" >"$LOCK_DIR/pid"
		LOCK_HELD=1
		return 0
	fi
	local other cmd
	other="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
	case "$other" in ''|*[!0-9]*) other="" ;; esac
	if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then
		cmd="$(ps -p "$other" -o command= 2>/dev/null || true)"
		case "$cmd" in
			*install-ai-tools.sh*)
				log "已有安装任务在运行（PID ${other}），跳过"
				LOCK_BUSY=1
				return 1
				;;
			'')
				# 读不到命令行时保守跳过，绝不抢一个可能还在跑的安装任务。
				log "已有安装任务在运行（PID ${other}），跳过"
				LOCK_BUSY=1
				return 1
				;;
			*)
				# 锁里的 PID 已被别的进程复用，按陈旧锁处理。
				;;
		esac
	fi
	rm -rf -- "$LOCK_DIR" 2>/dev/null || true
	if mkdir "$LOCK_DIR" 2>/dev/null; then
		printf '%s\n' "$$" >"$LOCK_DIR/pid"
		LOCK_HELD=1
		return 0
	fi
	log "无法取得安装锁，跳过"
	return 1
}

simple_download() {
	local url="$1" out="$2"
	if [ "$OFFLINE" = 1 ]; then
		warn "离线模式禁止网络下载：$url"
		return 1
	fi
	require_https "$url" || return 1
	curl -fsSL "${CURL_TLS[@]}" --retry 2 --retry-delay 2 --connect-timeout 20 --max-time 120 -o "$out" "$url"
}

download_file() {
	local url="$1" dest="$2" label="$3" rc attempt src
	local max_time="${AI_TOOLS_DOWNLOAD_TIMEOUT:-1800}"
	if [ "$OFFLINE" = 1 ]; then
		src="$BUNDLE_DIR/desktop/$(basename "$dest")"
		if [ ! -f "$src" ]; then
			warn "离线包缺少桌面安装包：$src"
			return 1
		fi
		if [ ! -d "$(dirname "$dest")" ]; then
			mkdir -p "$(dirname "$dest")" 2>/dev/null || true
		fi
		if ! cp -- "$src" "$dest"; then
			warn "无法把离线安装包复制到缓存：$dest"
			return 1
		fi
		log "离线使用：$label"
		return 0
	fi
	require_https "$url" || return 1
	if [ ! -d "$(dirname "$dest")" ]; then
		warn "下载目录不存在：$(dirname "$dest")"
		return 1
	fi
	attempt=1
	while [ "$attempt" -le 3 ]; do
		if curl -fL "${CURL_TLS[@]}" --retry 2 --retry-delay 3 --connect-timeout 20 --max-time "$max_time" -C - -o "$dest" "$url" >>"$WORK_DIR/download.log" 2>&1; then
			return 0
		fi
		rc=$?
		# 续传遇到 416/33：删掉残缺文件再完整重试一次。
		if [ "$rc" = 22 ] || [ "$rc" = 33 ]; then
			rm -f -- "$dest" 2>/dev/null || true
			if curl -fL "${CURL_TLS[@]}" --retry 2 --retry-delay 3 --connect-timeout 20 --max-time "$max_time" -o "$dest" "$url" >>"$WORK_DIR/download.log" 2>&1; then
				return 0
			fi
		fi
		attempt=$((attempt + 1))
		if [ "$attempt" -le 3 ]; then
			sleep 3
		fi
	done
	warn "下载失败：$label"
	return 1
}

# 只把脱敏后的末尾输出写进诊断文件：先按模式替换，再丢掉含凭据关键词的整行。
redact_stream() {
	sed -E \
		-e 's#([a-zA-Z][a-zA-Z0-9+.-]*://)[^/@[:space:]]+@#\1[REDACTED]@#g' \
		-e 's/(^|[^A-Za-z0-9])(sk|pk|rk)-(ant-|proj-)?[A-Za-z0-9_-]{8,}/\1[REDACTED]/g' \
		-e 's/(^|[^A-Za-z0-9])(gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})/\1[REDACTED]/g' \
		-e 's/(xox[baprs]-[A-Za-z0-9-]{8,})/[REDACTED]/g' \
		-e 's/(AKIA[0-9A-Z]{12,})/[REDACTED]/g' \
		-e 's/(Bearer|Basic)[[:space:]]+[A-Za-z0-9._~+/=-]+/\1 [REDACTED]/g' \
		-e 's/((api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|password|passwd|secret|token|authorization|cookie)[[:space:]]*[=:][[:space:]]*)[^[:space:]]+/\1[REDACTED]/g' \
		| grep -viE '(bearer|password|passwd|secret|api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|session[_-]?token|rent_device_token|reset_target_password|token|cookie|set-cookie)'
}

save_failure_detail() {
	local label="$1" file="$2" rc="$3"
	if [ ! -f "$file" ]; then
		return 0
	fi
	mkdir -p "$STATE_DIR" 2>/dev/null || return 0
	{
		printf '[%s] %s 失败（exit %s），以下为过滤后的末尾输出\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$label" "$rc"
		redact_stream <"$file" | tail -n 30 || true
	} >"$STATE_DIR/ai-tools-last-failure.log" 2>/dev/null || true
	chmod 600 "$STATE_DIR/ai-tools-last-failure.log" 2>/dev/null || true
	log "$label 失败详情（已过滤）见 $STATE_DIR/ai-tools-last-failure.log"
}

find_cli() {
	local name="$1" p
	for p in \
		"$BIN_DIR/$name" \
		"$HOME/.local/bin/$name" \
		"$HOME/.npm-global/bin/$name"; do
		if [ -x "$p" ] && [ ! -d "$p" ]; then
			printf '%s\n' "$p"
			return 0
		fi
	done
	if [ "$name" = "claude" ] && [ -x "$HOME/.claude/local/claude" ] && [ ! -d "$HOME/.claude/local/claude" ]; then
		printf '%s\n' "$HOME/.claude/local/claude"
		return 0
	fi
	if [ "$SKIP_SYSTEM_PATHS" != 1 ]; then
		for p in "/opt/homebrew/bin/$name" "/usr/local/bin/$name"; do
			if [ -x "$p" ] && [ ! -d "$p" ]; then
				printf '%s\n' "$p"
				return 0
			fi
		done
		p="$(command -v "$name" 2>/dev/null || true)"
		if [ -n "$p" ] && [ -x "$p" ] && [ ! -d "$p" ]; then
			printf '%s\n' "$p"
			return 0
		fi
	fi
	return 1
}

cli_version() {
	local p="$1" out
	out="$("$p" --version 2>&1 </dev/null || true)"
	out="$(printf '%s\n' "$out" | tr -d '\r' | sed -n '1p')"
	if [ -z "$out" ]; then
		return 1
	fi
	printf '%s\n' "$out"
}

CLI_PATH=""
CLI_VERSION=""
check_cli() {
	local name="$1" path version
	CLI_PATH=""
	CLI_VERSION=""
	path="$(find_cli "$name" || true)"
	[ -n "$path" ] || return 1
	version="$(cli_version "$path" || true)"
	[ -n "$version" ] || return 1
	CLI_PATH="$path"
	CLI_VERSION="$version"
	return 0
}

node_version_ok() {
	local node="$1"
	"$node" -e 'const v=process.versions.node.split(".").map(Number); const ok=(v[0]===24&&(v[1]>22||(v[1]===22&&v[2]>=3)))||v[0]>26||(v[0]===26&&(v[1]>13||(v[1]===13&&v[2]>=1))); process.exit(ok?0:1);' >/dev/null 2>&1
}

ensure_node() {
	local node="$NODE_DIR/bin/node" npm="$NODE_DIR/bin/npm" node_arch file url sums expected actual archive
	if [ -x "$node" ] && [ -x "$npm" ] && node_version_ok "$node"; then
		log "本地 Node 已就绪：$NODE_DIR"
		return 0
	fi
	case "$ARCH" in
		arm64) node_arch="arm64" ;;
		x86_64) node_arch="x64" ;;
		*) warn "不支持的 CPU 架构：${ARCH}，无法安装 DSH 所需 Node"; return 1 ;;
	esac
	file="node-v$NODE_VERSION-darwin-$node_arch.tar.gz"
	if [ "$OFFLINE" = 1 ]; then
		archive="$BUNDLE_DIR/node/$file"
		if [ ! -f "$archive" ]; then
			warn "离线包缺少 Node 安装包：$archive"
			return 1
		fi
		log "离线安装用户级 Node v${NODE_VERSION}（${node_arch}）"
		if ! mkdir -p "$NODE_DIR" || ! tar -xzf "$archive" --strip-components 1 -C "$NODE_DIR" >>"$WORK_DIR/node-extract.log" 2>&1; then
			warn "Node 解压失败"
			return 1
		fi
		if ! node_version_ok "$NODE_DIR/bin/node"; then
			warn "Node 安装后仍不满足 DSH 要求"
			return 1
		fi
		log "Node v$NODE_VERSION 已安装到 $NODE_DIR"
		return 0
	fi
	archive="$CACHE_DIR/$file"
	url="https://nodejs.org/dist/v$NODE_VERSION/$file"
	sums="$WORK_DIR/node-SHASUMS256.txt"
	log "安装用户级 Node v${NODE_VERSION}（${node_arch}）"
	if ! simple_download "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" "$sums"; then
		warn "无法获取 Node 校验文件"
		return 1
	fi
	expected="$(awk -v f="$file" '$2 == f {print $1; exit}' "$sums")"
	if [ -z "$expected" ]; then
		warn "Node 校验文件中找不到 $file"
		return 1
	fi
	if [ -f "$archive" ]; then
		actual="$(shasum -a 256 "$archive" 2>/dev/null | awk '{print $1}')"
		if [ "$actual" != "$expected" ]; then
			rm -f -- "$archive" 2>/dev/null || true
		fi
	fi
	if [ ! -f "$archive" ]; then
		if ! download_file "$url" "$archive" "Node $NODE_VERSION"; then
			return 1
		fi
	fi
	actual="$(shasum -a 256 "$archive" 2>/dev/null | awk '{print $1}')"
	if [ "$actual" != "$expected" ]; then
		warn "Node 校验失败（SHA-256 不匹配）"
		rm -f -- "$archive" 2>/dev/null || true
		return 1
	fi
	if ! mkdir -p "$NODE_DIR" || ! tar -xzf "$archive" --strip-components 1 -C "$NODE_DIR" >>"$WORK_DIR/node-extract.log" 2>&1; then
		warn "Node 解压失败"
		return 1
	fi
	if ! node_version_ok "$NODE_DIR/bin/node"; then
		warn "Node 安装后仍不满足 DSH 要求"
		return 1
	fi
	[ "$KEEP_CACHE" = 1 ] || rm -f -- "$archive" 2>/dev/null || true
	log "Node v$NODE_VERSION 已安装到 $NODE_DIR"
	return 0
}

ensure_offline_npm_cache() {
	local marker archive
	if [ "$OFFLINE" != 1 ]; then
		return 0
	fi
	marker="$OFFLINE_NPM_CACHE_DIR/.bundle-id"
	archive="$BUNDLE_DIR/npm-cache.tar.gz"
	if [ -f "$marker" ] && [ "$(cat "$marker" 2>/dev/null || true)" = "$BUNDLE_ID" ] && [ -d "$OFFLINE_NPM_CACHE_DIR/_cacache" ]; then
		return 0
	fi
	if [ ! -f "$archive" ]; then
		warn "离线包缺少 npm 缓存：$archive"
		return 1
	fi
	if ! mkdir -p "$STATE_DIR"; then
		warn "无法创建离线缓存目录：$STATE_DIR"
		return 1
	fi
	rm -rf -- "$OFFLINE_NPM_CACHE_DIR" 2>/dev/null || true
	if ! tar -xzf "$archive" -C "$STATE_DIR" >>"$WORK_DIR/npm-cache-extract.log" 2>&1; then
		warn "npm 离线缓存解压失败"
		return 1
	fi
	if [ ! -d "$OFFLINE_NPM_CACHE_DIR/_cacache" ]; then
		warn "npm 离线缓存结构不完整（缺少 _cacache）"
		return 1
	fi
	printf '%s\n' "$BUNDLE_ID" >"$marker" 2>/dev/null || true
	log "离线 npm 缓存已就绪：$OFFLINE_NPM_CACHE_DIR"
	return 0
}

chmod_offline_spawn_helpers() {
	local root
	for root in "$PREFIX/lib/node_modules" "$PREFIX/node_modules"; do
		[ -d "$root" ] || continue
		# @deepseek-ai/dsh-subprocess-local 的 postinstall 只负责给 node-pty 的 spawn-helper 补可执行位；
		# 离线安装禁用 npm 生命周期脚本（避免脚本联网/需要 Xcode），这里显式补上这一步。
		find "$root" -type f -name spawn-helper -path '*node-pty*' -exec chmod 755 {} + 2>/dev/null || true
	done
	return 0
}

install_offline_npm_cli() {
	local label="$1" spec="$2" id="$3" logfile rc node_arch npmrc
	if ! ensure_node; then
		return 1
	fi
	if [ ! -x "$NODE_DIR/bin/npm" ]; then
		warn "私有 Node 已就绪但找不到 npm：$NODE_DIR/bin/npm"
		return 1
	fi
	if ! ensure_offline_npm_cache; then
		return 1
	fi
	case "$ARCH" in
		arm64) node_arch="arm64" ;;
		x86_64) node_arch="x64" ;;
		*) node_arch="$ARCH" ;;
	esac
	npmrc="$WORK_DIR/offline-npmrc"
	: >"$npmrc" 2>/dev/null || {
		warn "无法创建空的 npm 配置隔离文件：$npmrc"
		return 1
	}
	logfile="$WORK_DIR/$id-install.log"
	log "离线安装 ${label}（${spec}）"
	(
		export PATH="$NODE_DIR/bin:$BIN_DIR:$PATH"
		export npm_config_update_notifier=false
		export npm_config_fund=false
		export npm_config_audit=false
		export npm_config_offline=true
		export npm_config_cache="$OFFLINE_NPM_CACHE_DIR"
		# --ignore-scripts：离线安装不执行第三方生命周期脚本，避免脚本再联网或触发 node-gyp；
		# --registry：与构建器生成缓存时的 registry 一致，否则 npm 缓存 key 对不上；
		# --userconfig：隔离用户 .npmrc，防止 omit=optional / registry 等配置破坏离线解析；
		# --include=optional：确保 macOS 平台包（sharp / ripgrep / koffi / Codex / Claude 等）被安装。
		"$NODE_DIR/bin/npm" install --global --prefix "$PREFIX" \
			--offline --cache "$OFFLINE_NPM_CACHE_DIR" \
			--registry "$NPM_REGISTRY" \
			--os=darwin --cpu="$node_arch" \
			--include=optional --ignore-scripts \
			--userconfig "$npmrc" \
			"$spec" --no-audit --no-fund
	) >>"$logfile" 2>&1 </dev/null
	rc=$?
	if [ "$rc" -ne 0 ]; then
		warn "$label 离线安装失败（exit ${rc}）"
		save_failure_detail "$label" "$logfile" "$rc"
		return 1
	fi
	if [ "$id" = "dsh" ]; then
		chmod_offline_spawn_helpers
	fi
	return 0
}

install_dsh_cli() {
	local spec="@deepseek-ai/dsh@$DSH_VERSION" logfile rc
	if [ "$OFFLINE" = 1 ]; then
		if ! install_offline_npm_cli "DSH CLI" "$spec" "dsh"; then
			return 1
		fi
		if check_cli dsh; then
			log "DSH CLI 已安装：$CLI_VERSION"
			return 0
		fi
		warn "DSH CLI 离线安装完成，但 dsh 无法运行"
		return 1
	fi
	if ! ensure_node; then
		return 1
	fi
	if [ ! -x "$NODE_DIR/bin/npm" ]; then
		warn "私有 Node 已就绪但找不到 npm：$NODE_DIR/bin/npm"
		return 1
	fi
	logfile="$WORK_DIR/dsh-install.log"
	log "下载并安装 DSH CLI ${DSH_VERSION}（保存完整 npm 依赖树）"
	(
		export PATH="$NODE_DIR/bin:$BIN_DIR:$PATH"
		export npm_config_update_notifier=false
		export npm_config_fund=false
		export npm_config_audit=false
		export npm_config_fetch_timeout=600000
		export npm_config_fetch_retries=3
		"$NODE_DIR/bin/npm" install --global --prefix "$PREFIX" "$spec" --no-audit --no-fund
	) >>"$logfile" 2>&1 </dev/null
	rc=$?
	if [ "$rc" -eq 0 ]; then
		if check_cli dsh; then
			log "DSH CLI 已安装：$CLI_VERSION"
			return 0
		fi
		warn "DSH CLI 安装命令完成，但 dsh 无法运行"
		save_failure_detail "DSH CLI" "$logfile" 0
		return 1
	fi
	warn "DSH CLI 安装失败（exit ${rc}）"
	save_failure_detail "DSH CLI" "$logfile" "$rc"
	return 1
}

install_codex_cli() {
	local script="$WORK_DIR/codex-install.sh" logfile rc
	if [ "$OFFLINE" = 1 ]; then
		if ! install_offline_npm_cli "Codex CLI" "@openai/codex@$CODEX_CLI_VERSION" "codex"; then
			return 1
		fi
		if check_cli codex; then
			log "Codex CLI 已安装：$CLI_VERSION"
			return 0
		fi
		warn "Codex CLI 离线安装完成，但 codex 无法运行"
		return 1
	fi
	if ! simple_download "https://chatgpt.com/codex/install.sh" "$script"; then
		warn "无法下载 Codex 官方安装器"
		return 1
	fi
	logfile="$WORK_DIR/codex-install.log"
	log "安装 Codex CLI（官方安装器会下载并校验完整包）"
	(
		export PATH="$BIN_DIR:$NODE_DIR/bin:$PATH"
		export CODEX_NON_INTERACTIVE=1
		export CODEX_INSTALL_DIR="$BIN_DIR"
		export CODEX_RELEASE="$CODEX_VERSION"
		cd "$WORK_DIR" || exit 1
		/bin/bash "$script"
	) >>"$logfile" 2>&1 </dev/null
	rc=$?
	if [ "$rc" -eq 0 ]; then
		if check_cli codex; then
			log "Codex CLI 已安装：$CLI_VERSION"
			return 0
		fi
		warn "Codex 安装器完成，但 codex 无法运行"
		save_failure_detail "Codex CLI" "$logfile" 0
		return 1
	fi
	warn "Codex CLI 安装失败（exit ${rc}）"
	save_failure_detail "Codex CLI" "$logfile" "$rc"
	return 1
}

install_claude_cli() {
	local script="$WORK_DIR/claude-install.sh" logfile rc
	if [ "$OFFLINE" = 1 ]; then
		if ! install_offline_npm_cli "Claude Code CLI" "@anthropic-ai/claude-code@$CLAUDE_CLI_VERSION" "claude"; then
			return 1
		fi
		if check_cli claude; then
			log "Claude Code CLI 已安装：$CLI_VERSION"
			return 0
		fi
		warn "Claude Code CLI 离线安装完成，但 claude 无法运行"
		return 1
	fi
	if ! simple_download "https://claude.ai/install.sh" "$script"; then
		warn "无法下载 Claude Code 官方安装器"
		return 1
	fi
	logfile="$WORK_DIR/claude-install.log"
	log "安装 Claude Code CLI（官方安装器会校验完整二进制）"
	(
		export PATH="$BIN_DIR:$NODE_DIR/bin:$PATH"
		cd "$WORK_DIR" || exit 1
		if [ -n "$CLAUDE_TARGET" ]; then
			/bin/bash "$script" "$CLAUDE_TARGET"
		else
			/bin/bash "$script"
		fi
	) >>"$logfile" 2>&1 </dev/null
	rc=$?
	if [ "$rc" -eq 0 ]; then
		if check_cli claude; then
			log "Claude Code CLI 已安装：$CLI_VERSION"
			return 0
		fi
		warn "Claude Code 安装器完成，但 claude 无法运行"
		save_failure_detail "Claude Code CLI" "$logfile" 0
		return 1
	fi
	warn "Claude Code CLI 安装失败（exit ${rc}）"
	save_failure_detail "Claude Code CLI" "$logfile" "$rc"
	return 1
}

app_present() {
	local name dir
	for name in "$@"; do
		[ -n "$name" ] || continue
		for dir in "$APPS_DIR" "$HOME/Applications"; do
			if [ -d "$dir/$name" ] && [ -f "$dir/$name/Contents/Info.plist" ]; then
				return 0
			fi
		done
		if [ "$SKIP_SYSTEM_PATHS" != 1 ] && [ -d "$SYSTEM_APPS_DIR/$name" ] && [ -f "$SYSTEM_APPS_DIR/$name/Contents/Info.plist" ]; then
			return 0
		fi
	done
	return 1
}

resolve_claude_desktop_url() {
	if [ -n "${AI_TOOLS_CLAUDE_DESKTOP_URL:-}" ]; then
		printf '%s\n' "$AI_TOOLS_CLAUDE_DESKTOP_URL"
		return 0
	fi
	local json="$WORK_DIR/claude-releases.json" dmg zip
	if simple_download "https://downloads.claude.ai/releases/darwin/universal/RELEASES.json" "$json" 2>/dev/null; then
		dmg="$(tr ',' '\n' <"$json" | sed -E -n 's/.*"url"[[:space:]]*:[[:space:]]*"([^"]*\.dmg)".*/\1/p' | head -n 1)"
		if [ -n "$dmg" ]; then
			printf '%s\n' "$dmg"
			return 0
		fi
		zip="$(tr ',' '\n' <"$json" | sed -E -n 's/.*"url"[[:space:]]*:[[:space:]]*"([^"]*\.zip)".*/\1/p' | head -n 1)"
		if [ -n "$zip" ]; then
			printf '%s\n' "${zip%.zip}.dmg"
			return 0
		fi
	fi
	printf '%s\n' "https://claude.ai/api/desktop/darwin/universal/dmg/latest/redirect"
	return 0
}

# 校验代码签名完整性 + 开发者 Team ID（防止装到自签名/非官方构建）。
verify_app() {
	local app="$1" expected_team="$2" logfile="$3" info actual
	if ! codesign --verify --deep --strict "$app" >>"$logfile" 2>&1; then
		return 1
	fi
	if [ -n "$expected_team" ]; then
		info="$(codesign -dv --verbose=4 "$app" 2>&1 || true)"
		actual="$(printf '%s\n' "$info" | sed -n 's/^TeamIdentifier=//p' | head -n 1)"
		if [ "$actual" != "$expected_team" ]; then
			printf 'TeamIdentifier 不匹配：期望 %s，实际 %s\n' "$expected_team" "${actual:-（未读取到）}" >>"$logfile"
			return 1
		fi
	fi
	return 0
}

install_dmg_app() {
	local label="$1" url="$2" file_name="$3" app1="$4" app2="${5:-}" expected_team="${6:-}"
	local dmg mount found app_name dest stage
	dmg="$CACHE_DIR/$file_name"
	mount="$WORK_DIR/mount-$file_name"
	require_https "$url" || return 1
	log "安装 ${label}（下载完整 DMG 并校验代码签名）"
	if ! download_file "$url" "$dmg" "$label"; then
		return 1
	fi
	if ! mkdir -p "$mount"; then
		warn "${label}：无法创建挂载点"
		return 1
	fi
	if ! hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$mount" "$dmg" >>"$WORK_DIR/$file_name-hdiutil.log" 2>&1; then
		warn "${label}：挂载 DMG 失败"
		rm -f -- "$dmg" 2>/dev/null || true
		rmdir "$mount" 2>/dev/null || true
		return 1
	fi
	MOUNT_DIR="$mount"
	found="$(find "$mount" -maxdepth 2 -type d -name "$app1" -print 2>/dev/null | head -n 1)"
	if [ -z "$found" ] && [ -n "$app2" ]; then
		found="$(find "$mount" -maxdepth 2 -type d -name "$app2" -print 2>/dev/null | head -n 1)"
	fi
	if [ -z "$found" ]; then
		warn "${label}：DMG 中找不到应用（期望 ${app1}）"
		save_failure_detail "$label" "$WORK_DIR/$file_name-hdiutil.log" 0
		unmount_current
		rm -f -- "$dmg" 2>/dev/null || true
		return 1
	fi
	if ! verify_app "$found" "$expected_team" "$WORK_DIR/$file_name-codesign.log"; then
		warn "${label}：应用代码签名/Team ID 校验失败，未安装"
		save_failure_detail "$label" "$WORK_DIR/$file_name-codesign.log" 0
		unmount_current
		rm -f -- "$dmg" 2>/dev/null || true
		return 1
	fi
	app_name="$(basename "$found")"
	dest="$APPS_DIR/$app_name"
	if [ -d "$dest" ]; then
		log "$label 已存在：$dest"
		unmount_current
		[ "$KEEP_CACHE" = 1 ] || rm -f -- "$dmg" 2>/dev/null || true
		return 0
	fi
	if ! mkdir -p "$APPS_DIR"; then
		warn "${label}：无法创建应用目录 $APPS_DIR"
		unmount_current
		return 1
	fi
	stage="$APPS_DIR/.$app_name.installing.$$"
	rm -rf -- "$stage" 2>/dev/null || true
	if ! ditto "$found" "$stage" >>"$WORK_DIR/$file_name-ditto.log" 2>&1; then
		warn "${label}：复制应用失败"
		save_failure_detail "$label" "$WORK_DIR/$file_name-ditto.log" 0
		rm -rf -- "$stage" 2>/dev/null || true
		unmount_current
		return 1
	fi
	if ! verify_app "$stage" "$expected_team" "$WORK_DIR/$file_name-codesign.log"; then
		warn "${label}：复制后的应用签名/Team ID 校验失败，未安装"
		save_failure_detail "$label" "$WORK_DIR/$file_name-codesign.log" 0
		rm -rf -- "$stage" 2>/dev/null || true
		unmount_current
		return 1
	fi
	if [ -e "$dest" ]; then
		log "$label 已存在：$dest"
		rm -rf -- "$stage" 2>/dev/null || true
		unmount_current
		return 0
	fi
	if ! mv "$stage" "$dest"; then
		warn "${label}：无法把应用移到 $dest"
		rm -rf -- "$stage" 2>/dev/null || true
		unmount_current
		return 1
	fi
	unmount_current
	[ "$KEEP_CACHE" = 1 ] || rm -f -- "$dmg" 2>/dev/null || true
	log "$label 已安装：$dest"
	return 0
}

install_dsh_desktop() {
	local url
	if [ -n "${AI_TOOLS_DSH_DESKTOP_URL:-}" ]; then
		url="$AI_TOOLS_DSH_DESKTOP_URL"
	else
		# 官方只支持 Apple 芯片（官网下载页明确写 Intel 暂不支持）；x64 不下载、不安装。
		url="https://download.deepseek.com/desktop/dsh-latest-macos-arm64.dmg"
	fi
	install_dmg_app "DSH 桌面" "$url" "DSH-$ARCH.dmg" "DeepSeek Harness.app" "" "NAN929V4UM"
}

install_codex_desktop() {
	local url
	case "$ARCH" in
		arm64|x86_64) ;;
		*) warn "不支持的 CPU 架构：$ARCH"; return 1 ;;
	esac
	if [ -n "${AI_TOOLS_CODEX_DESKTOP_URL:-}" ]; then
		url="$AI_TOOLS_CODEX_DESKTOP_URL"
	elif [ "$ARCH" = "arm64" ]; then
		url="https://persistent.oaistatic.com/codex-app-prod/Codex.dmg"
	else
		url="https://persistent.oaistatic.com/codex-app-prod/Codex-latest-x64.dmg"
	fi
	install_dmg_app "Codex 桌面（ChatGPT）" "$url" "Codex-$ARCH.dmg" "ChatGPT.app" "Codex.app" "2DC432GLL2"
}

install_claude_desktop() {
	local url
	case "$ARCH" in
		arm64|x86_64) ;;
		*) warn "不支持的 CPU 架构：$ARCH"; return 1 ;;
	esac
	if [ "$OFFLINE" = 1 ]; then
		url="https://offline.invalid/Claude-Desktop.dmg"
	else
		url="$(resolve_claude_desktop_url)"
	fi
	if [ -z "$url" ]; then
		warn "无法解析 Claude 桌面下载地址"
		return 1
	fi
	install_dmg_app "Claude 桌面" "$url" "Claude-Desktop.dmg" "Claude.app" "" "Q6L2SF6YDW"
}

handle_cli() {
	local name="$1" label="$2" installer="$3"
	if check_cli "$name"; then
		log "$label 已安装：$CLI_VERSION"
		return 0
	fi
	if [ "$MODE" = "check" ]; then
		log "$label 未安装"
		MISSING=1
		return 1
	fi
	log "$label 未安装，开始安装"
	if "$installer"; then
		if check_cli "$name"; then
			return 0
		fi
		warn "$label 安装后检测不到可执行命令"
	fi
	FAILED=1
	return 1
}

handle_desktop() {
	local label="$1" app1="$2" app2="$3" arch_req="$4" installer="$5"
	if app_present "$app1" "$app2"; then
		log "$label 桌面应用已存在"
		return 0
	fi
	if [ -n "$arch_req" ] && [ "$ARCH" != "$arch_req" ]; then
		if [ "$MODE" = "check" ]; then
			log "$label 桌面应用需 ${arch_req}，本机为 ${ARCH}（不支持）"
			UNAVAILABLE=1
		else
			log "$label 跳过：官方桌面包只提供 ${arch_req}，本机为 ${ARCH}（不会安装）"
		fi
		return 2
	fi
	if [ "$MODE" = "check" ]; then
		log "$label 桌面应用未安装"
		MISSING=1
		return 1
	fi
	log "$label 桌面应用未安装，开始安装"
	if "$installer"; then
		if app_present "$app1" "$app2"; then
			return 0
		fi
		warn "$label 安装后检测不到应用"
	fi
	FAILED=1
	return 1
}

ensure_shell_path() {
	[ "${AI_TOOLS_SKIP_PROFILE:-0}" = "1" ] && return 0
	[ "$DESKTOP_ONLY" = 1 ] && return 0
	local marker="# >>> rent-agent AI tools >>>"
	local end="# <<< rent-agent AI tools <<<"
	local line="export PATH=\"$BIN_DIR:$NODE_DIR/bin:\$PATH\""
	local f
	for f in "$HOME/.zprofile" "$HOME/.zshrc" "$HOME/.bash_profile" "$HOME/.profile"; do
		case "$f" in
			"$HOME/.zprofile"|"$HOME/.bash_profile") ;;
			*) [ -f "$f" ] || continue ;;
		esac
		if grep -Fq "$marker" "$f" 2>/dev/null; then
			continue
		fi
		if ! printf '\n%s\n%s\n%s\n' "$marker" "$line" "$end" >>"$f" 2>/dev/null; then
			warn "无法更新 $f 的 PATH；请手动把 $BIN_DIR 和 $NODE_DIR/bin 加到 PATH"
		fi
	done
	return 0
}

main() {
	if [ "$MODE" = "apply" ] && [ "$PLATFORM" != "Darwin" ]; then
		err "只支持 macOS（当前：${PLATFORM}）"
		exit 3
	fi
	if [ "$MODE" = "apply" ] && [ "$(id -u)" = "0" ] && [ "$AI_TOOLS_ALLOW_ROOT" != "1" ]; then
		err "请不要用 sudo / root 运行；工具应装在当前租客账户的用户目录。"
		exit 3
	fi
	if [ "$OFFLINE" = 1 ]; then
		for cmd in tar shasum; do
			if ! command -v "$cmd" >/dev/null 2>&1; then
				err "缺少命令：${cmd}（离线校验/解压需要）"
				exit 3
			fi
		done
		if ! verify_offline_bundle; then
			exit 3
		fi
	elif ! command -v curl >/dev/null 2>&1; then
		err "缺少命令：curl"
		exit 3
	fi
	if [ "$MODE" = "apply" ]; then
		if [ "$DESKTOP_ONLY" != 1 ]; then
			for cmd in tar shasum; do
				if ! command -v "$cmd" >/dev/null 2>&1; then
					err "缺少命令：$cmd"
					exit 3
				fi
			done
		fi
		if [ "$CLI_ONLY" != 1 ]; then
			for cmd in hdiutil ditto codesign; do
				if ! command -v "$cmd" >/dev/null 2>&1; then
					err "缺少命令：${cmd}（安装桌面应用需要）"
					exit 3
				fi
			done
		fi
		if ! mkdir -p "$STATE_DIR" "$CACHE_DIR" "$BIN_DIR" 2>/dev/null; then
			err "无法创建 $STATE_DIR / $CACHE_DIR / $BIN_DIR"
			exit 3
		fi
		chmod 700 "$STATE_DIR" 2>/dev/null || true
		if ! acquire_lock; then
			if [ "$LOCK_BUSY" = 1 ]; then
				if [ "$OFFLINE" = 1 ]; then
					err "已有另一个安装任务在运行（可能是 LaunchAgent 或上次安装）；本次离线安装未执行，请稍后重试。"
					exit 75
				fi
				# 在线模式（尤其 LaunchAgent）保持原有“跳过即成功”的语义，下次运行再补。
				exit 0
			fi
			exit 3
		fi
		# 本次运行重新记录失败诊断；成功时不再保留上一次的旧日志。
		rm -f "$STATE_DIR/ai-tools-last-failure.log" 2>/dev/null || true
	fi
	WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rent-ai-tools.XXXXXX" 2>/dev/null)" || {
		err "无法创建临时目录"
		exit 3
	}
	chmod 700 "$WORK_DIR" 2>/dev/null || true

	# 先装 CLI（体积小、见效快），再装桌面应用；两类互不阻断。
	if [ "$DESKTOP_ONLY" != 1 ]; then
		handle_cli "dsh" "DSH CLI" install_dsh_cli
		handle_cli "codex" "Codex CLI" install_codex_cli
		handle_cli "claude" "Claude Code CLI" install_claude_cli
	fi
	if [ "$CLI_ONLY" != 1 ]; then
		if [ "$OFFLINE" = 1 ] && [ "$ARCH" = "arm64" ] && [ "$BUNDLE_HAS_DSH_DESKTOP" != "1" ]; then
			log "离线包未包含 DSH 桌面（HAS_DSH_DESKTOP=0），跳过"
			UNAVAILABLE=1
		else
			handle_desktop "DSH" "DeepSeek Harness.app" "" "arm64" install_dsh_desktop
		fi
		handle_desktop "Codex" "ChatGPT.app" "Codex.app" "" install_codex_desktop
		handle_desktop "Claude" "Claude.app" "" "" install_claude_desktop
	fi

	if [ "$MODE" = "apply" ] && [ "$DESKTOP_ONLY" != 1 ]; then
		ensure_shell_path
	fi

	if [ "$MODE" = "apply" ]; then
		if [ "$FAILED" = 1 ]; then
			log "安装未全部完成；缺失或失败项会在下次运行重试"
			exit 1
		fi
		if [ "$UNAVAILABLE" = 1 ]; then
			log "已完成可用项；部分桌面应用未包含在离线包中或不受当前 CPU 架构支持（不会安装）"
		else
			log "检查/安装完成"
		fi
		exit 0
	fi
	if [ "$MISSING" = 1 ] || [ "$UNAVAILABLE" = 1 ]; then
		log "有工具或桌面应用未安装"
		exit 10
	fi
	log "全部已安装"
	exit 0
}

main
