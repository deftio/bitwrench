#!/usr/bin/env node

/**
 * drift-lint.js -- Scan release-facing files for stale patterns.
 *
 * Catches drift between what the code does and what docs/examples/pages
 * say it does. Three rule kinds:
 *   - name rules:       a token that should no longer appear (e.g. a removed API)
 *   - structural rules: an anti-pattern shape -- anchor + evidence within N lines
 *   - api rules:        cross-reference bw.XXX() calls in docs against the real
 *                       public API extracted from source (auto-generated at runtime)
 *
 * Full documentation: docs/drift-lint.md
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'fs';
import bwLib from '../src/bitwrench.js';
import { extractAll } from './lib/api-extract.js';
import { resolve, relative, extname, join } from 'path';
import { dirname } from 'path';
import { fileURLToPath } from 'url';

var __dirname = dirname(fileURLToPath(import.meta.url));
var ROOT = resolve(__dirname, '..');
var PKG_VERSION = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')).version;

// The newest RELEASED version, from the newest dated CHANGELOG heading.
// A dev cycle bumps package.json before anything is published, so docs cannot
// pin to PKG_VERSION yet -- the bundle does not exist on the CDN. Pinning the
// last released version is correct until this one ships. Checking only
// PKG_VERSION made `npm run build` fail on every fresh branch.
var RELEASED_VERSION = (function() {
  try {
    var m = /^## v(\d+\.\d+\.\d+) \(\d{4}-\d{2}-\d{2}\)/m
      .exec(readFileSync(resolve(ROOT, 'CHANGELOG.md'), 'utf8'));
    return m ? m[1] : PKG_VERSION;
  } catch (e) {
    return PKG_VERSION;
  }
})();

// ── CLI flags ───────────────────────────────────────────────────────
var VERBOSE = process.argv.indexOf('--verbose') !== -1;
var HELP = process.argv.indexOf('--help') !== -1 || process.argv.indexOf('-h') !== -1;
var LIST_RULES = process.argv.indexOf('--list-rules') !== -1;

if (HELP) {
  console.log(
    'drift-lint -- keep docs honest\n' +
    '\n' +
    'Scans release-facing files (docs/, pages/, examples/, root .md files)\n' +
    'and library source (src/, with its own stricter rules)\n' +
    'for stale API references, removed function names, renamed fields, and\n' +
    'structural anti-patterns. Extracts the real public API from src/ at\n' +
    'runtime and cross-references every bw.XXX() call in scanned files.\n' +
    '\n' +
    'Usage:\n' +
    '  npm run lint:drift              run all rules\n' +
    '  node tools/drift-lint.js        same thing, direct invocation\n' +
    '\n' +
    'Options:\n' +
    '  --verbose       show honored ignore blocks and config excludes\n' +
    '  --list-rules    print the rule inventory and exit\n' +
    '  --help, -h      show this help\n' +
    '\n' +
    'Ignore pragmas (works in any comment style):\n' +
    '  drift-lint:ignore-next-line: reason   suppress one line\n' +
    '  drift-lint:ignore-start: reason       block start\n' +
    '  drift-lint:ignore-end                 block end\n' +
    '\n' +
    'Config: .drift-lint-config.json (per-rule file excludes)\n' +
    'Docs:   docs/drift-lint.md\n' +
    'Exit:   0 = clean, 1 = violations found'
  );
  process.exit(0);
}

// ── Config file ─────────────────────────────────────────────────────
// .drift-lint-config.json: per-rule file excludes managed as data, not code.
// Format: { "exclude": { "rule-id": ["relative/path", ...], "*": ["globally-excluded"] } }

var CONFIG_PATH = resolve(ROOT, '.drift-lint-config.json');
var configExclude = {};
try {
  var configRaw = readFileSync(CONFIG_PATH, 'utf8');
  var config = JSON.parse(configRaw);
  if (config.exclude) configExclude = config.exclude;
} catch (_) { /* no config or parse error — proceed without */ }

// ── Public API extraction ────────────────────────────────────────────
// Builds the set of valid bw.XXX names from source files at runtime.
// This powers the stale-api rule: any bw.XXX() in docs that isn't in
// this set is flagged as a reference to a non-existent function.

