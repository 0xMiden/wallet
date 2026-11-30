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

results=$(mktemp)
trap 'rm -f "$results"' EXIT
yarn test --findRelatedTests "${paths[@]}" --passWithNoTests --maxWorkers=6 --json --outputFile="$results"
suites=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).numTotalTestSuites' "$results")
if [ "$suites" != 0 ]; then node scripts/ci/assert-jest-complete.mjs "$results"; else echo "::notice::No related Jest suites for this change"; fi
