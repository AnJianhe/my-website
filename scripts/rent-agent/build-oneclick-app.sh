#!/bin/bash
# 构建单文件入口 CATHE 一键装机.app，并打成单个可分发 zip（附版本/哈希）。
#
# 可在 macOS 或 Windows Git Bash / Linux 上生成结构相同的 .app 包：
#   · 只有 macOS 上才可能执行 ad-hoc codesign；其他平台明确记录 unsigned，不假装签名成功。
#   · 非 macOS 上生成的 app 主入口是 bash 脚本；到 Mac 后建议重新在本机运行本脚本以做 ad-hoc 签名。
#   · 不执行安装，不访问生产接口，不需要任何真实装机码/token。
#
# 用法：bash build-oneclick-app.sh [--output /path/to/CATHE-OneClick-arm64-0.1.2.zip]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
VERSION="0.1.2"
BUILD_ID="20261226"
APP_NAME="CATHE 一键装机.app"
EXE_NAME="cathe-oneclick"
OUTPUT="$REPO_ROOT/dist/CATHE-OneClick-arm64-$VERSION.zip"

RENT_AGENT_SHA256="724172e610a2f96c41bce30816e0f086da39827a8050b148e27a94d7e1b8ff12"
RESET_SHA256="730e8d96ee6698266487e35f9a7b2a720cc2c5f08f115061af58e8cf2a64036e"
HELPER_SHA256="7c1adda01e72b607b36466a8c35efd7d06bdd2d0200fb428fce5b6dc52be4c80"
JQ_SHA256="0bbe619e663e0de2c550be2fe0d240d076799d6f8a652b70fa04aea8a8362e8a"

usage() {
	cat <<EOF
构建 CATHE 一键装机.app（版本 $VERSION，build $BUILD_ID）

用法：
  bash build-oneclick-app.sh [--output <zip 路径>]

默认输出：$REPO_ROOT/dist/CATHE-OneClick-arm64-$VERSION.zip

说明：
  · 产出 zip 包含：$APP_NAME/、BUILD-INFO.txt、SHA256SUMS；旁边另写 .sha256。
  · macOS：构建完自动 ad-hoc 签名并 codesign --verify；明确不是 Developer ID / 未公证。
  · Windows/Linux：不调用 codesign，构建信息写 unsigned（仅结构打包成功，不是签名成功）。
  · 内嵌 helper / jq 从 scripts/rent-agent/vendor 读取并核对固定 SHA-256。
EOF
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		-o|--output)
			[[ $# -ge 2 ]] || { echo "--output 需要路径" >&2; exit 64; }
			OUTPUT="$2"; shift 2 ;;
		-h|--help) usage; exit 0 ;;
		*) echo "未知参数：$1" >&2; usage >&2; exit 64 ;;
	esac
done

die() { printf '构建失败：%s\n' "$*" >&2; exit 2; }
say() { printf '%s\n' "$*"; }

sha256_file() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" 2>/dev/null | awk '{print $1; exit}'
	elif command -v shasum >/dev/null 2>&1; then
		shasum -a 256 "$1" 2>/dev/null | awk '{print $1; exit}'
	else
		die "缺少 sha256sum / shasum"
	fi
}

verify_src() { # path expected label
	local actual
	actual="$(sha256_file "$1" 2>/dev/null || true)"
	[[ "$actual" == "$2" ]] || die "$3 SHA-256 不匹配（期望 $2，实际 ${actual:-<无法计算>}）"
}

for f in \
	"$SCRIPT_DIR/provision-cathe.sh" \
	"$SCRIPT_DIR/rent-agent.sh" \
	"$SCRIPT_DIR/reset-macos.sh" \
	"$SCRIPT_DIR/com.cathe.rentagent.plist" \
	"$SCRIPT_DIR/vendor/rustdesk-password-helper" \
	"$SCRIPT_DIR/vendor/jq-macos-arm64" \
	"$SCRIPT_DIR/vendor/jq-LICENSE.txt" \
	"$SCRIPT_DIR/oneclick-zip.py"; do
	[[ -f "$f" ]] || die "缺少构建输入：$f"
