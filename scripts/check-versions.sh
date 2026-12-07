#!/usr/bin/env bash
# Verify that all plugin version sources agree. Exits non-zero if any disagree.
set -euo pipefail
cd "$(dirname "$0")/.."
command -v jq >/dev/null 2>&1 || { echo "error: jq is required (brew install jq)" >&2; exit 2; }
read_version() {
  local value
  if ! value=$(jq -er "$2 | select(type == \"string\") | select(length > 0)" "$1"); then
    echo "FAIL: $1 must contain a nonempty string version at $2." >&2
    return 1
  fi
  printf '%s' "$value"
}
v_pkg=$(read_version package.json '.version')
v_mkt=$(read_version marketplace.json '.plugins[0].version')
v_man=$(read_version openclaw.plugin.json '.version')
printf "%-24s %s\n" "package.json" "$v_pkg" "marketplace.json" "$v_mkt" "openclaw.plugin.json" "$v_man"
if [ "$(printf '%s\n' "$v_pkg" "$v_mkt" "$v_man" | sort -u | wc -l | tr -d ' ')" != "1" ]; then
  echo "FAIL: version sources disagree." >&2; exit 1
fi
if [ "$#" -gt 0 ] && [ "$1" != "v$v_pkg" ]; then
  echo "FAIL: tag $1 does not match committed version v$v_pkg." >&2
  exit 1
fi
echo "OK: all version sources agree on $v_pkg"
