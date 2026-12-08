#!/usr/bin/env bash
set -euo pipefail

# Runs the Jest suites a pull request can affect, given its changed paths on stdin: suites that import a
# changed file, and suites that name one, since a test reading a workflow or config as text imports nothing
# Jest can trace. The whole suite and coverage run on every push to main.
changed=$(grep -v '^$' || true)
[ -n "$changed" ] || { echo "No changed files"; exit 0; }

# Nothing imports Jest, Babel, TypeScript or dependency config, so a change there reruns everything.
if grep -qE '^(package\.json|yarn\.lock|jest\.config\.ts|jest\.setup\.js|\.babelrc|tsconfig[^/]*\.json|scripts/ci/run-unit-tests\.sh|scripts/ci/run-jest-shard\.sh|patches/.*|__mocks__/.*)$' <<< "$changed"; then
  exec bash "${FULL_SUITE:-scripts/ci/run-unit-tests.sh}"
fi

paths=()
while IFS= read -r file; do
  name=$(basename "$file")
  # A deleted or renamed file is imported without its extension, so search for the bare name.
  if [ -f "$file" ]; then paths+=("$file"); else name=${name%.*}; fi
  [ -n "$name" ] || continue
  while IFS= read -r reader; do paths+=("$reader"); done < <(git grep -lF -e "$name" -- '*.test.ts' '*.test.tsx' '*.test.js' || true)
done <<< "$changed"
[ "${#paths[@]}" -gt 0 ] || { echo "No changed file is left to test"; exit 0; }

selection=$(yarn --silent test --findRelatedTests "${paths[@]}" --listTests --json --maxWorkers=2)
selected=$(node -e '
  const tests = JSON.parse(require("fs").readFileSync(0, "utf8"));
  if (!Array.isArray(tests) || tests.some(test => typeof test !== "string" || /[\r\n]/.test(test))) {
    throw new Error("Invalid Jest selection");
  }
  process.stdout.write(tests.join("\n"));
' <<< "$selection")
[ -n "$selected" ] || { echo "::notice::No related Jest suites for this change"; exit 0; }

results=$(mktemp)
trap 'rm -f "$results"' EXIT
run_selected() {
  local expected=$1
  shift
  : > "$results"
  yarn test "$@" --json --outputFile="$results"
  node scripts/ci/assert-jest-complete.mjs "$results"
  local suites
  suites=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).numTotalTestSuites' "$results")
  [ "$suites" -eq "$expected" ] || { echo "::error::Jest ran $suites of $expected selected suites"; return 1; }
}

# Isolate the extended dApp suite as the full unit runner does.
dapp="$(pwd -P)/src/lib/miden/back/dapp.extended.test.ts"
remaining=()
run_dapp=false
while IFS= read -r test; do
  if [ "$test" = "$dapp" ]; then run_dapp=true; else remaining+=("$test"); fi
done <<< "$selected"

if [ "${#remaining[@]}" -gt 0 ]; then
  run_selected "${#remaining[@]}" --runTestsByPath "${remaining[@]}" --maxWorkers=6
fi
if "$run_dapp"; then
  run_selected 1 --runTestsByPath "$dapp" --runInBand
fi