done
verify_src "$SCRIPT_DIR/rent-agent.sh" "$RENT_AGENT_SHA256" "rent-agent.sh"
verify_src "$SCRIPT_DIR/reset-macos.sh" "$RESET_SHA256" "reset-macos.sh"
verify_src "$SCRIPT_DIR/vendor/rustdesk-password-helper" "$HELPER_SHA256" "rustdesk-password-helper"
verify_src "$SCRIPT_DIR/vendor/jq-macos-arm64" "$JQ_SHA256" "jq-macos-arm64"
grep -q '^AGENT_VERSION="5.6.2"$' "$SCRIPT_DIR/rent-agent.sh" || die "rent-agent.sh 版本标记不是 v5.4"
grep -q '^RESET_VERSION="reset-2026-12-24-preserveremote"$' "$SCRIPT_DIR/reset-macos.sh" || die "reset-macos.sh 版本标记不符"
grep -q '<string>com.cathe.rentagent</string>' "$SCRIPT_DIR/com.cathe.rentagent.plist" || die "LaunchAgent 模板缺少固定 label"
bash -n "$SCRIPT_DIR/provision-cathe.sh" || die "provision-cathe.sh 未通过 bash -n"
bash -n "$SCRIPT_DIR/rent-agent.sh" || die "rent-agent.sh 未通过 bash -n"
bash -n "$SCRIPT_DIR/reset-macos.sh" || die "reset-macos.sh 未通过 bash -n"

OUT_DIR="$(cd "$(dirname "$OUTPUT")" 2>/dev/null && pwd || true)"
if [[ -z "$OUT_DIR" ]]; then
	mkdir -p "$(dirname "$OUTPUT")" || die "无法创建输出目录"
	OUT_DIR="$(cd "$(dirname "$OUTPUT")" && pwd)"
fi
OUTPUT="$OUT_DIR/$(basename "$OUTPUT")"
mkdir -p "$OUT_DIR"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cathe-oneclick-build.XXXXXX")" || die "无法创建临时构建目录"
cleanup() {
	rm -rf -- "$WORK" 2>/dev/null || true
}
trap cleanup EXIT
STAGE="$WORK/stage"
APP="$STAGE/$APP_NAME"
RES="$APP/Contents/Resources"
MACOS="$APP/Contents/MacOS"
mkdir -p "$MACOS" "$RES"

# ---------- Info.plist ----------
cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>zh_CN</string>
	<key>CFBundleDisplayName</key>
	<string>CATHE 一键装机</string>
	<key>CFBundleExecutable</key>
	<string>$EXE_NAME</string>
	<key>CFBundleIdentifier</key>
	<string>cn.mycathe.cathe-oneclick</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>CATHE OneClick</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>$VERSION</string>
	<key>CFBundleVersion</key>
	<string>$BUILD_ID</string>
	<key>LSApplicationCategoryType</key>
	<string>public.app-category.utilities</string>
	<key>LSMinimumSystemVersion</key>
	<string>11.0</string>
	<key>NSHighResolutionCapable</key>
	<true/>
	<key>NSHumanReadableCopyright</key>
	<string>CATHE 租赁装机工具（MVP）。内嵌第三方组件见 Resources/VENDOR-NOTICES.md。</string>
</dict>
</plist>
EOF
printf 'APPL????' > "$APP/Contents/PkgInfo"
chmod 644 "$APP/Contents/Info.plist" "$APP/Contents/PkgInfo"

# ---------- 主入口（bash；Finder 双击时在没有 TTY 的情况下拉起 Terminal 执行安装器）----------
cat > "$MACOS/$EXE_NAME" <<'EOF'
#!/bin/bash
# CATHE 一键装机.app 主入口。真正逻辑在同目录 ../Resources/provision-cathe.sh。
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RES="$(cd "$HERE/../Resources" && pwd)"
if [[ ! -t 0 && "$(uname -s 2>/dev/null || true)" == "Darwin" && "${CATHE_ONECLICK_NO_TERMINAL_REOPEN:-0}" != "1" ]]; then
  # Finder 启动 .app 的执行文件没有 TTY；用 Terminal 打开 .command 副本以获得隐藏输入与 sudo 提示。
  if open -a Terminal "$RES/provision-cathe.command" >/dev/null 2>&1; then
    exit 0
  fi
  printf '无法自动打开 Terminal。请在「终端」中运行：\n  /bin/bash "%s/provision-cathe.sh"\n' "$RES" >&2
  exit 1
fi
exec /bin/bash "$RES/provision-cathe.sh" "$@"
EOF
chmod 755 "$MACOS/$EXE_NAME"

