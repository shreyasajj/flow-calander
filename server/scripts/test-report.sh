#!/bin/sh
# Run one server test suite with coverage + JUnit output for the CI report.
#   sh scripts/test-report.sh <suite> [node --test flags…] <test glob>
# Writes $REPORTS/tests/<suite>.xml, $REPORTS/coverage/<suite>/ and the raw V8
# coverage in $REPORTS/v8/<suite>/ (default REPORTS=../reports). Coverage follows
# the Flow server processes the tests start (c8 sets NODE_V8_COVERAGE).
# scripts/merge-coverage.sh combines the raw data of every suite.
suite=$1
shift
out=${REPORTS:-../reports}
raw="$out/v8/$suite"
mkdir -p "$out/tests"
TZ=UTC npx c8 --all --include 'src/**' \
  --reporter=json --reporter=json-summary --reporter=text-summary \
  --report-dir="$out/coverage/$suite" --temp-directory="$raw" \
  node --test --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=junit --test-reporter-destination="$out/tests/$suite.xml" "$@"
status=$?
# Keep only this server's own files in the raw data (it is uploaded between CI jobs).
node --input-type=module -e "
  import fs from 'node:fs';
  const src = new URL('./src/', 'file://' + process.cwd() + '/').href;
  for (const f of fs.readdirSync(process.argv[1])) {
    const p = process.argv[1] + '/' + f;
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    data.result = data.result.filter((r) => r.url.startsWith(src));
    delete data['source-map-cache'];
    if (data.result.length) fs.writeFileSync(p, JSON.stringify(data)); else fs.rmSync(p);
  }" "$raw"
exit $status
