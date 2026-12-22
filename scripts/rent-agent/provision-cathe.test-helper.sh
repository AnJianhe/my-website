#!/bin/bash
# Test-only stand-in for the installed arm64 setuid helper (cannot execute Mach-O on Windows/Linux CI).
set -u
line="$(cat)"
if [[ ! "$line" =~ ^[0-9a-f]{12}$ ]]; then
  printf 'bad helper input\n' >&2
  exit 65
fi
if [[ "${MOCK_HELPER_EXIT:-0}" != "0" ]]; then exit "${MOCK_HELPER_EXIT}"; fi
printf '%s\n' "${MOCK_HELPER_OUTPUT:-Done!}"