# ---------- 内嵌文件 ----------
install -m 755 "$SCRIPT_DIR/provision-cathe.sh" "$RES/provision-cathe.sh"
install -m 755 "$SCRIPT_DIR/provision-cathe.sh" "$RES/provision-cathe.command"
install -m 700 "$SCRIPT_DIR/rent-agent.sh" "$RES/rent-agent.sh"
install -m 700 "$SCRIPT_DIR/reset-macos.sh" "$RES/reset-macos.sh"
install -m 644 "$SCRIPT_DIR/com.cathe.rentagent.plist" "$RES/com.cathe.rentagent.plist"
install -m 755 "$SCRIPT_DIR/vendor/rustdesk-password-helper" "$RES/rustdesk-password-helper"
install -m 755 "$SCRIPT_DIR/vendor/jq-macos-arm64" "$RES/jq-macos-arm64"
install -m 644 "$SCRIPT_DIR/vendor/README.md" "$RES/VENDOR-NOTICES.md"
install -m 644 "$SCRIPT_DIR/vendor/jq-LICENSE.txt" "$RES/jq-LICENSE.txt"
if [[ -f "$REPO_ROOT/docs/mac-oneclick-installer.md" ]]; then
	install -m 644 "$REPO_ROOT/docs/mac-oneclick-installer.md" "$RES/README.md"
fi
printf '%s\n' "$VERSION" > "$RES/VERSION"
chmod 644 "$RES/VERSION"

SOURCE_COMMIT="unknown"
if command -v git >/dev/null 2>&1; then
	if SOURCE_COMMIT="$(git -C "$REPO_ROOT" rev-parse --short=12 HEAD 2>/dev/null)"; then
		if [[ -n "$(git -C "$REPO_ROOT" status --porcelain -- scripts/rent-agent docs/mac-oneclick-installer.md 2>/dev/null || true)" ]]; then
			SOURCE_COMMIT="${SOURCE_COMMIT}-dirty"
		fi
	else
		SOURCE_COMMIT="unknown"
	fi
fi

# 内嵌文件 BUILD-INFO（不含本机签名结果；签名结果写在外层 BUILD-INFO.txt 并随 zip 分发）。
cat > "$RES/BUILD-INFO.txt" <<EOF
name=$APP_NAME
version=$VERSION
build=$BUILD_ID
bundle_id=cn.mycathe.cathe-oneclick
entry=Contents/MacOS/$EXE_NAME (bash wrapper)
rent_agent_version=5.6.2
reset_version=reset-2026-12-24-preserveremote
rustdesk_version=1.5.5
source_commit=$SOURCE_COMMIT
rent_agent_sha256=$RENT_AGENT_SHA256
reset_sha256=$RESET_SHA256
helper_sha256=$HELPER_SHA256
jq_sha256=$JQ_SHA256
signing=see_sibling_BUILD-INFO.txt (ad-hoc only when built on macOS; never notarized)
EOF
chmod 644 "$RES/BUILD-INFO.txt"

# Resources 内部哈希清单（不包含自身）。
(
	cd "$RES"
	: > "SHA256SUMS.tmp"
	LC_ALL=C find . -type f ! -name 'SHA256SUMS' ! -name 'SHA256SUMS.tmp' | LC_ALL=C sort | while IFS= read -r f; do
		rel="${f#./}"
		printf '%s  %s\n' "$(sha256_file "$f")" "$rel" >> "SHA256SUMS.tmp"
	done
	mv -f "SHA256SUMS.tmp" "SHA256SUMS"
)
chmod 644 "$RES/SHA256SUMS"

# ---------- 签名（仅 macOS；不修改 helper/jq 文件）----------
SIGNING="unsigned (built on non-macOS; codesign was NOT run)"
if [[ "$(uname -s 2>/dev/null || true)" == "Darwin" ]]; then
	if command -v codesign >/dev/null 2>&1; then
		xattr -cr "$APP" >/dev/null 2>&1 || true
		if codesign --force --sign - "$APP" >"$WORK/codesign.log" 2>&1 && codesign --verify --strict "$APP" >>"$WORK/codesign.log" 2>&1; then
			SIGNING="ad-hoc (codesign --sign -; no Developer ID, not notarized)"
		else
			rm -rf "$APP/Contents/_CodeSignature" 2>/dev/null || true
			SIGNING="unsigned (codesign failed on this macOS host; see build log; NOT notarized)"
			sed -n '1,10p' "$WORK/codesign.log" >&2 || true
		fi
	else
		SIGNING="unsigned (codesign unavailable on this macOS host; NOT notarized)"
	fi
