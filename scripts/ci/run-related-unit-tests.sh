#!/usr/bin/env bash
set -euo pipefail

# Runs the Jest suites a pull request can affect, given its changed paths on stdin: suites that import a
# changed file, and suites that name one, since a test reading a workflow or config as text imports nothing
# Jest can trace. The whole suite and coverage run on every push to main.
changed=$(grep -v '^$' || true)
[ -n "$changed" ] || { echo "No changed files"; exit 0; }

paths=()
while IFS= read -r file; do
  if [ -f "$file" ]; then paths+=("$file"); fi
  while IFS= read -r reader; do paths+=("$reader"); done < <(git grep -lF -e "$(basename "$file")" -- '*.test.ts' '*.test.tsx' || true)
done <<< "$changed"
[ "${#paths[@]}" -gt 0 ] || { echo "No changed file is left to test"; exit 0; }

results=$(mktemp)
trap 'rm -f "$results"' EXIT
yarn test --findRelatedTests "${paths[@]}" --passWithNoTests --maxWorkers=6 --json --outputFile="$results"
suites=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).numTotalTestSuites' "$results")
if [ "$suites" != 0 ]; then node scripts/ci/assert-jest-complete.mjs "$results"; fi
