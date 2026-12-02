#!/bin/sh
# Merge the raw V8 coverage of every suite run by test-report.sh into one
# report: $REPORTS/coverage/server/ (default REPORTS=../reports).
# Merging raw data is what makes a branch covered by one suite and reported
# as "never ran" by another count as covered.
set -e
out=${REPORTS:-../reports}
all="${TMPDIR:-/tmp}/flow-v8-all-$$"
mkdir -p "$all"
for d in "$out"/v8/*/; do cp "$d"*.json "$all"/ 2>/dev/null || true; done
npx c8 report --all --include 'src/**' --temp-directory="$all" \
  --reporter=json --reporter=json-summary --reporter=text-summary --report-dir="$out/coverage/server"
rm -rf "$all"
