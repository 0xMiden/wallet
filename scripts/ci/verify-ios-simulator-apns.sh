#!/usr/bin/env bash
set -euo pipefail

app=${1:?expected a Wallet simulator app}
executable="$app/App"
test "$(xcrun lipo -archs "$executable")" = arm64
codesign --verify --deep --strict "$app"

# Xcode links simulator entitlements into the executable rather than its signature.
read -r offset size < <(xcrun otool -l "$executable" | awk '
  $1 == "sectname" {entitlements = $2 == "__entitlements"}
  entitlements && $1 == "segname" {in_text = $2 == "__TEXT"}
  entitlements && in_text && $1 == "size" {size = $2}
  entitlements && in_text && $1 == "offset" {print $2, size}
')
[[ "$offset" =~ ^[0-9]+$ && "$size" =~ ^0x[[:xdigit:]]+$ ]]
entitlements=$(mktemp)
trap 'unlink "$entitlements"' EXIT
dd if="$executable" of="$entitlements" bs=1 skip="$offset" count="$((size))" 2>/dev/null
test "$(/usr/libexec/PlistBuddy -c 'Print :aps-environment' "$entitlements")" = development
