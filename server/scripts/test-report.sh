#!/bin/sh
# Run one server test suite with coverage + JUnit output for the CI report.
#   sh scripts/test-report.sh <suite> [node --test flags…] <test glob>
# Writes $REPORTS/tests/<suite>.xml and $REPORTS/coverage/<suite>/ (default ../reports).
# Coverage follows the Flow server processes the tests start (c8 sets NODE_V8_COVERAGE).
set -e
suite=$1
shift
out=${REPORTS:-../reports}
mkdir -p "$out/tests"
TZ=UTC exec npx c8 --all --include 'src/**' \
  --reporter=json --reporter=json-summary --reporter=text-summary \
  --report-dir="$out/coverage/$suite" --temp-directory="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/flow-v8-$suite" \
  node --test --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=junit --test-reporter-destination="$out/tests/$suite.xml" "$@"
