#!/usr/bin/env node
/**
 * codeql-report.js -- print a CodeQL SARIF file the way a linter prints its
 * findings, and exit 1 if any finding is not suppressed in source.
 *
 * Reads the SARIF that tools/codeql-local.sh writes (tmp/codeql.sarif by
 * default). Every result becomes one line:
 *
 *     src/bwserve/index.js:331  js/server-side-unvalidated-url-redirection  Untrusted URL ...
 *
 * A result the alert-suppression query matched to a `// codeql[rule-id] reason`
 * comment carries a SARIF `suppressions` entry; those are listed under their
 * own heading with the comment's text and do not fail the run. The exit code
 * is 1 when at least one result has no suppression, so `npm run codeql:local`
 * behaves like `npm run lint`: silent and zero when the tree is clean.
 *
 * Files the extractor could not parse are failures too. CodeQL records them
 * as tool notifications, not results, and GitHub shows them only as a
 * "1 warning" badge on the tool-status page, where tools/bw_deprecatedNames.js
 * sat with a missing `};` from the first scan in March until 2.1.17. A file
 * the scanner cannot read is a file it does not scan.
 *
 *   node tools/codeql-report.js [path/to/file.sarif]
 */
import { readFileSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const file = process.argv[2] || 'tmp/codeql.sarif';

// The SARIF suppression carries only {kind: "inSource"}; the reason lives in
// the comment on the line above the finding. Read it back so the report shows
// why each suppressed finding was accepted, the way the GitHub dismissal did.
const lineCache = {};
function reasonFor(uri, line) {
  const p = resolve(root, uri);
  if (!lineCache[p]) lineCache[p] = existsSync(p) ? readFileSync(p, 'utf8').split('\n') : [];
  const above = lineCache[p][line - 2] || '';
  const m = above.match(/codeql\[[^\]]*\]\s*(.*)$/);
  return m ? m[1].trim() : '(no reason text on the suppression comment)';
}
let sarif;
try {
  sarif = JSON.parse(readFileSync(file, 'utf8'));
} catch (e) {
  console.error(`codeql-report: cannot read ${file}: ${e.message}`);
  process.exit(2);
}

const open = [];
const suppressed = [];
const unparsed = [];
for (const run of sarif.runs || []) {
  for (const inv of run.invocations || []) {
    for (const n of inv.toolExecutionNotifications || []) {
      if (n.level !== 'error') continue;
      const loc = (n.locations && n.locations[0] && n.locations[0].physicalLocation) || {};
      const uri = (loc.artifactLocation && loc.artifactLocation.uri) || '?';
      const line = (loc.region && loc.region.startLine) || 0;
      const text = ((n.message && n.message.text) || '').replace(/^Extraction failed in \S+ with error /, '').replace(/\s+/g, ' ').trim();
      if (!unparsed.some(u => u.uri === uri)) unparsed.push({ uri, line, text });
    }
  }
  for (const r of run.results || []) {
    const loc = (r.locations && r.locations[0] && r.locations[0].physicalLocation) || {};
    const uri = (loc.artifactLocation && loc.artifactLocation.uri) || '?';
    const line = (loc.region && loc.region.startLine) || 0;
    const text = ((r.message && r.message.text) || '').replace(/\s+/g, ' ').trim();
    const sup = (r.suppressions || []).filter(s => !s.status || s.status === 'accepted');
    const row = { uri, line, rule: r.ruleId || '?', text, reason: sup.length ? reasonFor(uri, line) : null };
    (sup.length ? suppressed : open).push(row);
  }
}

const byFile = (a, b) => a.uri === b.uri ? a.line - b.line : a.uri.localeCompare(b.uri);
open.sort(byFile);
suppressed.sort(byFile);

function print(rows) {
  for (const r of rows) {
    console.log(`  ${r.uri}:${r.line}  ${r.rule}`);
    console.log(`      ${r.text}`);
    if (r.reason) console.log(`      suppressed: ${r.reason}`);
  }
}

if (unparsed.length) {
  console.log(`\ncodeql: ${unparsed.length} file(s) the extractor could not parse (not scanned):\n`);
  for (const u of unparsed) console.log(`  ${u.uri}:${u.line}  extraction-error  ${u.text}`);
}
if (open.length) {
  console.log(`\ncodeql: ${open.length} finding(s) with no suppression:\n`);
  print(open);
}
if (suppressed.length) {
  console.log(`\ncodeql: ${suppressed.length} finding(s) suppressed in source:\n`);
  print(suppressed);
}

const files = new Set([...open, ...suppressed].map(r => r.uri)).size;
console.log(`\ncodeql: ${open.length} open, ${suppressed.length} suppressed, ${files} file(s) with findings` +
  (unparsed.length ? `, ${unparsed.length} file(s) not parsed` : ''));
process.exit(open.length || unparsed.length ? 1 : 0);