fi
# 再次确认 helper/jq 未被签名/打包流程改动。
verify_src "$RES/rustdesk-password-helper" "$HELPER_SHA256" "打包后 rustdesk-password-helper"
verify_src "$RES/jq-macos-arm64" "$JQ_SHA256" "打包后 jq-macos-arm64"

# ---------- 外层 BUILD-INFO / SHA256SUMS ----------
cat > "$STAGE/BUILD-INFO.txt" <<EOF
name=$APP_NAME
version=$VERSION
build=$BUILD_ID
bundle_id=cn.mycathe.cathe-oneclick
source_commit=$SOURCE_COMMIT
host_os=$(uname -s 2>/dev/null || printf unknown)
host_arch=$(uname -m 2>/dev/null || printf unknown)
signing=$SIGNING
rent_agent_version=5.6.2
reset_version=reset-2026-12-24-preserveremote
rustdesk_version=1.5.5
rustdesk_sha256=9ba7e31579d205f8e45aa2701f476f0bd42800f816a98167adec51202c98eb0a
rent_agent_sha256=$RENT_AGENT_SHA256
reset_sha256=$RESET_SHA256
helper_sha256=$HELPER_SHA256
jq_sha256=$JQ_SHA256
notes=manual_required_steps: UU Remote login, TCC grants, admin password 123456. No reset/wipe/delivery/rotate is invoked by the installer.
EOF
chmod 644 "$STAGE/BUILD-INFO.txt"

(
	cd "$STAGE"
	: > "SHA256SUMS.tmp"
	{
		LC_ALL=C find "$APP_NAME" -type f | LC_ALL=C sort
		printf '%s\n' BUILD-INFO.txt
	} | while IFS= read -r f; do
		printf '%s  %s\n' "$(sha256_file "$f")" "$f" >> "SHA256SUMS.tmp"
	done
	mv -f "SHA256SUMS.tmp" "SHA256SUMS"
)
chmod 644 "$STAGE/SHA256SUMS"

# ---------- zip ----------
rm -f "$OUTPUT" "$OUTPUT.sha256"
cd "$STAGE"
PY=""
if command -v python3 >/dev/null 2>&1 && python3 --version >/dev/null 2>&1; then
	PY="python3"
elif command -v python >/dev/null 2>&1 && python --version >/dev/null 2>&1; then
	PY="python"
fi
# 优先用 stdlib 打包器：统一写入 UTF-8 文件名标记和 Unix 权限位，避免 macOS Info-ZIP
# 与 Windows 解压器在中文 app 名/可执行位上的差异。
if [[ -n "$PY" ]]; then
	"$PY" "$SCRIPT_DIR/oneclick-zip.py" "$OUTPUT" "$STAGE" "$APP_NAME" BUILD-INFO.txt SHA256SUMS || die "Python 打包失败"
elif command -v zip >/dev/null 2>&1; then
	zip -qry "$OUTPUT" "$APP_NAME" BUILD-INFO.txt SHA256SUMS || die "zip 打包失败"
elif command -v ditto >/dev/null 2>&1; then
	ditto -c -k --sequesterRsrc --keepParent "$APP_NAME" "$OUTPUT" >/dev/null 2>&1 || die "ditto 打包失败"
	# ditto 只能包一个根；补上版本/签名信息到独立的 .txt，zip 外仍保留 .sha256。
	cp "$STAGE/BUILD-INFO.txt" "$OUTPUT.build-info.txt"
else
	die "没有 python3/python、zip 或 ditto，无法打包"
fi

ZIP_HASH="$(sha256_file "$OUTPUT")"
printf '%s  %s\n' "$ZIP_HASH" "$(basename "$OUTPUT")" > "$OUTPUT.sha256"
chmod 644 "$OUTPUT" "$OUTPUT.sha256"

say "构建完成"
say "  app version : $VERSION (build $BUILD_ID)"
say "  output zip  : $OUTPUT"
say "  sha256      : $ZIP_HASH"
say "  signing     : $SIGNING"
say "  source      : $SOURCE_COMMIT"
say "  metadata    : $(basename "$OUTPUT").sha256 / zip 内 BUILD-INFO.txt + SHA256SUMS"
