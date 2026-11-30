#!/usr/bin/env bash
set -euo pipefail

# Runs the selector against this checkout with a stub yarn that records its arguments.
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
cat > "$work/bin/yarn" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$YARN_ARGS"
for arg in "$@"; do case "$arg" in --outputFile=*) out=${arg#--outputFile=} ;; esac; done
printf '{"numTotalTestSuites":0}' > "$out"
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
echo "related unit test selection ok"
