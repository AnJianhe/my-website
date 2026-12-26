# provision-cathe.test-env.sh — 离线 mock（由 provision-cathe.test.cjs 通过 BASH_ENV 加载）
# 只用于测试：不访问真实 Mac 系统/网络，不安装真实系统组件。
uname() {
  case "${1:-}" in
    -s) printf '%s\n' "${MOCK_UNAME_S:-Darwin}" ;;
    -m) printf '%s\n' "${MOCK_UNAME_M:-arm64}" ;;
    *) printf '%s\n' "${MOCK_UNAME_S:-Darwin}" ;;
  esac
}
sw_vers() { printf '%s\n' "${MOCK_MACOS_VERSION:-15.2}"; }
id() {
  case "${1:-}" in
    -un) printf '%s\n' "${MOCK_USER_NAME:-tester}" ;;
    -u) printf '%s\n' "${MOCK_UID:-501}" ;;
    -Gn) printf '%s\n' "${MOCK_GROUPS:-staff admin}" ;;
    *) command /usr/bin/id "$@" ;;
  esac
}
dscl() { printf '%s\n' "${MOCK_DSCL_OUT:-}"; }
ioreg() { cat "$MOCK_IOREG_FILE"; }
sysctl() { printf '%s\n' "${MOCK_MODEL:-Mac16,10}"; }
jq() {
  # node 是原生 Windows 进程；BASH_ENV 取消了 MSYS 路径转换，需显式把存在的 MSYS 路径转回 Windows 路径。
  local -a conv=()
  local a
  for a in "$@"; do
    if command -v cygpath >/dev/null 2>&1 && [[ "$a" == /* ]] && [[ -e "$a" ]]; then
      conv+=("$(cygpath -w "$a")")
    else
      conv+=("$a")
    fi
  done
  node "$MOCK_JQ_TOOL" "${conv[@]}"
}
sha256sum() {
  local -a conv=()
  local a
  for a in "$@"; do
    if command -v cygpath >/dev/null 2>&1 && [[ "$a" == /* ]] && [[ -e "$a" ]]; then
      conv+=("$(cygpath -w "$a")")
    else
      conv+=("$a")
    fi
  done
  node "$MOCK_SHA_TOOL" "${conv[@]}"
}
osascript() { printf 'OSASCRIPT %s\n' "$*" >> "$MOCK_CALL_LOG"; return 0; }
plutil() { printf 'PLUTIL %s\n' "$*" >> "$MOCK_CALL_LOG"; return 0; }
openssl() {
  if [[ "${1:-}" == "rand" ]]; then printf '%s\n' "${MOCK_HELPER_PW:-a1b2c3d4e5f6}"; return 0; fi
  return 1
}
sqlite3() {
  printf 'SQLITE3 %s\n' "$*" >> "$MOCK_CALL_LOG"
  [[ "${MOCK_TCC_QUERY_FAIL:-0}" == "1" ]] && return 1
  printf '%s\n' "${MOCK_TCC_ROWS:-}"
  return 0
}
tccutil() { printf 'TCCUTIL %s\n' "$*" >> "$MOCK_CALL_LOG"; return 1; }
defaults() {
  if [[ "${1:-}" == "read" && -n "${MOCK_RUSTDESK_INSTALLED_VERSION:-}" ]]; then
    printf '%s\n' "$MOCK_RUSTDESK_INSTALLED_VERSION"
    return 0
  fi
  return 1
}
open() {
  printf 'OPEN %s\n' "$*" >> "$MOCK_CALL_LOG"
  if [[ -n "${CATHE_IPC_PATH:-}" ]]; then
    mkdir -p "$(dirname "$CATHE_IPC_PATH")"
    : > "$CATHE_IPC_PATH"
  fi
  return 0
}
ditto() {
  printf 'DITTO %s -> %s\n' "$1" "$2" >> "$MOCK_CALL_LOG"
  cp -R "$1" "$2"
}
hdiutil() {
  printf 'HDIUTIL %s\n' "$*" >> "$MOCK_CALL_LOG"
  if [[ "${1:-}" == "attach" ]]; then
    local prev="" a mnt=""
    for a in "$@"; do
      if [[ "$prev" == "-mountpoint" ]]; then mnt="$a"; fi
      prev="$a"
    done
    [[ -n "$mnt" ]] || return 1
    mkdir -p "$mnt/RustDesk.app/Contents/MacOS"
    printf '#!/bin/bash\nexit 0\n' > "$mnt/RustDesk.app/Contents/MacOS/rustdesk"
    chmod 755 "$mnt/RustDesk.app/Contents/MacOS/rustdesk"
    printf '%s\n' '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>1.5.5</string></dict></plist>' > "$mnt/RustDesk.app/Contents/Info.plist"
    return 0
  fi
  return 0
}
launchctl() {
  printf 'LAUNCHCTL %s\n' "$*" >> "$MOCK_CALL_LOG"
  case "${1:-}" in
    print) [[ "${MOCK_LAUNCHCTL_PRINT_FAIL:-0}" == "1" ]] && return 1; return 0 ;;
    bootstrap) [[ "${MOCK_LAUNCHCTL_BOOTSTRAP_FAIL:-0}" == "1" ]] && return 1; return 0 ;;
    bootout|enable|kickstart) return 0 ;;
    *) return 0 ;;
  esac
}
sudo() {
  printf 'SUDO %s\n' "$*" >> "$MOCK_CALL_LOG"
  [[ "${1:-}" == "-v" ]] && return 0
  local cmd="${1:-}"; shift || true
  case "$cmd" in
    install)
      local is_dir=0 mode=755 src="" dest=""
      local -a rest=()
      while [[ $# -gt 0 ]]; do
        case "$1" in
          -d) is_dir=1; shift ;;
          -o|-g) shift 2 ;;
          -m) mode="$2"; shift 2 ;;
          -*) shift ;;
          *) rest+=("$1"); shift ;;
        esac
      done
      if [[ "$is_dir" -eq 1 ]]; then
        mkdir -p "${rest[0]:-}" || return 1
        chmod "$mode" "${rest[0]:-}" 2>/dev/null || true
        return 0
      fi
      src="${rest[0]:-}"; dest="${rest[1]:-}"
      [[ -n "$src" && -n "$dest" ]] || return 1
      if [[ "$mode" == "4755" ]]; then
        cp "$MOCK_FAKE_HELPER_SRC" "$dest" || return 1
        chmod 755 "$dest" || return 1
      else
        cp "$src" "$dest" || return 1
        chmod "${mode:-755}" "$dest" 2>/dev/null || true
      fi
      return 0
      ;;
    chown) return 0 ;;
    /usr/sbin/sysadminctl)
      printf 'SYSADMINCTL %s\n' "$*" >> "$MOCK_CALL_LOG"
      return "${MOCK_SYSADMINCTL_RC:-0}"
      ;;
    *) "$cmd" "$@" ;;
  esac
}
curl() {
  {
    printf 'CURL_ARGV'
    local a
    for a in "$@"; do printf ' <%s>' "$a"; done
    printf '\n'
  } >> "$MOCK_CALL_LOG"
  local cfg="" out="" url="" want_cfg=0 want_out=0
  for a in "$@"; do
    if [[ $want_cfg -eq 1 ]]; then cfg="$a"; want_cfg=0; continue; fi
    if [[ $want_out -eq 1 ]]; then out="$a"; want_out=0; continue; fi
    case "$a" in
      -K|--config) want_cfg=1 ;;
      -o|--output) want_out=1 ;;
      http://*|https://*) url="$a" ;;
    esac
  done
  if [[ -n "$cfg" ]]; then
    local hdr body bodyfile cfgmode dirmode count mode status
    url="$(sed -n 's/^url = "\(.*\)"$/\1/p' "$cfg" | head -n 1)"
    hdr="$(sed -n 's/^header = "x-enroll-code: \(.*\)"$/\1/p' "$cfg" | head -n 1)"
    body="$(sed -n 's/^data-binary = "@\(.*\)"$/\1/p' "$cfg" | head -n 1)"
    cfgmode="$(stat -c '%a' "$cfg" 2>/dev/null || stat -f '%Lp' "$cfg" 2>/dev/null || echo unknown)"
    dirmode="$(stat -c '%a' "$(dirname "$cfg")" 2>/dev/null || stat -f '%Lp' "$(dirname "$cfg")" 2>/dev/null || echo unknown)"
    printf 'ENROLL_URL %s\nENROLL_HEADER %s\nENROLL_BODYFILE %s\nENROLL_CFG_MODE %s\nENROLL_CFG_DIR_MODE %s\n' "$url" "$hdr" "$body" "$cfgmode" "$dirmode" >> "$MOCK_CALL_LOG"
    if [[ -n "$body" && -f "$body" ]]; then
      printf 'ENROLL_BODY ' >> "$MOCK_CALL_LOG"
      cat "$body" >> "$MOCK_CALL_LOG"
      printf '\n' >> "$MOCK_CALL_LOG"
    fi
    count=0
    [[ -f "$MOCK_ENROLL_COUNT" ]] && count="$(cat "$MOCK_ENROLL_COUNT")"
    count=$((count + 1))
    printf '%s' "$count" > "$MOCK_ENROLL_COUNT"
    printf 'ENROLL_ATTEMPT %s\n' "$count" >> "$MOCK_CALL_LOG"
    mode="${MOCK_ENROLL_MODE:-success}"
    case "$mode" in
      transport-fail)
        printf 'curl: (7) mock connect failure\n' >&2
        return 7
        ;;
      transport-then-success)
        if [[ "$count" -eq 1 ]]; then printf 'curl: (7) mock connect failure\n' >&2; return 7; fi
        status=200; bodyfile="$MOCK_ENROLL_SUCCESS_FILE"
        ;;
      503-then-success)
        if [[ "$count" -eq 1 ]]; then status=503; bodyfile="$MOCK_ENROLL_ERROR_FILE"; else status=200; bodyfile="$MOCK_ENROLL_SUCCESS_FILE"; fi
        ;;
      503-then-409)
        if [[ "$count" -eq 1 ]]; then status=503; bodyfile="$MOCK_ENROLL_ERROR_FILE"; else status=409; bodyfile="$MOCK_ENROLL_ERROR_FILE"; fi
        ;;
      success)
        status=200; bodyfile="$MOCK_ENROLL_SUCCESS_FILE"
        ;;
      *)
        status="$mode"; bodyfile="$MOCK_ENROLL_ERROR_FILE"
        ;;
    esac
    printf 'ENROLL_STATUS %s\n' "$status" >> "$MOCK_CALL_LOG"
    cat "$bodyfile" > "$out" || return 23
    printf '%s' "$status"
    return 0
  fi
  case "$url" in
    */rent/agent/rent-agent.sh)
      if [[ "${MOCK_AGENT_DOWNLOAD_FAIL:-}" == "rent" ]]; then printf 'curl: (22) mock rent-agent download failure\n' >&2; return 22; fi
      cp "$MOCK_RENT_AGENT_SRC" "$out" || return 23
      ;;
    */rent/agent/reset-macos.sh)
      if [[ "${MOCK_AGENT_DOWNLOAD_FAIL:-}" == "reset" ]]; then printf 'curl: (22) mock reset download failure\n' >&2; return 22; fi
      cp "$MOCK_RESET_SRC" "$out" || return 23
      ;;
    *rustdesk-1.5.5-aarch64.dmg)
      if [[ "${MOCK_RUSTDESK_DOWNLOAD_FAIL:-}" == "1" ]]; then printf 'curl: (28) mock dmg timeout\n' >&2; return 28; fi
      printf 'mock rustdesk dmg bytes\n' > "$out" || return 23
      ;;
    *)
      printf 'curl mock: unexpected URL %s\n' "$url" >&2
      return 22
      ;;
  esac
  printf 'DOWNLOAD_URL %s\n' "$url" >> "$MOCK_CALL_LOG"
  printf 'DOWNLOAD_OUT %s\n' "$out" >> "$MOCK_CALL_LOG"
  return 0
}
