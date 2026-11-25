#!/usr/bin/env node
/**
 * Start a new dev cycle: bump version, create feature branch, commit. No push.
 *
 * Usage:
 *   npm run start-release -- "feature name"           # patch bump (DEFAULT)
 *   npm run start-release -- patch "bug fixes"        # same as above, explicit
 *   npm run start-release -- minor "new subsystem"    # only for a 2.x.0 bump
 *   npm run start-release -- major "breaking change"
 *
 * The bump level is the FIRST argument when present. Passing a level you did
 * not mean is silent -- `minor "verify tool"` took 2.1.11 to 2.2.0 when the
 * cycle wanted 2.1.12. When in doubt omit it: patch is the default.
 *
 * Creates:  feature/feature-name  branch (LOCAL only)
 * Commits:  "start vX.Y.Z: feature name"
 *
 * After development, merge to main and run: npm run release
 */

import { execSync } from 'child_process';
import { readFileSync, writeFileSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

// ── Helpers ──────────────────────────────────────────────────────────────

function run(cmd, opts = {}) {
  console.log(`  → ${cmd}`);
  execSync(cmd, { cwd: root, stdio: 'inherit', ...opts });
}

function runQuiet(cmd) {
  return execSync(cmd, { cwd: root, encoding: 'utf8' }).trim();
}

function fail(msg) {
  console.error(`\n✗ ABORTED: ${msg}\n`);
  process.exit(1);
}

function slugify(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

// ── Parse arguments ─────────────────────────────────────────────────────

const BUMP_LEVELS = ['patch', 'minor', 'major'];
const args = process.argv.slice(2);

if (args.length === 0) {
  console.log(`
Usage: npm run start-release -- [patch|minor|major] "feature name"

Examples:
  npm run start-release -- "add dark mode"            patch (default)
  npm run start-release -- patch "bug fixes"          patch, explicit
  npm run start-release -- minor "pub/sub system"     x.Y.0
  npm run start-release -- major "v3 rewrite"         X.0.0

Bump level defaults to patch if omitted. It is the FIRST argument when
present, and passing one you did not mean is silent.
`);
  process.exit(0);
}

let bumpLevel = 'patch';
let featureName;

if (BUMP_LEVELS.includes(args[0])) {
  bumpLevel = args[0];
  featureName = args.slice(1).join(' ');
} else {
  featureName = args.join(' ');
}

if (!featureName) {
  fail('Feature name is required.\n  Usage: npm run start-release -- "feature name"');
}

const branchSlug = slugify(featureName);
const branchName = `feature/${branchSlug}`;

console.log(`\n  Start release: ${bumpLevel} bump, branch: ${branchName}\n`);

// ── 1. Pre-flight checks ────────────────────────────────────────────────

const branch = runQuiet('git rev-parse --abbrev-ref HEAD');
if (branch !== 'main') {
  fail(`Must start from 'main' branch (currently on '${branch}')`);
}

const status = runQuiet('git status --porcelain');
const dirtyFiles = status
  .split('\n')
  .filter(l => l.trim() !== '')
  .filter(l => !l.trim().startsWith('?? dev/'));
if (dirtyFiles.length > 0) {
  fail(`Working tree has uncommitted changes:\n${dirtyFiles.join('\n')}`);
}

try {
  statSync(join(root, 'node_modules'));
} catch {
  fail('node_modules not found — run npm install first');
}

// Check branch doesn't already exist
try {
  const existing = runQuiet(`git rev-parse --verify ${branchName} 2>/dev/null || true`);
  if (existing) {
    fail(`Branch '${branchName}' already exists`);
  }
} catch {
  // branch doesn't exist, good
}

console.log('  ✓ On main, clean tree\n');

// ── 2. Pull latest main ─────────────────────────────────────────────────

run('git pull --ff-only');

// ── 3. Bump version ─────────────────────────────────────────────────────

run(`npm version ${bumpLevel} --no-git-tag-version`);

const pkg = JSON.parse(
  execSync('node -p "JSON.stringify(require(\'./package.json\'))"', {
    cwd: root, encoding: 'utf8'
  })
);
const version = pkg.version;

run('npm run generate-version');

// Bump embedded registry manifests (Arduino, PlatformIO, ESP-IDF)
const manifests = [
  { file: 'library.properties', re: /^version=.+$/m, to: `version=${version}` },
  { file: 'library.json', re: /"version":\s*"[^"]+"/, to: `"version": "${version}"` },
  { file: 'idf_component.yml', re: /^version:\s*"[^"]+"/m, to: `version: "${version}"` }
];
for (const m of manifests) {
  const p = join(root, m.file);
  try {
    const content = readFileSync(p, 'utf8');
    writeFileSync(p, content.replace(m.re, m.to));
    console.log(`  ✓ ${m.file} → ${version}`);
  } catch {
    // file may not exist in all repos
  }
}

console.log(`\n  ✓ Version bumped to ${version}\n`);

// ── 4. Create feature branch ────────────────────────────────────────────

run(`git checkout -b ${branchName}`);

// ── 5. Rebuild dist for the new version ─────────────────────────────────

// Bumping the version without rebuilding leaves dist/ stamped with the old
// one, and test:bundles asserts every banner matches package.json -- so the
// branch would start red and `npm test` would report dozens of failures that
// have nothing to do with the developer's work. Rebuild here so a fresh
// branch is green from its first commit.

console.log('\n  Rebuilding dist so the new branch starts green...\n');
run('npm run build');

// ── 6. Commit ───────────────────────────────────────────────────────────

// dbg/build-metrics.jsonl is appended to by the build above and is tracked,
// so omitting it leaves the branch dirty from its first commit. The rest of
// dbg/ is gitignored (screenshots, audit runs) -- `git add dbg` picks up the
// metrics file and silently skips the ignored ones, which is why this stages
// the directory rather than the file.
run('git add package.json package-lock.json src/version.js library.properties library.json idf_component.yml dist dbg');
run(`git commit -m "start v${version}: ${featureName}"`);

// ── Summary ──────────────────────────────────────────────────────────────

console.log(`
  ✓ Ready to develop!

  Branch:   ${branchName}
  Version:  ${version}

  When done:
    npm run release      (gates, then pushes ${branchName} as the release PR;
                          GitHub squash-merges it when CI and CodeQL pass)
`);
