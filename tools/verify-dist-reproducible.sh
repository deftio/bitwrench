#!/usr/bin/env bash
#
# Prove that dist/ in git is a byte-for-byte rebuild of the commit it sits in.
#
# dist/ is committed, and it is what the GitHub Release attaches and what
# `npm publish` ships. The release script builds it on the maintainer's
# machine; this script rebuilds it on the CI runner from the same source and
# requires git to see no change. A build dependency that altered the output,
# a stale artifact committed by hand, or a source edit after the build all
# fail here, before anything leaves the repository.
#
# The only intentional variable in the build is the calendar date that
# src/version.js, dist/sri.json and dist/builds.json carry. All three honour
# SOURCE_DATE_EPOCH, so the rebuild pins it to the date the committed
# src/version.js records and the comparison is deterministic, including
# across the midnight between the build and the merge.
#
# Two outputs used to depend on the machine instead (found by this script's
# first CI run, PR #152): the .gz files, whose bytes vary with the OS and the
# zlib build, and the debug source maps, which carried the checkout path.
# The gzip step now keeps a committed .gz that inflates to the payload being
# built (tools/lib/gz-artifact.cjs), and rollup.config.js strips the checkout
# root from every map, so this rebuild runs on top of the committed dist/,
# never from a clean one.
#
# Runs in .github/workflows/ci.yml on release commits and again in
# .github/workflows/publish.yml before publishing. Locally:
#
#   bash tools/verify-dist-reproducible.sh
#
# (expect it to fail on a working tree whose dist/ is not committed yet).

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
mkdir -p tmp

DATE="$(node -e "import('./src/version.js').then(m => process.stdout.write(m.VERSION_INFO.buildDate))")"
if ! [[ "$DATE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
  echo "verify-dist: src/version.js has no usable buildDate (got '$DATE')" >&2
  exit 1
fi
# Noon UTC on that date: safely inside the day whichever way a timezone leans.
EPOCH="$(node -e "process.stdout.write(String(Math.floor(Date.parse('${DATE}T12:00:00Z') / 1000)))")"

echo "verify-dist: rebuilding with SOURCE_DATE_EPOCH=$EPOCH ($DATE, from src/version.js)"
if ! SOURCE_DATE_EPOCH="$EPOCH" npm run build >tmp/verify-dist-build.log 2>&1; then
  tail -30 tmp/verify-dist-build.log >&2
  echo "verify-dist: build failed (log: tmp/verify-dist-build.log)" >&2
  exit 1
fi

CHANGED="$(git status --porcelain -- dist src/version.js)"
if [ -n "$CHANGED" ]; then
  echo "verify-dist: dist/ in git is NOT what this commit builds:" >&2
  echo "$CHANGED" | sed 's/^/    /' >&2
  git diff --stat -- dist src/version.js | tail -1 | sed 's/^/    /' >&2
  echo "verify-dist: rebuild with 'npm run release' and commit what it produces; never edit dist/ by hand" >&2
  exit 1
fi
echo "verify-dist: dist/ is byte-identical to a fresh build of this commit ($(ls dist | wc -l | tr -d ' ') files)"
