#!/usr/bin/env bash
set -euo pipefail

# Runs the selector against this checkout with a stub yarn that records its arguments.
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
cat > "$work/bin/yarn" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$@" >> "$YARN_ARGS"
for arg in "$@"; do
  case "$arg" in
    --listTests) printf '%s\n' "${JEST_SELECTION:-[]}"; exit 0 ;;
    --outputFile=*) out=${arg#--outputFile=} ;;
  esac
done
printf '{"numTotalTestSuites":1,"numPassedTestSuites":1,"numFailedTestSuites":0,"numPendingTestSuites":0,"wasInterrupted":false}' > "$out"
STUB
chmod +x "$work/bin/yarn"
export PATH="$work/bin:$PATH" YARN_ARGS="$work/args"

: > "$YARN_ARGS"
printf '\n' | bash scripts/ci/run-related-unit-tests.sh
[ ! -s "$YARN_ARGS" ] || { echo "ran Jest with no changed files"; exit 1; }

printf '%s\n' src/lib/i18n/index.ts .github/workflows/pr.yml src/removed-file.ts \
  | bash scripts/ci/run-related-unit-tests.sh
grep -qx -- --findRelatedTests "$YARN_ARGS"
grep -qx src/lib/i18n/index.ts "$YARN_ARGS"
# A suite that reads the workflow as text, which no import graph links to it.
grep -qx scripts/badge-data.test.ts "$YARN_ARGS"
! grep -q removed-file "$YARN_ARGS" || { echo "passed a deleted file to Jest"; exit 1; }
# A dependency or test-config change reruns the whole suite.
printf '#!/usr/bin/env bash\necho full > "$YARN_ARGS"\n' > "$work/full.sh"
for config in package.json yarn.lock jest.setup.js tsconfig.json; do
  : > "$YARN_ARGS"
  printf '%s\n' src/lib/i18n/index.ts "$config" | FULL_SUITE="$work/full.sh" bash scripts/ci/run-related-unit-tests.sh
  grep -qx full "$YARN_ARGS" || { echo "$config did not run the full suite"; exit 1; }
done

# A deleted file is found through importers that name it without its extension.
: > "$YARN_ARGS"
printf '%s\n' src/lib/command-ai/moved-away/redactor.ts | bash scripts/ci/run-related-unit-tests.sh
grep -qx scripts/command-ai-eval/help-service.test.ts "$YARN_ARGS" || { echo "missed the importers of a deleted file"; exit 1; }
# The extended dApp suite runs in its own process, with all other selected suites preserved.
: > "$YARN_ARGS"
ordinary="$(pwd -P)/scripts/badge-data.test.ts"
extended="$(pwd -P)/src/lib/miden/back/dapp.extended.test.ts"
printf '%s\n' src/lib/i18n/index.ts | JEST_SELECTION="[\"$ordinary\",\"$extended\"]" bash scripts/ci/run-related-unit-tests.sh
[ "$(grep -cx -- --runTestsByPath "$YARN_ARGS")" -eq 2 ]
grep -qx -- --runInBand "$YARN_ARGS"
grep -qx -- "$ordinary" "$YARN_ARGS"
grep -qx -- "$extended" "$YARN_ARGS"
echo "related unit test selection ok"