function extractPublicAPI() {
  var api = new Set();
  var srcDir = resolve(ROOT, 'src');

  // 1. bw.XXX = function|value from bitwrench.js and other src files
  var srcFiles = ['bitwrench.js', 'bitwrench-file-ops.js', 'bitwrench-code-edit.js',
                  'bitwrench-router.js', 'bitwrench-styles.js',
                  'bitwrench-util-css.js', 'bitwrench-util-color.js',
                  'bitwrench-debug.js'];
  for (var i = 0; i < srcFiles.length; i++) {
    var fpath = resolve(srcDir, srcFiles[i]);
    var content;
    try { content = readFileSync(fpath, 'utf8'); } catch (_) { continue; }
    var lines = content.split('\n');
    for (var li = 0; li < lines.length; li++) {
      // Match: bw.xxx = function, bw.xxx = imported, bw.xxx = value
      var m = lines[li].match(/^\s*bw\.([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=/);
      if (m && m[1]) api.add(m[1]);
    }
  }

  // 2. Object-literal properties on the bw object (bitwrench.js top-level)
  //    e.g. "  getVersion: function() {"  or  "  version: VERSION_INFO.version,"
  var mainPath = resolve(srcDir, 'bitwrench.js');
  try {
    var mainContent = readFileSync(mainPath, 'utf8');
    var mainLines = mainContent.split('\n');
    for (var mi = 0; mi < mainLines.length; mi++) {
      var pm = mainLines[mi].match(/^\s+([a-zA-Z_$][a-zA-Z0-9_$]*):\s*(?:function|VERSION)/);
      if (pm && pm[1]) api.add(pm[1]);
      // Stop scanning object literal after closing brace
      if (/^};/.test(mainLines[mi])) break;
    }
  } catch (_) {}

  // 3. export function makeXxx from bitwrench-bccl.js (become bw.makeXxx)
  var exportFiles = ['bitwrench-bccl.js', 'bitwrench-color-utils.js'];
  for (var ei = 0; ei < exportFiles.length; ei++) {
    var epath = resolve(srcDir, exportFiles[ei]);
    try {
      var econtent = readFileSync(epath, 'utf8');
      var elines = econtent.split('\n');
      for (var eli = 0; eli < elines.length; eli++) {
        var em = elines[eli].match(/^export function\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/);
        if (em && em[1]) api.add(em[1]);
      }
    } catch (_) {}
  }

  // 4. Known property names that aren't caught by patterns above
  ['BCCL', 'DOM', 'debug', 'remote', 'to', '$'].forEach(function(n) { api.add(n); });

  return api;
}

var PUBLIC_API = extractPublicAPI();

// ── Stale pattern rules ──────────────────────────────────────────────
// Each rule: { id, pattern (regex), message, allowIn (optional array of globs) }

var RULES = [
  {
    id: 'client.render',
    pattern: /client\.render\s*\(/g,
    message: 'client.render() → client.mount()'
  },
  {
    id: 'client.exec',
    pattern: /client\.exec\s*\(/g,
    message: 'client.exec() removed in v2.1'
  },
  {
    id: 'client.register',
    pattern: /client\.register\s*\(/g,
    message: 'client.register() removed in v2.1'
  },
  {
    id: 'bw.createDOM',
    pattern: /bw\.createDOM\s*\(/g,
    message: 'bw.createDOM() → bw.create()'
  },
  {
    id: 'bw.cleanup',
    pattern: /bw\.cleanup\s*\(/g,
    message: 'bw.cleanup() → bw.unmount()'
  },
  {
    id: 'bw.component',
    pattern: /bw\.component\s*\(/g,
    message: 'bw.component() removed in v2.1',
    contextExclude: [
      /removed|was removed|no longer|No bw\.component/i  // OK if explaining removal
    ]
  },
  {
    id: 'data-bw-action',
    pattern: /data-bw-action/g,
    message: 'data-bw-action → bw_act_* CSS class'
  },
  {
    // A fabricated owner (github.com/nicktackes/bitwrench) sat in the embedded
    // C headers and the Rust Cargo.toml from 2026-03 until v2.1.0 removed it.
    // It never shipped, but nothing would have caught it if it had -- and the
    // embedded registries display these URLs on the package page.
    id: 'foreign-repo-url',
    pattern: /github\.com\/(?!deftio\/)[A-Za-z0-9_.-]+\/bitwrench/g,
    message: 'bitwrench repo URL must point at github.com/deftio/bitwrench'
  },
  {
    id: 'allowExec',
    pattern: /allowExec/g,
    message: 'allowExec removed in v2.1'
  },
  {
    id: '--allow-exec',
    pattern: /--allow-exec/g,
    message: '--allow-exec flag removed in v2.1'
  },
  {
    id: 'wire:target',
    pattern: /"target"\s*:/g,
    message: 'Wire field "target" → "ref"',
    // Exclude: HTML target attr, tsconfig target, router target, Rust event.target
    contextExclude: [
      /target.*ES20/i,        // tsconfig "target": "ES2020"
      /a\.target|target="_/i, // HTML <a target=
      /target.*#/,            // router target: '#app'
      /event\[.target.\]/     // Rust event["target"]
    ]
  },
  {
    id: 'wire:node',
    pattern: /"node"\s*:/g,
    message: 'Wire field "node" → "taco"',
    contextExclude: [
      /moduleResolution.*node/i,  // tsconfig "moduleResolution": "node"
      /command.*node/i            // MCP config "command": "node"
    ]
  },
  {
    id: '/exec',
    pattern: /\/exec\b/g,
    message: '/exec REPL command removed in v2.1',
    contextExclude: [
      /removed|was removed|no longer/i  // OK if explaining removal
    ]
  },
  {
    id: 'parseRJSON',
    pattern: /parseRJSON/g,
    message: 'bw.parseRJSON → bw.parseJSONFlex'
  },
  {
    id: 'levels-taxonomy',
    pattern: /Level [012]\b/g,
    message: 'Level 0/1/2 taxonomy removed in v2.1 — use descriptive names',
    contextExclude: [
      /removed|was removed|no longer/i,   // OK if explaining removal
      /heading.*level|h[1-6].*level/i,    // heading-level references
      /level.*deep|depth.*level/i          // inspect depth references
    ]
  },
  {
    id: 'toggleStyles',
    pattern: /toggleStyles/g,
    message: 'bw.toggleStyles() → bw.toggleThemeMode()',
    contextExclude: [
      /removed|was removed|renamed|no longer|SUPERSEDED/i
    ]
  },
  {
    // bw.DOM is bw.mount (same function); both return the mounted element.
    // agents.md and llms.txt said "void" until 2.1.9, teaching agents to drop
    // the handle.
    id: 'dom-returns-void',
    pattern: /bw\.DOM\([^)]*\)[^|\n]*\|\s*void/g,
    message: 'bw.DOM returns the mounted element (it is bw.mount)'
  },
  {
    // A TACO needs t. An object without it renders as the text [object Object].
    id: 't-defaults-div',
    pattern: /defaults? to ['"]?div['"]? if omitted/gi,
    message: 't is required -- an object with no t renders as text, not a div'
  },
  {
    // An explicit CDN pin that is not this version. Channel pins (@2, @2.1) are
    // fine and stay current on their own; a full version pin goes stale
    // silently, and the embedded examples sat on 2.0.17 for months, telling
    // people to download a bundle from two minor versions back.
    id: 'stale-cdn-pin',
    pattern: new RegExp('bitwrench@(?!(?:' +
      [PKG_VERSION, RELEASED_VERSION].map(function(v) { return v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }).join('|') +
      ')\\b)\\d+\\.\\d+\\.\\d+', 'g'),
    message: 'pinned bitwrench version is neither the current release (' +
      RELEASED_VERSION + ') nor this one (' + PKG_VERSION +
      ') -- use @2 or @2.1 for a channel, or pin one of those',
    contextExclude: [/upgrade|migrat|older|previous|was pinned|history/i]
  },
  {
    // Class names with no rule in the stylesheet. makeButton/makeCard/makeTable
    // emit bw_bccl_*; the bare forms were never generated. Until 2.1.9 this rule
    // only read .md files and exempted class: lines, so ~100 dead uses sat in
    // pages/ and examples/ -- including the README's first button.
    id: 'dead-bccl-class',
    pattern: /(?<![\w-])bw_(?:card(?:_header|_body|_title|_footer)?|btn(?:_primary|_secondary|_sm|_lg|_outline_\w+)?|table(?:_hover|_striped)?|bccl_table_sm)(?![\w-])/g,
    message: 'no such class -- makeX() emits bw_bccl_card / bw_bccl_btn (+ bw_primary, bw_bccl_btn_sm) / bw_bccl_table',
    fileExclude: /bitwrench_api\.md|08-api-reference\.html/,   // generated from JSDoc
    contextExclude: [/removed|renamed|no longer|never (?:existed|generated)|no such class/i]
  },
  {
    id: 'bw-container',
    pattern: /bw-container/g,
    message: 'bw-container → bw_container (underscore canonical)'
  },
  {
    id: 'normalizeClass',
    pattern: /normalizeClass/g,
    message: 'bw.normalizeClass() does not exist — remove reference'
  },
  {
    id: 'three-level',
    pattern: /three-level/g,
    message: 'three-level → component model (state-management.md uses stages, not a fixed count)'
  },
  {
    id: 'outline-hyphen',
    pattern: /outline-(?:primary|secondary|success|danger|warning|info|light|dark)/g,
    message: 'outline-variant → outline_variant (underscore canonical)',
    fileFilter: /\.(md|html)$/,
    contextExclude: [
      /or .outline-/,             // explaining both forms
      /btn-outline-/,             // Bootstrap class names in comparison code
      /outline-offset|outline-color|outline-style|outline-width/  // CSS properties
    ]
  },
  {
    id: 'reactive-self',
    pattern: /\breactive\b/gi,
    message: '"reactive" as self-description — use "explicit stateful" or "state + explicit re-render"',
    fileFilter: /\.(md|html)$/,
    fileExclude: /framework-translation-table|bitwrench-for-wasm/,
    contextExclude: [
      /Coming from React|React\/Vue|vs React|compared to|React-style|framework comparison|Reactive frameworks/i,  // comparative content OK
      /SUPERSEDED|removed|was reactive/i,  // explaining the change
      /not reactive|non-reactive|isn.t reactive|without reactive|explicit.not.reactive|no reactiv/i,  // negations OK
      /zero reactive/i,     // negation: "zero reactive state"
      /CSS reactive|CSS.*react|react.*CSS/i,  // CSS context
      /\.reactive/,                            // CSS class name
      /Yew|Leptos|Dioxus|Vue|Svelte|Solid|Angular/i,  // describing other frameworks
      /does NOT do|doesn.t do/i,  // saying what bitwrench doesn't do
      /bitwrench does not/i,      // same
      /Log search is reactive/i   // fictional product copy, not bitwrench
    ]
  },
  {
    id: 'getHandle',
    pattern: /getHandle/g,
    message: 'bw.getHandle() removed in v2.1 — handles live on el.bw directly',
    contextExclude: [
      /removed|was removed|no longer|SUPERSEDED/i
    ]
  },
  {
    id: 'update-as-rerender',
    // Prose claiming bw.update() re-renders — it dispatches to el.bw.update();
    // re-render is bw.refresh(). Catches "call bw.update(el) to re-render" style text.
    pattern: /bw\.update\([^)]*\)[^.\n]{0,40}re-?render|re-?render[^.\n]{0,40}bw\.update\(/gi,
    message: 'bw.update() dispatches to el.bw.update(); re-render is bw.refresh()',
    contextExclude: [
      /never|not|instead of|rather than|vs\.?|whereas/i  // contrasting the two correctly
    ]
  },
  {
    id: 'mounted-event-wiring',
    // Structural rule: DOM event handlers attached via addEventListener inside
    // o.mounted. Handlers wired this way are lost on bw.refresh() — the docs
    // mark this pattern WRONG. Use a: { onclick: fn } instead.
    // Anchor: "mounted:" — evidence: an interactive-event listener within 3 lines.
    pattern: /\bmounted\s*:/,
    followedBy: /\.addEventListener\(\s*['"](?:click|input|change|submit|keydown|keyup|pointerdown|pointerup|touchstart)['"]/,
    within: 3,
    message: 'event handler wired in o.mounted is lost on bw.refresh() — use a: { onclick: fn }',
    fileFilter: /\.(html|js)$/,
    contextExclude: [
      /['"`].*addEventListener.*['"`]/,  // quoted demo/comparison code strings
      /window\.addEventListener|document\.addEventListener/  // page-level listeners are fine
    ]
  },
  {
    // bitwrench's design system uses palette/layout JS tokens, not var(--bw_*).
    // User CSS may use platform custom properties, but first-party docs/examples
    // must not teach var(--bw_*) as the theming path.
    id: 'css-var-bw',
    pattern: /var\(--bw[_-]/g,
    message: 'var(--bw_*) → styles.palette / styles.layout tokens (or .bw_bg_* / .bw_text_* classes)',
    contextExclude: [
      /does not use var\(--bw|no var\(--bw|never.*var\(--bw|not use var\(--bw|not var\(--bw/i,
      /WRONG|wrong --|anti-pattern|do not|don't use/i,
      /→ styles\.palette|→ .*palette/  // migration messages naming the old form
    ]
  },

  {
    // Never existed in the stylesheet; the quickstart used it until 2.1.9 and
    // its task list rendered unstyled.
    id: 'bw_list_item',
    pattern: /\bbw_list_item\b/g,
    message: 'bw_list_item is not a class -- bw_list_group_item'
  },

  // ── Library-source rules (src: true) ──
  // These run only on src/, where the rules are stricter than for docs and
  // examples: app code may use data-* and custom properties, bitwrench may not.
  {
    // Identity and state live in bw_* classes, closures, DOM properties or
    // o.state -- never data-* attributes (v2.0.19 purge). makeTable's
    // data-row-key/data-col-key survived it until 2.1.9 because nothing
    // scanned src/.
    id: 'src-data-attr',
    src: true,
    pattern: /['"\[]data-[a-z]/g,
    message: 'no data-* in library source → bw_* class, closure, DOM property or o.state',
    contextExclude: [/^\s*(\*|\/\/)/]
  },
  {
    // Styles are generated from palette/layout JS values; the library defines
    // and reads no CSS custom properties. The grid gutter var(--bw_gutter_x)
    // and a dead :root font block survived until 2.1.9.
    id: 'src-css-var',
    src: true,
    pattern: /var\(--|['"]--bw[_-]/g,
    message: 'no CSS custom properties in library source → generate values with bw.css() from palette/layout',
    contextExclude: [/^\s*(\*|\/\/)/]
  }
];

if (LIST_RULES) {
  console.log('drift-lint rules (' + RULES.length + ' pattern rules + stale-api checker):\n');
  console.log('  Pattern rules:');
  for (var lr = 0; lr < RULES.length; lr++) {
    var r = RULES[lr];
    var kind = r.src ? 'src' : (r.followedBy ? 'structural' : 'name');
    console.log('    ' + r.id.padEnd(25) + ' [' + kind + ']  ' + r.message);
  }
  console.log('\n  Whole-project checks:');
  console.log('    undocumented-api          [api]       a public bw.* with no JSDoc at its assignment');
  console.log('    stale-size                [api]       a KB claim in prose with no matching artifact in dist/builds.json');
  console.log('    stale-count               [api]       an "NN components" claim that is not bw.catalog().length');
  console.log('    changelog-unreleased      [api]       a "## vX.Y.Z (unreleased)" heading for a version other than package.json');
  console.log('    taco-options-drift        [api]       a TacoOptions key in bitwrench.d.ts that no renderer path reads');
  console.log('\n  API rules:');
  console.log('    stale-api                 [api]       bw.XXX() in docs must match a real public API name');
  console.log('                                          (' + PUBLIC_API.size + ' API names extracted from src/)');
  process.exit(0);
}

// ── File collection ──────────────────────────────────────────────────

var SCAN_DIRS = ['docs', 'pages', 'examples', 'embedded_python', 'src'];
// readme.html is generated from README.md — scanning it catches "README fixed
// but build:readme not re-run", which is itself a form of drift.
// SECURITY.md names real APIs when it describes what is in and out of scope
// (bw.raw, bw.escapeHTML, the raw option), so it rots the same way any other
// doc does and belongs in the scan.
var SCAN_ROOT_FILES = ['README.md', 'CONTRIBUTING.md', 'ABOUT.md', 'SECURITY.md', 'readme.html', 'llms.txt', 'agents.md'];
var SCAN_EXTS = new Set(['.md', '.html', '.js', '.py', '.sh', '.ts', '.txt']);
var SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', 'dev', 'vendor']);

function collectFiles(dir) {
  var files = [];
  try {
    var entries = readdirSync(dir);
  } catch (_) { return files; }

  for (var i = 0; i < entries.length; i++) {
    var name = entries[i];
    if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
    var full = resolve(dir, name);
    var st;
    try { st = statSync(full); } catch (_) { continue; }
    if (st.isDirectory()) {
      files = files.concat(collectFiles(full));
    } else if (SCAN_EXTS.has(extname(name))) {
      files.push(full);
    }
  }
  return files;
}

// ── Ignore pragma ────────────────────────────────────────────────────
//
//   drift-lint:ignore-start: <reason>     ← reason is REQUIRED
//   ...exempt lines...
//   drift-lint:ignore-end
//
// Works in any comment style (//, #, <!-- -->, /* */).
//
// Structural problems (unclosed start, end without start, nested start) are
// hard ERRORS — they can silently exempt far more than intended.
// A missing reason is a WARNING, not a failure: a hotfix shouldn't be blocked
// on prose, but pragmas without context become archaeology. Add the reason.

var PRAGMA_START = /drift-lint\s*:\s*ignore-start\s*:?\s*(.*)$/;
var PRAGMA_END = /drift-lint\s*:\s*ignore-end/;
var PRAGMA_NEXT_LINE = /drift-lint\s*:\s*ignore-next-line\s*:?\s*(.*)$/;

// Computes per-line ignore state.
// Returns { ignored: bool[], blocks: [...], errors: [...], warnings: [...] }
function computeIgnores(lines, relPath) {
  var ignored = new Array(lines.length).fill(false);
  var blocks = [];
  var errors = [];
  var warnings = [];
  var openLine = -1;
  var openReason = null;

  for (var i = 0; i < lines.length; i++) {
    // Single-line pragma: ignores the NEXT line only
    var nextLineMatch = lines[i].match(PRAGMA_NEXT_LINE);
    if (nextLineMatch) {
      var nlReason = nextLineMatch[1].replace(/--!?>.*$|\*\/.*$/, '').trim();
      if (!nlReason) {
        warnings.push(relPath + ':L' + (i + 1) + ' — ignore-next-line has no reason; add one so future readers know what was intended');
      }
      ignored[i] = true;
      if (i + 1 < lines.length) {
        ignored[i + 1] = true;
        blocks.push({ file: relPath, from: i + 1, to: i + 2, reason: nlReason || '(no reason given)' });
      }
      i++; // skip the next line in the loop
      continue;
    }
    var startMatch = lines[i].match(PRAGMA_START);
    if (startMatch) {
      if (openLine !== -1) {
        errors.push(relPath + ':L' + (i + 1) + ' — ignore-start inside an open ignore block (started L' + (openLine + 1) + ')');
        continue;
      }
      var reason = startMatch[1].replace(/--!?>.*$|\*\/.*$/, '').trim();
      if (!reason) {
        warnings.push(relPath + ':L' + (i + 1) + ' — ignore block has no reason; add one (drift-lint:ignore-start: <why>) so future readers know what was intended');
      }
      openLine = i;
      openReason = reason || '(no reason given)';
      ignored[i] = true;
      continue;
    }
    if (PRAGMA_END.test(lines[i])) {
      if (openLine === -1) {
        errors.push(relPath + ':L' + (i + 1) + ' — ignore-end without matching ignore-start');
        continue;
      }
      ignored[i] = true;
      blocks.push({ file: relPath, from: openLine + 1, to: i + 1, reason: openReason });
      openLine = -1;
      openReason = null;
      continue;
    }
    if (openLine !== -1) ignored[i] = true;
  }

  if (openLine !== -1) {
    errors.push(relPath + ':L' + (openLine + 1) + ' — ignore-start never closed (add drift-lint:ignore-end)');
  }
  return { ignored: ignored, blocks: blocks, errors: errors, warnings: warnings };
}

// ── Scan ─────────────────────────────────────────────────────────────

function ruleApplies(rule, relPath) {
  if (rule.fileFilter && !rule.fileFilter.test(relPath)) return false;
  if (rule.fileExclude && rule.fileExclude.test(relPath)) return false;
  // Config-based per-rule excludes
  var ruleExcludes = configExclude[rule.id];
  if (ruleExcludes && ruleExcludes.indexOf(relPath) !== -1) return false;
  // Global config excludes (keyed by "*")
  var globalExcludes = configExclude['*'];
  if (globalExcludes && globalExcludes.indexOf(relPath) !== -1) return false;
  return true;
}

function contextExcluded(rule, line) {
  if (!rule.contextExclude) return false;
  for (var ci = 0; ci < rule.contextExclude.length; ci++) {
    if (rule.contextExclude[ci].test(line)) return true;
  }
  return false;
}

function scanFile(filePath, content) {
  var hits = [];
  var lines = content.split('\n');
  var relPath = relative(ROOT, filePath);
  // src/ gets only the src: true rules; everything else only the doc rules
  var isSrc = relPath.indexOf('src/') === 0;

  var ig = computeIgnores(lines, relPath);
  pragmaErrors = pragmaErrors.concat(ig.errors);
  pragmaWarnings = pragmaWarnings.concat(ig.warnings);
  ignoreBlocks = ignoreBlocks.concat(ig.blocks);

  for (var li = 0; li < lines.length; li++) {
    if (ig.ignored[li]) continue;
    var line = lines[li];

    for (var ri = 0; ri < RULES.length; ri++) {
      var rule = RULES[ri];
      if (!!rule.src !== isSrc || !ruleApplies(rule, relPath)) continue;

      rule.pattern.lastIndex = 0;
      if (!rule.pattern.test(line)) continue;

      if (rule.followedBy) {
        // Structural rule: anchor matched; look for evidence within N lines
        // (including the anchor line itself). contextExclude is applied to
        // the EVIDENCE line, since that's where false-positive context lives.
        var window = rule.within || 3;
        var evidenceLine = -1;
        for (var wi = 0; wi <= window && li + wi < lines.length; wi++) {
          if (ig.ignored[li + wi]) continue;
          rule.followedBy.lastIndex = 0;
          if (rule.followedBy.test(lines[li + wi]) && !contextExcluded(rule, lines[li + wi])) {
            evidenceLine = li + wi;
            break;
          }
        }
        if (evidenceLine === -1) continue;
        hits.push({
          file: relPath,
          line: evidenceLine + 1,
          rule: rule.id,
          message: rule.message,
          text: lines[evidenceLine].trim().substring(0, 120)
        });
      } else {
        if (contextExcluded(rule, line)) continue;
        hits.push({
          file: relPath,
          line: li + 1,
          rule: rule.id,
          message: rule.message,
          text: line.trim().substring(0, 120)
        });
      }
    }
  }

  // ── Stale API check ───────────────────────────────────────────────
  // For .md and .html files, find every bw.XXX() call at namespace level
  // and verify it exists in the public API extracted from source.
  // EXCLUDES: el.bw.XXX() (handle/slot calls on component instances),
  //   private names (_xxx), removal notes, changelog entries.
  if (/\.(md|html)$/.test(relPath)) {
    var staleApiRule = { id: 'stale-api', fileFilter: null, fileExclude: null };
    if (ruleApplies(staleApiRule, relPath)) {
      // Match bw.XXX( but NOT .bw.XXX( or el.bw.XXX( -- those are handle calls
      var API_REF = /(?<![.\w])bw\.([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/g;
      for (var ai = 0; ai < lines.length; ai++) {
        if (ig.ignored[ai]) continue;
        var aline = lines[ai];
        API_REF.lastIndex = 0;
        var am;
        while ((am = API_REF.exec(aline)) !== null) {
          var name = am[1];
          // Skip private/internal names (underscore prefix)
          if (name.charAt(0) === '_') continue;
          // Skip generic naming patterns (bw.makeXxx, bw.XXX as convention)
          if (/[Xx]{2}|[A-Z]{3}/.test(name)) continue;
          if (!PUBLIC_API.has(name)) {
            // Skip if the line is clearly explaining removal/history
            if (/removed|was removed|renamed|no longer|SUPERSEDED|deprecated|v2\.0|v1\.|No bw\./i.test(aline)) continue;
            // Skip changelog entries
            if (/CHANGELOG|## \[?\d+\.\d+/i.test(relPath)) continue;
            hits.push({
              file: relPath,
              line: ai + 1,
              rule: 'stale-api',
              message: 'bw.' + name + '() not found in public API',
              text: aline.trim().substring(0, 120)
            });
          }
        }
      }
    }
  }

  return hits;
}

// ── Main ─────────────────────────────────────────────────────────────

var allHits = [];
var fileCount = 0;
var pragmaErrors = [];
var pragmaWarnings = [];
var ignoreBlocks = [];

// Scan root-level files
for (var ri = 0; ri < SCAN_ROOT_FILES.length; ri++) {
  var rootFile = resolve(ROOT, SCAN_ROOT_FILES[ri]);
  var rootContent;
  try {
    rootContent = readFileSync(rootFile, 'utf8');
  } catch (_) { continue; }
  fileCount++;
  var rootHits = scanFile(rootFile, rootContent);
  allHits = allHits.concat(rootHits);
}

// Scan directories
for (var di = 0; di < SCAN_DIRS.length; di++) {
  var dir = resolve(ROOT, SCAN_DIRS[di]);
  var files = collectFiles(dir);
  for (var fi = 0; fi < files.length; fi++) {
    fileCount++;
    var content;
    try {
      content = readFileSync(files[fi], 'utf8');
    } catch (_) { continue; }
    var hits = scanFile(files[fi], content);
    allHits = allHits.concat(hits);
  }
}

// ── Whole-project checks (not per-line patterns) ─────────────────────
//
// These two compare the docs against the code as a whole, which a pattern
// cannot do. Both exist because the same drift happened more than once:
// public APIs with no JSDoc never reached the generated reference (49 of 166
// at one point), and size claims in prose went stale three times in a week.

// 1. undocumented-api -- a public bw.* with no JSDoc block at its assignment.
(function checkUndocumentedAPI() {
  var rule = { id: 'undocumented-api', fileFilter: null, fileExclude: null };
  if (!ruleApplies(rule, 'src')) return;

  // Values and removed stubs whose docs live elsewhere; mirrors the allowlist
  // in test/bitwrench_test_meta.js.
  var ALLOW = {
    compile: 1, remote: 1, version: 1, versionInfo: 1, BCCL: 1,
    THEME_PRESETS: 1, DEFAULT_PALETTE_CONFIG: 1, SPACING_PRESETS: 1,
    RADIUS_PRESETS: 1, ELEVATION_PRESETS: 1, MOTION_PRESETS: 1, TYPE_RATIO_PRESETS: 1
  };

  var srcDir = resolve(ROOT, 'src');
  var publicNames = Object.keys(bwLib).filter(function(k) { return !/^_/.test(k) && !ALLOW[k]; });
  var documented = {};
  extractAll(srcDir, new Set(Object.keys(bwLib).filter(function(k) { return !/^_/.test(k); })))
    .forEach(function(e) { documented[e.name.replace(/^bw\./, '')] = true; });

  var undocumented = publicNames.filter(function(n) { return !documented[n]; });
  if (!undocumented.length) return;

  // Point at the assignment so the fix is one jump away.
  var files = ['bitwrench.js', 'bitwrench-bccl.js', 'bitwrench-router.js',
    'bitwrench-file-ops.js', 'bitwrench-color-utils.js', 'bitwrench-utils.js', 'bitwrench-styles.js'];
  undocumented.forEach(function(name) {
    var where = { file: 'src', line: 0 };
    for (var i = 0; i < files.length; i++) {
      var full = resolve(srcDir, files[i]);
      if (!existsSync(full)) continue;
      var lines = readFileSync(full, 'utf8').split('\n');
      for (var l = 0; l < lines.length; l++) {
        if (new RegExp('^\\s*bw\\.' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*=').test(lines[l])) {
          where = { file: 'src/' + files[i], line: l + 1 };
          break;
        }
      }
      if (where.line) break;
    }
    allHits.push({
      file: where.file,
      line: where.line,
      rule: 'undocumented-api',
      message: 'bw.' + name + ' is public but has no JSDoc at its assignment, so it is missing from docs/bitwrench_api.md',
      text: 'add a /** ... @param ... @returns ... @category ... */ block, or allowlist it with a reason'
    });
  });
})();

// 3. taco-options-drift -- a TacoOptions key the renderer never reads.
//
// src/bitwrench.d.ts declared `userTag` and `events` for releases while no
// renderer path consulted either, so TypeScript certified two options that
// silently did nothing: write `o: { events: { save: fn } }`, get no error and
// no handler. `userTag` outlived ComponentHandle (removed in 2.0.19) and
// `events` was never wired. Found by review, not by any check -- hence this
// one. The renderer is the source of truth; the types are checked against it.
(function checkTacoOptionsDrift() {
  var rule = { id: 'taco-options-drift', fileFilter: null, fileExclude: null };
  if (!ruleApplies(rule, 'src')) return;

  var dtsPath = resolve(ROOT, 'src', 'bitwrench.d.ts');
  var srcPath = resolve(ROOT, 'src', 'bitwrench.js');
  if (!existsSync(dtsPath) || !existsSync(srcPath)) return;

  var dts = readFileSync(dtsPath, 'utf8');
  var block = /export interface TacoOptions\s*\{([\s\S]*?)\n\}/.exec(dts);
  if (!block) return;

  // Keys declared on the interface, ignoring comment lines.
  var declared = [];
  block[1].split('\n').forEach(function(line) {
    var m = /^\s*([A-Za-z_$][\w$]*)\??\s*:/.exec(line);
    if (m && !/^\s*\*/.test(line)) declared.push(m[1]);
  });
  if (!declared.length) return;

  // Keys the renderer actually consults, as `opts.<key>` or `o.<key>`.
  var src = readFileSync(srcPath, 'utf8');
  var read = {};
  var re = /\b(?:opts|o)\.([A-Za-z_$][\w$]*)/g;
  var m2;
  while ((m2 = re.exec(src))) read[m2[1]] = true;

  var dtsLines = dts.split('\n');
  declared.filter(function(k) { return !read[k]; }).forEach(function(k) {
    var line = 0;
    for (var i = 0; i < dtsLines.length; i++) {
      if (new RegExp('^\\s*' + k + '\\??\\s*:').test(dtsLines[i])) { line = i + 1; break; }
    }
    allHits.push({
      file: 'src/bitwrench.d.ts',
      line: line,
      rule: 'taco-options-drift',
      message: 'TacoOptions declares o.' + k + ' but no renderer path reads opts.' + k +
        ' -- the types would certify an option that does nothing',
      text: 'wire it in _createNode/_hydrateElement, or remove it from the interface'
    });
  });
})();

// 4. bccl-config-drift -- a *Config interface that disagrees with its factory.
//
// Ten BCCL config interfaces in src/bitwrench.d.ts certified props the
// factories never read (`closable`, `clickable`, `outline`) and omitted ones
// they do (`closeButton`, `onClose`, `subtitle`), so TypeScript-clean code
// warned at runtime and `makeInput({ class })` type-checked while erasing the
// form-control class (#114). The unknown-prop guard already parses each
// factory's destructuring pattern at runtime; this reads the same pattern
// from source and holds the .d.ts to it in both directions. Factories that
// take `...rest` pass unknown keys through as attributes, so for them only
// the "declared but unread" direction is skipped.
(function checkBcclConfigDrift() {
  var rule = { id: 'bccl-config-drift', fileFilter: null, fileExclude: null };
  if (!ruleApplies(rule, 'src')) return;

  var dtsPath = resolve(ROOT, 'src', 'bitwrench.d.ts');
  var bcclPath = resolve(ROOT, 'src', 'bitwrench-bccl.js');
  var corePath = resolve(ROOT, 'src', 'bitwrench.js');
  if (!existsSync(dtsPath) || !existsSync(bcclPath) || !existsSync(corePath)) return;
  var dts = readFileSync(dtsPath, 'utf8');
  var dtsLines = dts.split('\n');
  var sources = readFileSync(bcclPath, 'utf8') + '\n' + readFileSync(corePath, 'utf8');

  // Keys every factory takes (FactoryProps), never flagged.
  var universal = { id: 1, 'class': 1, className: 1 };

  // interface -> factories, from the Bitwrench interface signatures
  var users = {};
  var sigRe = /^\s*(make[A-Z]\w*)\(config\?:\s*(\w+Config)/gm, sm;
  while ((sm = sigRe.exec(dts))) {
    if (sm[2] === 'ComponentConfig' || sm[2] === 'StyleConfig') continue;
    (users[sm[2]] = users[sm[2]] || []).push(sm[1]);
  }

  // factory -> { keys, rest } from its destructuring pattern in source
  function patternOf(name) {
    var fm = new RegExp('(?:^export function ' + name + '\\s*\\([^)]*\\)\\s*\\{|^bw\\.' + name + ' = function\\s*\\([^)]*\\)\\s*\\{)', 'm').exec(sources);
    if (!fm) return null;
    var body = sources.slice(fm.index, fm.index + 6000);
    var dm = /(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*(?:props|config)/.exec(body);
    if (!dm) return null;
    var pat = dm[1].replace(/\s+/g, ' ');
    var keys = {}, re = /(?:^|,)\s*([A-Za-z_$][\w$]*)\s*(?=[,:=]|$)/g, k;
    while ((k = re.exec(pat))) if (k[1] !== '_c') keys[k[1]] = true;
    return { keys: keys, rest: pat.indexOf('...') !== -1 };
  }

  function lineOf(iface, key) {
    var inIface = false;
    for (var i = 0; i < dtsLines.length; i++) {
      if (new RegExp('^export interface ' + iface + '\\b').test(dtsLines[i])) inIface = true;
      else if (inIface && /^\}/.test(dtsLines[i])) return 0;
      if (inIface && key && new RegExp('^\\s*' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\??\\s*:').test(dtsLines[i])) return i + 1;
      if (inIface && !key) return i + 1;
    }
    return 0;
  }

  Object.keys(users).forEach(function(iface) {
    var block = new RegExp('export interface ' + iface + '\\b[^{]*\\{([\\s\\S]*?)\\n\\}').exec(dts);
    if (!block) return;
    var declared = {};
    block[1].split('\n').forEach(function(line) {
      var m = /^\s*([A-Za-z_$][\w$]*)\??\s*:/.exec(line);
      if (m && !/^\s*(\*|\/\/)/.test(line)) declared[m[1]] = true;
    });
    var readByAny = {}, allRest = true;
    users[iface].forEach(function(f) {
      var p = patternOf(f);
      if (!p) return;
      if (!p.rest) allRest = false;
      Object.keys(p.keys).forEach(function(k) { readByAny[k] = true; });
      // read by this factory but not declared
      Object.keys(p.keys).forEach(function(k) {
        if (universal[k] || declared[k]) return;
        allHits.push({
          file: 'src/bitwrench.d.ts', line: lineOf(iface), rule: 'bccl-config-drift',
          message: iface + ' omits `' + k + '`, which bw.' + f + ' reads from its props',
          text: 'add `' + k + '?: ...` to ' + iface + ' (the factory pattern is the source of truth)'
        });
      });
    });
    // declared but read by no factory (skip when every user passes ...rest through)
    if (!allRest) {
      Object.keys(declared).forEach(function(k) {
        if (universal[k] || readByAny[k]) return;
        allHits.push({
          file: 'src/bitwrench.d.ts', line: lineOf(iface, k), rule: 'bccl-config-drift',
          message: iface + ' declares `' + k + '` but no factory using it (' + users[iface].join(', ') + ') reads that prop -- TypeScript would certify an option the guard warns about',
          text: 'remove it from ' + iface + ', or make the factory read it'
        });
      });
    }
  });

  // StyleConfig: keys must be read as config.<key> / fullConfig.<key> somewhere in the style engine.
  var styleBlock = /export interface StyleConfig\s*\{([\s\S]*?)\n\}/.exec(dts);
  if (styleBlock) {
    var engine = sources + '\n' + readFileSync(resolve(ROOT, 'src', 'bitwrench-styles.js'), 'utf8') + '\n' + readFileSync(resolve(ROOT, 'src', 'bitwrench-color-utils.js'), 'utf8');
    var read = {}, rr = /\b(?:config|fullConfig|cfg)\.([A-Za-z_$][\w$]*)/g, rm;
    while ((rm = rr.exec(engine))) read[rm[1]] = true;
    styleBlock[1].split('\n').forEach(function(line) {
      var m = /^\s*([A-Za-z_$][\w$]*)\??\s*:/.exec(line);
      if (!m || /^\s*(\*|\/\/)/.test(line) || read[m[1]]) return;
      allHits.push({
        file: 'src/bitwrench.d.ts', line: lineOf('StyleConfig', m[1]), rule: 'bccl-config-drift',
        message: 'StyleConfig declares `' + m[1] + '` but nothing in the style engine reads config.' + m[1],
        text: 'remove it, or read it in makeStyles/resolveLayout/derivePalette'
      });
    });
  }
})();

// 2. stale-size -- a size claim in prose that matches no shipped artifact.
(function checkSizeClaims() {
  var rule = { id: 'stale-size', fileFilter: null, fileExclude: null };
  var buildsPath = resolve(ROOT, 'dist', 'builds.json');
  if (!existsSync(buildsPath)) return;

  var builds;
  try { builds = JSON.parse(readFileSync(buildsPath, 'utf8')); } catch (_) { return; }
  var entries = Array.isArray(builds.files) ? builds.files : Object.values(builds.files || {});

  // Every size a doc could legitimately be quoting, in KB.
  var realKB = {};
  var realKiB = [];   // exact KiB of every artifact, for claims with a decimal
  entries.forEach(function(f) {
    [f.gzipped, f.raw].forEach(function(bytes) {
      if (!bytes) return;
      // Prose either rounds or truncates, so both are accepted and nothing
      // else. The tolerance used to be one KB either way, which let "46 KB"
      // stand for a 48,360-byte (47.2 KB) file in nine docs through 2.1.15;
      // before that it was two, which let "45 KB" stand for 47,944 (#131).
      realKB[Math.floor(bytes / 1024)] = true;
      realKB[Math.round(bytes / 1024)] = true;
      realKiB.push(bytes / 1024);
    });
  });
  realKB[47] = true;   // the bundle budget 2.1.13 - 2.1.14, still quoted in older prose
  realKB[48] = true;   // the bundle budget since 2.1.15, quoted as a ceiling in several docs

  // A decimal claim ("44.8KB") says it is exact, so it is held to the nearest
  // artifact within 0.15 KiB rather than the rounded-KB table.
  var SIZE = /(?:~|about\s+)?(\d{2,3}(?:\.\d)?)\s?KB\b/gi;
  // Only claims about bitwrench's own artifacts, and never a line that is
  // comparing against another library.
  var OURS = /bitwrench|dist\/|\bgz|gzip|minif|lean|\bbundle\b|on disk/i;
  var THEIRS = /react|vue|svelte|angular|preact|alpine|jquery|htmx|lit\b|solid|\bframework\b/i;
  // A size that is a memory or third-party-asset cost rather than a claim about
  // one of our bundles. Tested against a window around the number, not the
  // whole line -- see the note at the skip below.
  var NOT_A_BUNDLE = /\b(RAM|flash|heap|PSRAM|image|photo|screenshot|html2canvas|Playwright|Tauri|Electron|node_modules|download)\b/i;
  // ...unless the same window names one of our files: "29.2 KB in flash" for
  // bitwrench_embedded_lean.h IS a bundle size (the gz is what goes in flash).
  var STILL_OURS = /\.gz|gzip|_embedded|\.h\b|lean|full build|umd|esm/i;
  // examples/ and the embedded_* READMEs quote sizes to people choosing a
  // flash partition; they were outside this scan until 2.1.15 (#131).
  var scanned = SCAN_ROOT_FILES.map(function(f) { return resolve(ROOT, f); })
    .concat(['docs', 'pages', 'examples', 'embedded_c', 'embedded_python', 'embedded_rust']
      .reduce(function(acc, d) { return acc.concat(collectFiles(resolve(ROOT, d))); }, []));

  scanned.forEach(function(full) {
    var relPath = relative(ROOT, full);
    if (!/\.(md|txt|html)$/.test(relPath) || !ruleApplies(rule, relPath)) return;
    if (/CHANGELOG|releases\//.test(relPath)) return;        // history is allowed to be historical
    var lines;
    try { lines = readFileSync(full, 'utf8').split('\n'); } catch (_) { return; }
    var ig = computeIgnores(lines, relPath);
    lines.forEach(function(line, i) {
      if (ig.ignored[i]) return;
      if (!OURS.test(line)) return;
      SIZE.lastIndex = 0;
      var m;
      while ((m = SIZE.exec(line))) {
        var claimed = Number(m[1]);
        var isDecimal = m[1].indexOf('.') !== -1;
        if (!isDecimal && realKB[claimed]) continue;
        if (isDecimal && realKiB.some(function(k) { return Math.abs(k - claimed) <= 0.15; })) continue;
        // Skip only when THIS size is about a memory/asset cost, not whenever
        // one of those words appears somewhere on the line. The README's
        // "165KB on disk ... from a microcontroller's flash" hid behind a
        // whole-line test for a year: the number was a bundle size and only
        // the trailing clause mentioned flash.
        var window = line.slice(Math.max(0, m.index - 28), m.index + m[0].length + 28);
        if (NOT_A_BUNDLE.test(window) && !STILL_OURS.test(window)) continue;
        // Likewise for another library's size: skip the cell that names React,
        // not the whole comparison row. A whole-line test let the bitwrench
        // cell of two comparison tables and a bwserve paragraph that mentions
        // htmx say 45 KB for a 47 KB file (2.1.15).
        if (THEIRS.test(window) && !/bitwrench|dist\/|lean|\.gz|umd|esm/i.test(window)) continue;
        allHits.push({
          file: relPath,
          line: i + 1,
          rule: 'stale-size',
          message: claimed + 'KB matches no shipped artifact in dist/builds.json' +
            ' (nearest: ' + Object.keys(realKB).map(Number).sort(function(a, b) {
              return Math.abs(a - claimed) - Math.abs(b - claimed);
            }).slice(0, 3).join('KB, ') + 'KB)',
          text: line.trim().substring(0, 120)
        });
      }
    });
  });
})();

// 3. stale-count -- "NN components" in prose must be what bw.catalog() says.
// The circuitpython README said 52 and the comparison page 47 while the
// catalog had 51; nothing checked a count until 2.1.15 (#131).
(function checkComponentCounts() {
  var rule = { id: 'stale-count', fileFilter: null, fileExclude: null };
  var expected;
  try { expected = bwLib.catalog().length; } catch (_) { return; }
  if (!expected) return;
  // Not "10,000 components" (a comma or digit before the number), and only on
  // a line that is talking about what bitwrench ships, not about how many
  // components one example uses.
  var COUNT = /(?<![\d,])\b(\d{2,3})\s+(?:UI |ready-made |built-in |make\*\(\) )?components\b/gi;
  var ABOUT_THE_LIBRARY = /bitwrench|ships|includes|comes with|library|catalog|engine/i;
  var scanned = SCAN_ROOT_FILES.map(function(f) { return resolve(ROOT, f); })
    .concat(['docs', 'pages', 'examples', 'embedded_c', 'embedded_python', 'embedded_rust']
      .reduce(function(acc, d) { return acc.concat(collectFiles(resolve(ROOT, d))); }, []));
  scanned.forEach(function(full) {
    var relPath = relative(ROOT, full);
    if (!/\.(md|txt|html)$/.test(relPath) || !ruleApplies(rule, relPath)) return;
    if (/CHANGELOG|releases\//.test(relPath)) return;
    var lines;
    try { lines = readFileSync(full, 'utf8').split('\n'); } catch (_) { return; }
    var ig = computeIgnores(lines, relPath);
    lines.forEach(function(line, i) {
      if (ig.ignored[i]) return;
      if (!ABOUT_THE_LIBRARY.test(line)) return;
      COUNT.lastIndex = 0;
      var m;
      while ((m = COUNT.exec(line))) {
        if (Number(m[1]) === expected) continue;
        allHits.push({
          file: relPath,
          line: i + 1,
          rule: 'stale-count',
          message: m[1] + ' components, but bw.catalog() lists ' + expected,
          text: line.trim().substring(0, 120)
        });
      }
    });
  });
})();

// 4. changelog-unreleased -- a "## vX.Y.Z (unreleased)" heading may name only
// the version in package.json, and only once. v2.1.15 shipped with its heading
// still reading "(unreleased)": nothing stamped the date and nothing noticed.
// tools/release.js now stamps the heading at release time; this catches the
// heading that was left behind, which is how the miss would show up again.
(function checkChangelogHeadings() {
  var rule = { id: 'changelog-unreleased', fileFilter: null, fileExclude: null };
  if (!ruleApplies(rule, 'CHANGELOG.md')) return;
  var lines;
  try { lines = readFileSync(resolve(ROOT, 'CHANGELOG.md'), 'utf8').split('\n'); } catch (_) { return; }
  var HEADING = /^## v(\d+\.\d+\.\d+)\s*\((unreleased)\)/i;
  var seen = 0;
  lines.forEach(function(line, i) {
    var m = HEADING.exec(line);
    if (!m) return;
    seen++;
    var why = null;
    if (m[1] !== PKG_VERSION) {
      why = 'v' + m[1] + ' is marked (unreleased) but package.json is at ' + PKG_VERSION + ': the heading shipped without its date';
    } else if (seen > 1) {
      why = 'more than one (unreleased) heading';
    }
    if (!why) return;
    allHits.push({
      file: 'CHANGELOG.md',
      line: i + 1,
      rule: 'changelog-unreleased',
      message: why,
      text: line.trim().substring(0, 120)
    });
  });
})();

// ── Report ───────────────────────────────────────────────────────────

if (pragmaErrors.length > 0) {
  console.log('drift-lint: malformed ignore pragma(s):\n');
  for (var pe = 0; pe < pragmaErrors.length; pe++) {
    console.log('  ' + pragmaErrors[pe]);
  }
  console.log('');
  process.exit(1);
}

if (pragmaWarnings.length > 0) {
  console.log('drift-lint: warning — ' + pragmaWarnings.length + ' ignore block(s) without a reason:\n');
  for (var pw = 0; pw < pragmaWarnings.length; pw++) {
    console.log('  ' + pragmaWarnings[pw]);
  }
  console.log('');
}

if (VERBOSE && ignoreBlocks.length > 0) {
  console.log('drift-lint: honored ignore blocks:');
  for (var ib = 0; ib < ignoreBlocks.length; ib++) {
    var b = ignoreBlocks[ib];
    console.log('  ' + b.file + ' L' + b.from + '-' + b.to + ' — ' + b.reason);
  }
  console.log('');
}

if (VERBOSE && Object.keys(configExclude).length > 0) {
  console.log('drift-lint: config excludes (.drift-lint-config.json):');
  var ceKeys = Object.keys(configExclude);
  for (var ck = 0; ck < ceKeys.length; ck++) {
    var ruleId = ceKeys[ck];
    var paths = configExclude[ruleId];
    for (var cp = 0; cp < paths.length; cp++) {
      console.log('  [' + ruleId + '] ' + paths[cp]);
    }
  }
  console.log('');
}

var ignoreNote = ignoreBlocks.length > 0
  ? ' (' + ignoreBlocks.length + ' ignore block' + (ignoreBlocks.length === 1 ? '' : 's') + ' honored)'
  : '';

if (allHits.length === 0) {
  console.log('drift-lint: ' + fileCount + ' files scanned, 0 stale patterns found' + ignoreNote + '.');
  process.exit(0);
} else {
  console.log('drift-lint: ' + fileCount + ' files scanned, ' + allHits.length + ' stale pattern(s) found:\n');
  var byFile = {};
  for (var i = 0; i < allHits.length; i++) {
    var h = allHits[i];
    if (!byFile[h.file]) byFile[h.file] = [];
    byFile[h.file].push(h);
  }
  var fileKeys = Object.keys(byFile).sort();
  for (var fk = 0; fk < fileKeys.length; fk++) {
    var fname = fileKeys[fk];
    console.log('  ' + fname);
    var fhits = byFile[fname];
    for (var hi = 0; hi < fhits.length; hi++) {
      var hit = fhits[hi];
      console.log('    L' + hit.line + ': [' + hit.rule + '] ' + hit.message);
      console.log('      ' + hit.text);
    }
    console.log('');
  }
  process.exit(1);
}
