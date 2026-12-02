#!/usr/bin/env bash
set -euo pipefail

products=ios/App/build/Build/Products/Debug-iphonesimulator
archive="${RUNNER_TEMP:?}/ios-e2e-app.tar.gz"

case "${1:-}" in
  pack)
    test -s "$products/App.app/Info.plist"
    test -x "$products/App.app/App"
    tar -czf "$archive" -C "$products" App.app
    ;;
  restore)
    unpacked=$(mktemp -d "$RUNNER_TEMP/ios-e2e-app.XXXXXX")
    trap 'rm -rf "$unpacked"' EXIT
    tar -xzf "$archive" -C "$unpacked"
    test -s "$unpacked/App.app/Info.plist"
    test -x "$unpacked/App.app/App"
    mkdir -p "$products"
    test ! -e "$products/App.app"
    mv "$unpacked/App.app" "$products/App.app"
    ;;
  *)
    echo "Usage: $0 pack|restore" >&2
    exit 2
    ;;
esac
