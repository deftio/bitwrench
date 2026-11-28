#!/usr/bin/env node
/**
 * Release script for bitwrench.
 *
 * Usage:  npm run release
 *         npm run release:dry     (or: npm run release -- --dry-run)
 *         npm run release -- --no-wait      open the PR and return at once
 *         npm run release -- --squash-msg="v2.1.x: subject"
 *
 * Pre-condition: the dev cycle was started with `npm run start-release`, which
 * cut the feature branch from main and bumped the version.
 *
 * Gates 1-8 run here: build, lint, tests, CodeQL, version consistency, bundle
 * budget, Docker clean-room, archive. Step 9 commits dist/ on the branch. Step
 * 10 pushes the branch, opens the pull request and enables squash auto-merge;
 * GitHub merges it when CI (Node 22 and 24) and CodeQL pass on that exact
 * commit, which a ruleset on main requires of everyone with no bypass
 * (tools/repo-settings.sh). CI on main then runs again and publish.yml ships
 * npm, tag and release from the tested commit.
 *
 * Nothing here pushes main. Until 2.1.17 this script squash-merged locally and
 * pushed main itself; that worked only because nothing stopped it, and a push
 * that failed CI left a version on main that was not on npm. Now main cannot
 * hold a commit that has not passed the checks, and a failed check leaves the
 * PR open with nothing landed.
 *
 * --dry-run runs every gate but performs NO mutations: no release archive, no
 * commit, no push, no PR. Use it to rehearse a release. dist/ is still rebuilt,
 * so the working tree is dirty afterwards.
 */

import { execSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { gzipSync } from 'zlib';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { shq } from './lib/shell.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

const argv = process.argv.slice(2);
const DRY_RUN = argv.includes('--dry-run') || argv.includes('-n');
const NO_WAIT = argv.includes('--no-wait');

// Squash-merge subject line. Accept both spellings, because
//   npm run release -- --squash-msg="..."   lands in argv, and
//   npm run release --squash-msg="..."      is swallowed by npm into
//                                           npm_config_squash_msg
// and the second is what people naturally type. Silently ignoring it would
// mean the release lands on main under the wrong message.
function squashMsgFromArgs() {
  const hit = argv.find(a => a.startsWith('--squash-msg='));
  if (hit) return hit.slice('--squash-msg='.length).trim();
  const i = argv.indexOf('--squash-msg');
  if (i !== -1 && argv[i + 1]) return argv[i + 1].trim();
  return (process.env.npm_config_squash_msg || '').trim();
}
const SQUASH_MSG_ARG = squashMsgFromArgs();

// Minimum Node for the dev toolchain. c8 >=12 and mocha >=11 need require(esm),
// which landed in Node 22.12. This is a BUILD-time floor only -- the published
// library itself has no runtime dependencies and runs on far older engines.
const MIN_NODE = [22, 12, 0];

// ── Helpers ──────────────────────────────────────────────────────────────

function run(cmd, opts = {}) {
  console.log(`\n  → ${cmd}`);
  // codeql[js/shell-command-injection-from-environment] cmd is a literal from this script and cwd is the repo root derived from import.meta.url
  execSync(cmd, { cwd: root, stdio: 'inherit', ...opts });
}

function runQuiet(cmd) {
  return execSync(cmd, { cwd: root, encoding: 'utf8' }).trim();
}

function fail(msg) {
  console.error(`\n✗ RELEASE ABORTED: ${msg}\n`);
  process.exit(1);
}

function step(label) {
  console.log(`\n${'─'.repeat(60)}\n  ${label}\n${'─'.repeat(60)}`);
}

// In a dry run, describe the mutation instead of performing it.
function skipped(what) {
  console.log(`  ⤷ DRY RUN — skipped: ${what}`);
}

function ask(question) {
  while (true) {
    try {
      // The prompt goes through the environment, not the command string. It
      // used to be interpolated into a single-quoted `sh -c '...'`, so an
      // apostrophe in the question ("branch's") produced a shell syntax error
      // and aborted the release at the final confirmation. A `%` would have
      // broken the bare `printf "$q"` the same way.
      const answer = execSync(
        '/bin/sh -c \'printf "%s" "$BW_PROMPT" >&2 && read ans && echo "$ans"\'',
        {
          stdio: ['inherit', 'pipe', 'inherit'],
          encoding: 'utf8',
          env: { ...process.env, BW_PROMPT: question }
        }
      ).trim().toLowerCase();
      if (answer === 'y' || answer === 'yes') return 'y';
      if (answer === 'n' || answer === 'no') return 'n';
      console.log('  Please answer y or n.');
    } catch {
      fail('Interactive terminal required for release confirmation.');
    }
  }
}

// Read a free-text line from the operator. Kept separate from ask(), which
// only understands y/n.
function askLine(question) {
  try {
    return execSync(
      '/bin/sh -c \'printf "%s" "$BW_PROMPT" >&2 && read ans && printf "%s" "$ans"\'',
      {
        stdio: ['inherit', 'pipe', 'inherit'],
        encoding: 'utf8',
        env: { ...process.env, BW_PROMPT: question }
      }
    ).trim();
  } catch {
    fail('Interactive terminal required to enter a commit message.');
  }
}

// Prompt for one of several single-letter choices.
function askChoice(question, choices) {
  while (true) {
    const a = askLine(question).toLowerCase();
    if (choices.includes(a)) return a;
    console.log(`  Please answer one of: ${choices.join(', ')}`);
  }
}

// The CHANGELOG section for a version: everything after the "## vX.Y.Z"
// heading up to the next "## v" heading.
function changelogSection(v) {
  const lines = readFileSync(join(root, 'CHANGELOG.md'), 'utf8').split('\n');
  const start = lines.findIndex(l => l.startsWith(`## v${v} `) || l.trim() === `## v${v}`);
  if (start === -1) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(l => /^## v/.test(l));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
}

// A commit subject derived from that section: first sentence of the first
// prose line, trimmed to something a git log can display. Bullets and
// sub-headings are skipped -- they read badly as a subject.
function subjectFromChangelog(section) {
  // Prose means: not a heading, list item, quote, table row, code fence, or
  // HTML comment. drift-lint pragmas are HTML comments and would otherwise be
  // picked up as the summary.
  // Must also start at column 0: an indented line is the wrapped continuation
  // of a list item, which reads as a sentence fragment if used as a subject.
  const isProse = (l) => {
    if (l === '' || /^\s/.test(l)) return false;
    return !/^[#\-*>|`]/.test(l) && !l.startsWith('<');
  };

  const lines = section.split('\n');
  let i = lines.findIndex(isProse);
  if (i === -1) return '';

  // Take the whole paragraph, not one line -- sentences wrap in this file, so
  // a single line usually ends mid-clause with no period to cut at.
  const block = [];
  while (i < lines.length && isProse(lines[i])) block.push(lines[i].trim()), i++;

  let s = block.join(' ').replace(/\s+/g, ' ');
  const stop = s.search(/\.(\s|$)/);
  if (stop !== -1) s = s.slice(0, stop);
  s = s.replace(/\*\*/g, '').trim();
  // Cut at a word boundary: "...push to `main` now al..." is what a mid-word
  // cut looks like in `git log`.
  return s.length > 65 ? s.slice(0, 62).replace(/\s+\S*$/, '').trimEnd() + '...' : s;
}

function fileSize(filePath) {
  return statSync(join(root, filePath)).size;
}

// Measure the artifact that actually ships.
//
// build:metrics writes the .gz files at level 9, and that is what reaches a
// browser: either served pre-compressed off disk (how the embedded targets do
// it) or re-compressed by nginx/a CDN at a comparable level. This function used
// to re-gzip the .js with zlib's default, which is level 6 -- about 146 bytes
// heavier on the core bundle, and measured against a file nobody is ever sent.
// That was enough to fail the budget gate on bitwrench.umd.min.js while the
// artifact actually being shipped was 50 bytes under it.
//
// Falls back to an explicit level 9 when no .gz is present, so the number still
// matches what the build would have written rather than drifting back to 6.
function gzSize(filePath) {
  const gzPath = join(root, filePath + '.gz');
  if (existsSync(gzPath)) return statSync(gzPath).size;
  return gzipSync(readFileSync(join(root, filePath)), { level: 9 }).length;
}

function kb(bytes) {
  return (bytes / 1024).toFixed(1) + 'KB';
}

// ── 1. Pre-flight checks ────────────────────────────────────────────────

step('1. Pre-flight checks');

if (DRY_RUN) {
  console.log('  *** DRY RUN — all gates run, no mutations, nothing pushed ***');
}

// Node version floor. Without this, an old local Node fails deep inside the
// build with an opaque ERR_REQUIRE_ESM instead of a clear message here.
const nodeParts = process.versions.node.split('.').map(Number);
const nodeOk =
  nodeParts[0] > MIN_NODE[0] ||
  (nodeParts[0] === MIN_NODE[0] &&
    (nodeParts[1] > MIN_NODE[1] ||
      (nodeParts[1] === MIN_NODE[1] && nodeParts[2] >= MIN_NODE[2])));
if (!nodeOk) {
  fail(
    `Node ${process.versions.node} is too old for the build toolchain.\n` +
    `  Minimum: v${MIN_NODE.join('.')} (c8 and mocha need require(esm)).\n` +
    `  See .nvmrc — this repo builds on Node 24 (matches the CI matrix).\n` +
    `  brew:  brew install node@24 && export PATH="$(brew --prefix node@24)/bin:$PATH"\n` +
    `  nvm:   nvm use`
  );
}
console.log(`  Node:   ${process.versions.node}`);

const branch = runQuiet('git rev-parse --abbrev-ref HEAD');
if (branch === 'main' || branch === 'master') {
  fail(
    `Cannot release from ${branch} directly.\n` +
    `  Use: npm run start-release -- "feature name"\n` +
    `  Then develop on the feature branch and run npm run release there.`
  );
}
console.log(`  Branch: ${branch}`);

// The merge is GitHub's, driven through gh, so gh must be present and signed
// in as the account that owns the repository. Checked before anything slow.
let ghAccount = '';
try { ghAccount = runQuiet('gh api user --jq .login'); } catch { /* reported below */ }
if (!ghAccount) {
  fail('gh CLI is not installed or not authenticated (brew install gh; gh auth login).');
}
const originOwner = (runQuiet('git remote get-url origin').match(/github\.com[:/]([^/]+)\//) || [])[1];
if (!originOwner) fail('origin is not a GitHub remote.');
if (ghAccount !== originOwner) {
  fail(
    `gh is authenticated as '${ghAccount}' but origin belongs to '${originOwner}'.\n` +
    `  gh auth switch -u ${originOwner}`
  );
}
console.log(`  gh:     ${ghAccount} (origin: ${originOwner})`);

// Repository settings the pipeline relies on (PR-only main, required checks,
// squash auto-merge, push protection) are recorded in tools/repo-settings.sh.
// A release under drifted settings could land unchecked, so drift is fatal.
try {
  execSync('bash tools/repo-settings.sh --check', { cwd: root, stdio: 'pipe' });
  console.log('  Repo:   settings match tools/repo-settings.sh');
} catch (e) {
  const out = (e.stdout || '').toString() + (e.stderr || '').toString();
  fail(`GitHub repository settings have drifted:\n${out.trim()}`);
}

// The ruleset requires the PR to be current with main before it can merge.
// A branch cut by start-release contains main's tip; if main has moved since
// (another release landed), say so now rather than after twenty minutes of
// gates.
run('git fetch --quiet origin main');
try {
  runQuiet('git merge-base --is-ancestor origin/main HEAD');
} catch {
  fail(
    `origin/main has commits this branch does not.\n` +
    `  git merge origin/main    (then resolve, commit, and run the release again)`
  );
}

// Clean working tree (allow untracked in dev/)
const status = runQuiet('git status --porcelain');
const dirtyFiles = status
  .split('\n')
  .filter(l => l.trim() !== '')
  .filter(l => !l.trim().startsWith('?? dev/'));
if (dirtyFiles.length > 0) {
  fail(`Working tree has uncommitted changes:\n${dirtyFiles.join('\n')}`);
}

// node_modules must exist
try {
  statSync(join(root, 'node_modules'));
} catch {
  fail('node_modules not found — run npm install first');
}

// Check npm registry: current version must NOT be published yet
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = pkg.version;
console.log(`  Version: ${version}`);

try {
  const npmVersion = runQuiet(`npm view bitwrench@${version} version 2>/dev/null || true`);
  if (npmVersion === version) {
    fail(
      `v${version} is already published on npm.\n` +
      `  Did you forget to bump at the start of this dev cycle?\n` +
      `  Run: npm version patch --no-git-tag-version && npm run generate-version`
    );
  }
} catch {
  // npm view failed — version not on registry, which is what we want
}

// CHANGELOG.md must have an entry for this version
const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
if (!changelog.match(new RegExp(`^## v${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'm'))) {
  fail(
    `CHANGELOG.md has no entry for v${version}.\n` +
    `  Add a "## v${version}" section before releasing.`
  );
}

console.log('  ✓ Pre-flight passed: branch, gh, repo settings, clean tree, npm, changelog');

// ── 2. Clean build ──────────────────────────────────────────────────────

step('2. Clean build');

run('npm run clean');
run('npm run build');
run('npm run build:generated');

// ── 3. Lint ─────────────────────────────────────────────────────────────

step('3. Lint');

run('npm run lint');

// ── 4. Tests ────────────────────────────────────────────────────────────

step('4. Tests');

// test:cli is part of `npm test` as of v2.1.4 -- no separate invocation.
run('npm test');

// Linux + gcc gate. `npm test` above ran on the host toolchain, which on macOS
// is clang -- and clang does not implement -Wformat-truncation, so the C
// headers can pass locally and fail CI. v2.1.11 shipped to main that way.
// Skips itself with a warning when Docker is unavailable, like the clean-room
// step below; CI remains the backstop.
console.log('  Running the C/C++ suite under gcc (Docker)...');
run('npm run test:gcc');

// E2E gate: containerized by default (Linux browsers, reproducible env).
// BW_E2E_NATIVE=1 npm run release  → use the native suite instead (e.g. no Docker).
if (process.env.BW_E2E_NATIVE === '1') {
  console.log('  Running E2E tests (native — BW_E2E_NATIVE=1)...');
  run('npm run test:e2e');
} else {
  console.log('  Running E2E tests (Docker gate)...');
  run('npm run test:e2e:docker');
}

console.log('  Running drift-lint...');
run('node tools/drift-lint.js');

// CodeQL, locally, with the engine, suite and config the Actions workflow
// uses. Before 2.1.17 the scanner only ran after the push to main, so a
// finding in release N was first seen after N shipped and fixed in N+1; 2.1.16
// closed eleven that way and introduced two. Fails on any finding without a
// `// codeql[rule] reason` comment in source; skips with a notice when the CLI
// is not installed (brew install codeql), like test:gcc without Docker.
console.log('  Running CodeQL (local)...');
run('npm run codeql:local');

// Update coverage badge in README from json-summary produced by npm test
run('node tools/update-coverage-badge.js');

// ── 5. Version consistency check ────────────────────────────────────────

step('5. Version consistency');

const pkgVersion = pkg.version;

const versionJs = readFileSync(join(root, 'src/version.js'), 'utf8');
const versionJsMatch = versionJs.match(/VERSION\s*=\s*'([^']+)'/);
const srcVersion = versionJsMatch ? versionJsMatch[1] : null;

const bannerLine = readFileSync(join(root, 'dist/bitwrench.umd.js'), 'utf8')
  .split('\n')[0];
const bannerMatch = bannerLine.match(/bitwrench v([^\s|]+)/);
const distVersion = bannerMatch ? bannerMatch[1] : null;

// Embedded registry manifests at repo root (Arduino / PlatformIO / ESP-IDF)
const libProps = readFileSync(join(root, 'library.properties'), 'utf8');
const libPropsMatch = libProps.match(/^version=(.+)$/m);
const arduinoVersion = libPropsMatch ? libPropsMatch[1].trim() : null;

const libJson = JSON.parse(readFileSync(join(root, 'library.json'), 'utf8'));
const pioVersion = libJson.version;

const idfYml = readFileSync(join(root, 'idf_component.yml'), 'utf8');
const idfMatch = idfYml.match(/^version:\s*["']?([^"'\s]+)["']?/m);
const idfVersion = idfMatch ? idfMatch[1] : null;

if (
  pkgVersion !== srcVersion || pkgVersion !== distVersion ||
  pkgVersion !== arduinoVersion || pkgVersion !== pioVersion ||
  pkgVersion !== idfVersion
) {
  fail(
    `Version mismatch!\n` +
    `  package.json:       ${pkgVersion}\n` +
    `  src/version.js:     ${srcVersion}\n` +
    `  dist banner:        ${distVersion}\n` +
    `  library.properties: ${arduinoVersion}\n` +
    `  library.json:       ${pioVersion}\n` +
    `  idf_component.yml:  ${idfVersion}\n` +
    `  Run: npm run generate-version && npm run build\n` +
    `  Then bump the version line in library.properties, library.json,\n` +
    `  and idf_component.yml (repo root) to match package.json.`
  );
}
console.log(`  ✓ All sources agree: v${pkgVersion}`);

// ── 6. Bundle size gate ─────────────────────────────────────────────────

step('6. Bundle size check');

const rawSize = fileSize('dist/bitwrench.umd.js');
const minSize = fileSize('dist/bitwrench.umd.min.js');
const gzipped = gzSize('dist/bitwrench.umd.min.js');

const esmMinSize = fileSize('dist/bitwrench.esm.min.js');
const esmGzipped = gzSize('dist/bitwrench.esm.min.js');

console.log(`  UMD: ${kb(rawSize)} raw | ${kb(minSize)} min | ${kb(gzipped)} gzipped`);
console.log(`  ESM: ${kb(esmMinSize)} min | ${kb(esmGzipped)} gzipped`);

// Raised from 45KB to 46KB in 2.1.7, from 46KB to 47KB in 2.1.13, and from
// 47KB to 48KB in 2.1.15 (reasons below, newest last).
//
// 2.1.13 (2026-11-07): the bytes buy API consistency, not features. Every
// BCCL factory now takes `id` and `class` (44 factories gained the props), the
// `className` alias warns once, one resolver and one content sink replace
// the per-verb copies, acting verbs warn on a missed target, plus the toggle
// button, `alternate` palette seeds, `color-scheme` and `bw.contrastRatio`.
// Measured level-9 .gz before the raise: UMD 47,368 and ESM 47,508 against a
// 47,104 ceiling. Dropping the two smallest features recovered ~200 bytes
// and still left ESM over; shipping `id` on only some factories would have
// reintroduced the inconsistency the release removes. Decision: raise once,
// and make 2.1.14 the release that takes bytes out (see "make lean leaner"
// in dev/bw-css-split-plan.md). Headroom under 47KB is ~620 bytes on ESM.
//
// A budget you move whenever you bump into it is not a budget, so the reason is
// on the record: 2.1.7 spends its bytes making the string path agree with the
// DOM path and making the reset repair what it breaks, and the docs site now
// runs live editors in the page rather than showing screenshots of code. The
// gate did its job -- it caught the growth and forced this to be a decision
// instead of a drift.
//
// The CSS split landed in 2.1.14 and, as predicted, did not shrink this
// artifact: the widget rules left the core half and entered the BCCL half,
// and the full file is both halves plus ~320 bytes of install glue and pager
// rules, ~180 bytes for the one attribute serialiser (#124) that made html,
// create and patch agree, and ~40 for the two dispatch fixes (#128, #129)
// (UMD 47,387 -> 47,944; ESM 47,527 -> 48,083, 45 bytes under this gate).
// The LEAN build is where the bytes came out: 36,995 -> 29,941 (UMD) and
// 36,783 -> 29,735 (ESM), 20%. See
// dev/bw-css-split-plan.md. Lean has its own ceiling below so the cut cannot
// drift back unnoticed, and dev/bw-lean-engine-cuts-plan.md is the next cut
// for both files; the full gate is not raised for cuts, only for fixes.
//
// Raised from 47KB to 48KB in 2.1.15 (2026-11-21). Measured level-9 .gz
// before the raise: UMD 48,360 and ESM 48,479 against a 48,128 ceiling. The
// bytes are the four consumer fixes that had waited on a release: #121 (a
// `text` shade per role, two muted text colours, and 44 shipped selectors
// moved off accent fills so every text colour meets AA in all 13 presets, both
// modes), #108 (focus and caret preserved across rebuilds), #127
// (`bw.strictTargets`) and #125 (`bw.capture`). The only no-raise path was
// deferring #108 (~400 bytes) and shipping a release that fixes three of the
// four things it set out to fix. Decision: raise once more, and name the
// trend: this file grew from 39,059 (2.0.19) to 48,360 and almost all of it
// is src/bitwrench.js absorbing subsystems (wire client, router, janitor,
// jsonPatch, htmlPage, file ops), not the widgets. The structural fix is the
// 3.0 entry split (dev/bw-3x-spec.md), where the Node-only and optional
// subsystems leave the browser bundle; until then any engine byte added
// should be paid for by one removed, and the lean gate below is the hard
// line. Headroom under 48KB after the raise: ~790 bytes UMD, ~670 ESM.
//
// Treat 48KB as the ceiling, not as headroom to spend. Read dist/<file>.gz for
// the current figure rather than trusting a number written in prose.
const BUDGET = 48 * 1024; // 48KB
if (gzipped > BUDGET) {
  fail(`UMD gzipped bundle (${kb(gzipped)}) exceeds 48KB budget!`);
}
if (esmGzipped > BUDGET) {
  fail(`ESM gzipped bundle (${kb(esmGzipped)}) exceeds 48KB budget!`);
}
console.log('  ✓ UMD + ESM both under 48KB budget');

// Lean budget, set with the 2.1.14 split: measured 29,941 / 29,735 at
// release, so 30KB is a ceiling with ~0.8KB of headroom, not a target. The
// follow-on plan (engine cuts: wire client, router, file I/O) lowers it.
const LEAN_BUDGET = 30 * 1024; // 30KB
const leanGzipped = gzSize('dist/bitwrench-lean.umd.min.js');
const leanEsmGzipped = gzSize('dist/bitwrench-lean.esm.min.js');
console.log(`  Lean: ${kb(leanGzipped)} gzipped (UMD) | ${kb(leanEsmGzipped)} gzipped (ESM)`);
if (leanGzipped > LEAN_BUDGET) {
  fail(`Lean UMD gzipped bundle (${kb(leanGzipped)}) exceeds 30KB budget!`);
}
if (leanEsmGzipped > LEAN_BUDGET) {
  fail(`Lean ESM gzipped bundle (${kb(leanEsmGzipped)}) exceeds 30KB budget!`);
}
console.log('  ✓ Lean UMD + ESM both under 30KB budget');

// ── 7. Docker clean-room install test ──────────────────────────────────

step('7. Docker clean-room test');

// Probe for Docker separately from running the test. Folding the two together
// meant any test failure was misread as "Docker missing" -- the failed command
// string contains the word "docker", so the old substring check always matched
// and a genuinely broken gate reported itself as merely skipped.
let dockerAvailable = true;
try {
  runQuiet('docker info');
} catch {
  dockerAvailable = false;
}

if (!dockerAvailable) {
  console.log('  ⚠ Docker not available — skipping clean-room test');
  console.log('    Install Docker to enable this gate');
} else {
  console.log('  Docker available — running clean-room install test');

  // tmp/ is gitignored, so it is absent in a fresh clone and after any
  // cleanup. npm pack will not create the destination itself -- it fails with
  // ENOENT on the tarball it just tried to write -- so make it first.
  mkdirSync(join(root, 'tmp'), { recursive: true });

  // Pack the tarball
  const packOut = runQuiet('npm pack --pack-destination tmp/');
  const tarball = packOut.split('\n').pop().trim();
  console.log(`  Packed: ${tarball}`);

  // Write the probes to real files rather than inlining them as `node -e`
  // inside an already-quoted `sh -c`. That nesting put double quotes inside
  // double quotes and the shell died on the first parenthesis.
  writeFileSync(join(root, 'tmp/cleanroom-cjs.cjs'), [
    "const bw = require('bitwrench');",
    "if (typeof bw.html !== 'function') { console.error('CJS: bw.html missing'); process.exit(1); }",
    "if (typeof bw.version !== 'string') { console.error('CJS: bw.version missing'); process.exit(1); }",
    "console.log('CJS OK: bitwrench v' + bw.version);",
    ''
  ].join('\n'));

  writeFileSync(join(root, 'tmp/cleanroom-esm.mjs'), [
    "import bw from 'bitwrench';",
    "if (typeof bw.html !== 'function') { console.error('ESM: bw.html missing'); process.exit(1); }",
    "if (typeof bw.version !== 'string') { console.error('ESM: bw.version missing'); process.exit(1); }",
    "console.log('ESM OK: bitwrench v' + bw.version);",
    ''
  ].join('\n'));

  // Single-quote the inner script so the outer double quotes stay balanced.
  // The probes must live beside node_modules: Node resolves bare specifiers
  // from the script's own directory upward, so running them from /pkg would
  // never find the package installed into /test.
  // Do NOT pipe the install through tail: a pipeline reports the exit status
  // of its LAST command, so a failed install was swallowed and only resurfaced
  // later as a baffling MODULE_NOT_FOUND from the probe. Let npm's own error
  // text through and let a non-zero status fail the step directly.
  const innerScript = [
    'mkdir /test && cd /test',
    'npm init -y > /dev/null 2>&1',
    `npm install /pkg/${tarball} --no-audit --no-fund --loglevel=error`,
    'cp /pkg/cleanroom-cjs.cjs /pkg/cleanroom-esm.mjs /test/',
    'node /test/cleanroom-cjs.cjs',
    'node /test/cleanroom-esm.mjs'
  ].join(' && ');

  const dockerCmd = [
    'docker run --rm',
    `-v "${join(root, 'tmp')}:/pkg"`,
    'node:22-slim',
    `sh -c '${innerScript}'`
  ].join(' ');

  try {
    run(dockerCmd);
  } catch (e) {
    fail('Docker clean-room install test failed: ' + e.message);
  }
  console.log('  ✓ Clean-room install: CJS + ESM verified');
}

// ── 8. Archive release snapshot ─────────────────────────────────────────

step('8. Archive release snapshot');

if (DRY_RUN) {
  skipped('node tools/build-release.js (would archive to releases/v2/)');
} else {
  run('node tools/build-release.js');
}

// ── 9. Git commit and push ──────────────────────────────────────────────

step('9. Git commit and push');

// The CHANGELOG heading for this version is written as "## vX.Y.Z (unreleased)"
// during the cycle. The release owns the date: v2.1.15 shipped with the word
// still in place because nothing here stamped it (drift-lint's
// changelog-unreleased rule now refuses a stale one in the next cycle).
function stampChangelogDate(v) {
  const file = join(root, 'CHANGELOG.md');
  const src = readFileSync(file, 'utf8');
  const re = new RegExp(`^## v${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(unreleased\\)\\s*$`, 'm');
  if (!re.test(src)) return null;
  const today = new Date().toISOString().slice(0, 10);
  if (!DRY_RUN) writeFileSync(file, src.replace(re, `## v${v} (${today})`));
  return today;
}
const stampedDate = stampChangelogDate(version);
if (stampedDate) {
  console.log(`  ${DRY_RUN ? 'Would stamp' : 'Stamped'} CHANGELOG heading: ## v${version} (${stampedDate})`);
} else {
  console.log('  CHANGELOG heading already carries a date');
}

if (DRY_RUN) {
  const wouldStage = runQuiet('git status --porcelain')
    .split('\n').filter(l => l.trim() !== '');
  console.log(`  Would stage ${wouldStage.length} file(s) and commit "v${version} release"`);
  skipped('git add . && git commit');
} else {
  // Stage all build outputs and the stamped CHANGELOG — tree was verified
  // clean in step 1, so everything modified since then is a release artifact.
  run('git add .');

  // Check if there's anything to commit
  const staged = runQuiet('git diff --cached --name-only');
  if (staged.length === 0) {
    console.log('  Nothing to commit — dist is already up to date');
  } else {
    console.log(`  Staging: ${staged.split('\n').length} files`);
    run(`git commit -m "v${version} release"`);
  }
}

// ── 10. Pull request and auto-merge ─────────────────────────────────────

step('10. Pull request and auto-merge');

// Subject precedence: --squash-msg, then the CHANGELOG, then the branch name.
// The branch name is a poor last resort -- it is how v2.1.4 nearly landed as
// "dependabot deps" when its real content was a CommonJS packaging fix.
const branchDesc = branch
  .replace(/^feature\//, '')
  .replace(/[-_]/g, ' ');

const section = changelogSection(version);
const changelogSubject = subjectFromChangelog(section);

let msgSource = 'branch name';
let subject = `v${version}: ${branchDesc}`;
if (changelogSubject) {
  msgSource = 'CHANGELOG';
  subject = `v${version}: ${changelogSubject}`;
}
if (SQUASH_MSG_ARG) {
  msgSource = '--squash-msg';
  subject = SQUASH_MSG_ARG;
}

console.log(`
  All gates passed.
  Version:  ${version}
  Branch:   ${branch}
  Bundle:   ${kb(rawSize)} raw | ${kb(minSize)} min | ${kb(gzipped)} gzipped
`);

if (DRY_RUN) {
  console.log(`  PR title: "${subject}"   (source: ${msgSource})`);
  console.log(`  PR body:  ${section ? section.split('\n').length + ' lines from the CHANGELOG' : '(none -- no CHANGELOG section found)'}`);
  skipped(`git push -u origin ${branch} && gh pr create && gh pr merge --squash --auto`);
  step('Dry run complete');
  console.log(`
  Every gate passed. NOTHING was archived, committed, pushed, or opened.

  A real release would now:
    1. Archive a snapshot to releases/v2/
    2. Commit dist artifacts as "v${version} release" on ${branch}
    3. Prompt to accept or edit the title above
    4. Push ${branch}, open the pull request, enable squash auto-merge,
       and wait for the checks. GitHub merges; CI on main then tags,
       releases, and publishes to npm.

  dist/ was rebuilt, so your working tree is dirty. That is expected.
  When you are ready:  npm run release
`);
  process.exit(0);
}

// ── Step A: settle the title, separately from deciding to release ────────
// An explicit --squash-msg is taken as already decided; otherwise confirm.
if (!SQUASH_MSG_ARG) {
  while (true) {
    console.log(`\n  PR title: "${subject}"   (source: ${msgSource})`);
    const choice = askChoice('  [a]ccept  [e]dit  [q]uit ? ', ['a', 'e', 'q']);
    if (choice === 'q') {
      console.log('\n  Stopped before pushing. Nothing left this machine.\n');
      process.exit(0);
    }
    if (choice === 'a') break;
    const entered = askLine('  New title: ');
    if (!entered) {
      console.log('  Title cannot be empty.');
      continue;
    }
    subject = entered;
    msgSource = 'entered';
  }
} else {
  console.log(`\n  PR title: "${subject}"   (source: --squash-msg)`);
}

// The CHANGELOG section is the PR body, and the repository is set to use the
// PR title and body as the squash commit message (tools/repo-settings.sh), so
// `git show` on main explains the release without leaving the terminal. A
// file rather than -m: the section contains backticks and quotes.
const bodyPath = join(root, '.git', 'BW_RELEASE_BODY');
writeFileSync(bodyPath, section ? `${section}\n` : '');

// ── Step B: decide whether to actually release ───────────────────────────
if (ask('  Push the branch and open the release pull request? (y/n) ') === 'n') {
  console.log(`
  Skipped. To do it by hand later:
    git push -u origin ${branch}
    gh pr create --base main --head ${branch} --title ${shq(subject)} --body-file .git/BW_RELEASE_BODY
    gh pr merge --squash --auto --subject ${shq(subject)} --body-file .git/BW_RELEASE_BODY
`);
  process.exit(0);
}

const landed = runQuiet(`git log --oneline origin/main --grep="^v${version}" --max-count=1`);
if (landed) {
  // A previous PR for this version merged and publish did not finish (the
  // version is not on npm, or pre-flight would have stopped). The fix lands
  // as another PR under the same version; GitHub squashes just the delta.
  console.log(`\n  NOTE: origin/main already has a commit for v${version} (${landed}).`);
  console.log('  This PR carries the fix on top of it; the version stays the same until npm has it.');
}

run(`git push -u origin ${branch}`);

// One PR per branch: a retry after a failed check reuses the open one.
let prNumber = runQuiet(
  `gh pr list --base main --head ${branch} --state open --json number --jq '.[0].number // empty'`);
// Single-quoted for sh: the subject carries backticks and may carry quotes,
// and a double-quoted string is still expanded by the shell (tools/lib/shell.js).
const prArgs = [
  `--title ${shq(subject)}`,
  `--body-file ${shq(bodyPath)}`
].join(' ');
if (prNumber) {
  console.log(`  Reusing open PR #${prNumber}`);
  run(`gh pr edit ${prNumber} ${prArgs}`);
  // Auto-merge was enabled on the previous attempt with that attempt's
  // subject. Clear it so the enable below records the current one.
  try { execSync(`gh pr merge ${prNumber} --disable-auto`, { cwd: root, stdio: 'pipe' }); } catch { /* not enabled */ }
} else {
  run(`gh pr create --base main --head ${branch} ${prArgs}`);
  prNumber = runQuiet(`gh pr list --base main --head ${branch} --state open --json number --jq '.[0].number'`);
}
const prUrl = runQuiet(`gh pr view ${prNumber} --json url --jq .url`);

// Squash auto-merge: GitHub merges the moment the required checks pass on the
// PR's head commit. The subject and body are passed explicitly as well as
// being the PR's, so the squash commit message does not depend on anyone
// having edited the PR in the meantime.
run(`gh pr merge ${prNumber} --squash --auto --subject ${shq(subject)} --body-file ${shq(bodyPath)}`);

if (NO_WAIT) {
  step('Pull request open');
  console.log(`
  ${prUrl}

  Auto-merge is enabled. GitHub merges when CI and CodeQL pass; CI on main
  then publishes. Follow it with:  gh pr checks ${prNumber} --watch
`);
  process.exit(0);
}

// Wait for the checks, then for the merge. A failed check leaves the PR open
// with nothing on main; fix on the branch, commit, and run the release again.
console.log(`\n  ${prUrl}\n  Waiting for the required checks...`);
try {
  execSync(`gh pr checks ${prNumber} --watch --fail-fast --interval 15`, { cwd: root, stdio: 'inherit' });
} catch {
  console.error(`
✗ A required check failed. The pull request is still open and main is unchanged.
  ${prUrl}
  Fix on ${branch}, commit, and run \`npm run release\` again; it reuses this PR.
`);
  process.exit(1);
}

let prState = '';
const deadline = Date.now() + 10 * 60 * 1000;
while (Date.now() < deadline) {
  prState = runQuiet(`gh pr view ${prNumber} --json state --jq .state`);
  if (prState === 'MERGED') break;
  if (prState === 'CLOSED') fail(`PR #${prNumber} was closed without merging.`);
  execSync('sleep 10');
}
if (prState !== 'MERGED') {
  fail(
    `Checks passed but PR #${prNumber} has not merged after 10 minutes.\n` +
    `  ${prUrl}\n` +
    `  Auto-merge is enabled; see the PR for what GitHub is still waiting on.`
  );
}

// Bring the local main ref up to the merge without leaving the branch. The
// remote branch is deleted on merge (repository setting); the local one stays
// until you remove it.
try { runQuiet('git fetch --quiet origin main:main'); } catch { /* main checked out elsewhere; fine */ }

// ── Done ────────────────────────────────────────────────────────────────

step('Done!');

console.log(`
  Version:  ${version}
  Bundle:   ${kb(rawSize)} raw | ${kb(minSize)} min | ${kb(gzipped)} gzipped

  Merged to main: ${prUrl}
  CI on main will now:
    - Run tests on Node 22/24 and prove dist/ rebuilds byte-for-byte
    - Publish to npm with provenance
    - Create git tag v${version} and the GitHub Release with dist assets

  Watch it:  gh run watch   or   https://github.com/${originOwner}/bitwrench/actions
`);
