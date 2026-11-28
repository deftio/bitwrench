#!/usr/bin/env bash
#
# Run GitHub's CodeQL scan locally, before the release, with the same engine,
# query suite and config the Actions workflow uses.
#
# Mirrors .github/workflows/codeql-analysis.yml:
#   codeql database create  (language: javascript, config: .github/codeql/codeql-config.yml)
#   codeql database analyze (the default code-scanning suite, plus alert suppression)
# then prints every finding as file:line, rule and message, and exits 1 if any
# finding is not suppressed by a `// codeql[rule-id] reason` comment in source,
# or if the extractor could not parse a file (an unparsed file is unscanned).
#
# Why: the loop before this was edit -> release -> wait for the scan on main ->
# see a new alert -> next release. 2.1.16 fixed eleven alerts and introduced
# two in the same release, in code written after the triage. A scanner that
# only runs after the push is a report, not a gate; this is the gate.
#
#   npm run codeql:local            scan, print, exit 1 on unsuppressed findings or parse errors
#   npm run codeql:local -- --keep  also keep the database in tmp/codeql-db
#
# The CodeQL CLI is free for public repositories:  brew install codeql
# When it is not installed the gate skips with a notice, like test:gcc without
# Docker; GitHub code scanning remains the backstop.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG="$ROOT/.github/codeql/codeql-config.yml"
DB="$ROOT/tmp/codeql-db"
SARIF="$ROOT/tmp/codeql.sarif"
KEEP=0
for a in "$@"; do [ "$a" = "--keep" ] && KEEP=1; done

CODEQL="$(command -v codeql || true)"
for c in /opt/homebrew/bin/codeql /usr/local/bin/codeql; do [ -z "$CODEQL" ] && [ -x "$c" ] && CODEQL="$c"; done
if [ -z "$CODEQL" ]; then
  echo "codeql:local: codeql CLI not found -- skipping (GitHub code scanning still runs on main)" >&2
  echo "              install with:  brew install codeql" >&2
  exit 0
fi

mkdir -p "$ROOT/tmp"
echo "codeql:local: $("$CODEQL" version --format=terse) -- config $(basename "$CONFIG")"

# 1. Extract. The config's paths-ignore applies here, so dist/, releases/,
#    dev/archive/, node_modules/, test/ and tests/ never enter the database,
#    exactly as on GitHub.
echo "codeql:local: creating database (javascript)..."
if ! "$CODEQL" database create "$DB" \
      --language=javascript \
      --source-root "$ROOT" \
      --codescanning-config "$CONFIG" \
      --overwrite --threads=0 >"$ROOT/tmp/codeql-create.log" 2>&1; then
  tail -20 "$ROOT/tmp/codeql-create.log" >&2
  echo "codeql:local: database create failed (log: tmp/codeql-create.log)" >&2
  exit 1
fi

# 2. Analyze with the default code-scanning suite for JavaScript (what the
#    workflow runs with no `queries:` in the config) plus the alert-suppression
#    query, which turns `// codeql[js/rule-id] reason` comments into SARIF
#    suppressions. --download fetches the query pack on first use.
echo "codeql:local: analyzing..."
if ! "$CODEQL" database analyze "$DB" \
      codeql/javascript-queries:codeql-suites/javascript-code-scanning.qls \
      codeql/javascript-queries:AlertSuppression.ql \
      --format=sarif-latest --output "$SARIF" \
      --download --threads=0 >"$ROOT/tmp/codeql-analyze.log" 2>&1; then
  tail -20 "$ROOT/tmp/codeql-analyze.log" >&2
  echo "codeql:local: analyze failed (log: tmp/codeql-analyze.log)" >&2
  exit 1
fi

[ "$KEEP" = 1 ] || rm -rf "$DB"

# 3. Report. Exit status is the report's: 0 when every finding is suppressed
#    with a reason, 1 otherwise.
exec node "$ROOT/tools/codeql-report.js" "$SARIF"
