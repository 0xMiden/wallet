#!/bin/bash
# Runs the Borrow batches on a local copy of Base and of Ethereum, at the same time. No transaction goes to a live chain.
#   scripts/dev/borrow/fork/run.sh                       both chains, all scenarios
#   scripts/dev/borrow/fork/run.sh base                  one chain
#   scripts/dev/borrow/fork/run.sh ethereum sell,close   one chain, some scenarios
# It needs Foundry (anvil and cast). BASE_RPC and ETHEREUM_RPC replace the public nodes.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../../.." && pwd)"
FOUNDRY="${FOUNDRY_BIN:-$HOME/.foundry/bin}"
OUT="$(mktemp -d)"
PIDS=()
stop() {
  for pid in ${PIDS[@]+"${PIDS[@]}"}; do kill "$pid" 2>/dev/null; done
  rm -rf "$OUT"
}
trap stop EXIT

# The batches need no Miden SDK and no Coinbase SDK, and neither one loads here.
mkdir "$OUT/stub"
for file in index lazy; do echo 'module.exports = {};' > "$OUT/stub/$file.js"; done
"$REPO/node_modules/.bin/esbuild" "$HERE/fork.ts" --bundle --platform=node --format=esm --target=node22 \
  --main-fields=module,main --outfile="$OUT/fork.mjs" --alias:lib="$REPO/src/lib" --alias:app="$REPO/src/app" \
  --alias:@coinbase/cdp-sdk="$OUT/stub" --alias:@miden-sdk/miden-sdk="$OUT/stub" --log-level=error \
  --banner:js='import{createRequire as __cr}from"node:module";const require=__cr(import.meta.url);' || exit 1

free_port() {
  node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'
}

start() {
  local name=$1 rpc=$2 block
  PORT=$(free_port)
  block=$(($("$FOUNDRY/cast" block-number --rpc-url "$rpc") - 5))
  GAS_PRICE=$("$FOUNDRY/cast" gas-price --rpc-url "$rpc")
  "$FOUNDRY/anvil" --fork-url "$rpc" --fork-block-number "$block" --hardfork prague --host 127.0.0.1 --port "$PORT" \
    --no-rate-limit --accounts 1 > "$OUT/anvil-$name.log" 2>&1 &
  PIDS+=($!)
  echo "[$name] block $block, port $PORT"
  for _ in $(seq 1 80); do
    "$FOUNDRY/cast" chain-id --rpc-url "http://127.0.0.1:$PORT" > /dev/null 2>&1 && return 0
    sleep 0.25
  done
  echo "[$name] the local node did not start"
  tail -5 "$OUT/anvil-$name.log"
  return 1
}

CHAINS=${1:-base ethereum}
RUNS=()
for name in $CHAINS; do
  case "$name" in
    base) rpc=${BASE_RPC:-https://base-rpc.publicnode.com} ;;
    ethereum) rpc=${ETHEREUM_RPC:-https://ethereum-rpc.publicnode.com} ;;
    *) echo "Unknown chain $name"; exit 1 ;;
  esac
  start "$name" "$rpc" || exit 1
  node "$OUT/fork.mjs" "$name" "$PORT" "$GAS_PRICE" "${2:-}" &
  RUNS+=($!)
done
STATUS=0
for pid in "${RUNS[@]}"; do wait "$pid" || STATUS=1; done
exit $STATUS
