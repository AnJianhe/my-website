#!/bin/bash
# 在 macOS 上把源码编译成本地原生 App（需要 Xcode Command Line Tools 的 swiftc）。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$HERE/CATHE RENTAL.app"
TMP="$HERE/.build-console.$$"
cleanup() { /bin/rm -rf -- "$TMP"; }
trap cleanup EXIT

if [ "$(uname -s)" != "Darwin" ]; then
	printf '%s\n' '仅支持在 macOS 上编译（需要 swiftc 与 SwiftUI/AppKit）。' >&2
	exit 3
fi
if ! command -v swiftc >/dev/null 2>&1; then
	printf '%s\n' '缺少 swiftc。请在 Mac 安装 Xcode Command Line Tools 后重试：xcode-select --install' >&2
	exit 3
fi
if [ -d "$OUT" ]; then
	printf '目标已存在：%s（不会覆盖；请先自行移走旧 App）\n' "$OUT" >&2
	exit 1
fi
if [ ! -f "$HERE/RentConsoleApp.swift" ] || [ ! -f "$HERE/ConsoleRuntime.swift" ] || [ ! -f "$HERE/ManagementViews.swift" ] || [ ! -f "$HERE/PrivilegedAuthorization.swift" ] || [ ! -f "$HERE/Info.plist" ]; then
  printf '%s\n' '缺少 Swift 源文件（RentConsoleApp.swift / ConsoleRuntime.swift / ManagementViews.swift / PrivilegedAuthorization.swift）或 Info.plist。' >&2
	exit 1
fi
SWIFT_SOURCES=("$HERE"/*.swift)

APP="$TMP/CATHE RENTAL.app"
/bin/mkdir -p "$APP/Contents/MacOS"
/bin/cp "$HERE/Info.plist" "$APP/Contents/Info.plist"

# 失败时由 trap 清理临时目录，不会留下半个 CATHE RENTAL.app 阻塞重试。
# 部署目标 macOS 13；Swift 5 语言模式（避免新版工具链默认 Swift 6 严格并发差异）。
TARGET_ARCH="${RENT_CONSOLE_ARCH:-$(uname -m)}"
case "$TARGET_ARCH" in
	arm64 | x86_64) ;;
	*) printf '不支持的 RENT_CONSOLE_ARCH：%s（只接受 arm64 或 x86_64）\n' "$TARGET_ARCH" >&2; exit 3 ;;
esac
swiftc -parse-as-library -swift-version 5 -O -target "${TARGET_ARCH}-apple-macos13.0" \
	-framework SwiftUI -framework Foundation -framework AppKit \
	"${SWIFT_SOURCES[@]}" -o "$APP/Contents/MacOS/RentConsole"
/usr/bin/codesign --force --sign - --timestamp=none "$APP"
/usr/bin/codesign --verify --deep --strict "$APP"
/bin/mv "$APP" "$OUT"
trap - EXIT
cleanup
printf '已编译并临时签名：%s\n' "$OUT"
printf '未做 Apple 公证；如需分发请使用 Developer ID 正式签名并公证。\n'
