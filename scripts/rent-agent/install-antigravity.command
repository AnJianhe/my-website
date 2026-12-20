#!/bin/bash
# 从随包官方 DMG 离线安装 Google Antigravity 两个应用。
set -uo pipefail
umask 077
HERE="$(cd "$(dirname "$0")" && pwd)"
work=''
mounted=0
cleanup() {
    if [ "$mounted" = 1 ]; then /usr/bin/hdiutil detach "$work/mount" -quiet >/dev/null 2>&1 || true; fi
    [ -z "$work" ] || /bin/rm -rf -- "$work"
}
trap cleanup EXIT
admin_run() {
    /usr/bin/osascript - "$@" <<'APPLESCRIPT'
on run argv
    set commandText to ""
    repeat with oneArgument in argv
        set commandText to commandText & quoted form of (contents of oneArgument) & " "
    end repeat
    do shell script commandText with administrator privileges
end run
APPLESCRIPT
}
install_one() {
    local label="$1" file="$2" expected="$3" hash="$4" app dest actual
    printf '\n安装 %s（离线）...\n' "$label"
    [ -f "$file" ] || { printf '缺少安装镜像：%s\n' "$file" >&2; return 1; }
    actual="$(/usr/bin/shasum -a 256 "$file" | /usr/bin/awk '{print $1}')"
    [ "$actual" = "$hash" ] || { printf '镜像校验失败，拒绝安装。\n' >&2; return 1; }
    /usr/bin/hdiutil attach "$file" -nobrowse -readonly -mountpoint "$work/mount" -quiet || return 1
    mounted=1
    app="$work/mount/$expected"
    if [ ! -d "$app" ] || ! /usr/bin/codesign --verify --deep --strict "$app" >/dev/null 2>&1; then
        printf '%s：找不到预期应用或签名无效。\n' "$label" >&2; return 1
    fi
    actual="$(/usr/bin/codesign -dv --verbose=4 "$app" 2>&1 | /usr/bin/sed -n 's/^TeamIdentifier=//p')"
    [ "$actual" = EQHXZ8M8AV ] || { printf '%s：Google Team ID 不匹配，拒绝安装。\n' "$label" >&2; return 1; }
    dest="/Applications/$expected"
    if [ -e "$dest" ]; then
        if /usr/bin/codesign --verify --deep --strict "$dest" >/dev/null 2>&1 && [ "$(/usr/bin/codesign -dv --verbose=4 "$dest" 2>&1 | /usr/bin/sed -n 's/^TeamIdentifier=//p')" = EQHXZ8M8AV ]; then
            printf '%s 已存在，保留现有版本。\n' "$label"
        else
            printf '%s 已存在但签名不符，不覆盖。\n' "$dest" >&2; return 1
        fi
    else
        admin_run /usr/bin/ditto "$app" "$dest" || { printf '%s 系统安装失败。\n' "$label" >&2; return 1; }
        /usr/bin/codesign --verify --deep --strict "$dest" >/dev/null 2>&1 || { printf '%s 安装后校验失败。\n' "$label" >&2; return 1; }
        printf '%s 已安装到 %s。\n' "$label" "$dest"
    fi
    /usr/bin/hdiutil detach "$work/mount" -quiet || return 1
    mounted=0
}
[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || { printf '仅支持 Apple Silicon macOS。\n' >&2; exit 1; }
work="$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/antigravity-install.XXXXXXXX")" || exit 1
/bin/mkdir "$work/mount" || exit 1
rc=0
install_one 'Google Antigravity IDE' "$HERE/antigravity/Antigravity-IDE-arm64.dmg" 'Antigravity IDE.app' '567d707eab46ac554effe2aaa316a62294d41c185afec6ea342dc00ad87cd832' || rc=1
if [ "$mounted" = 1 ]; then /usr/bin/hdiutil detach "$work/mount" -quiet || exit 1; mounted=0; fi
install_one 'Google Antigravity 桌面端' "$HERE/antigravity/Antigravity-Desktop-arm64.dmg" 'Antigravity.app' 'b09381027574fc6a62a7fe1c4ea626007212fbe8084797116469e3c7701f1f58' || rc=1
exit "$rc"
