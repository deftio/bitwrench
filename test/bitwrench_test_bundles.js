/**
 * Dist bundle smoke tests for bitwrench
 *
 * Validates that every built dist/ bundle:
 *  - Loads without error in its respective module format
 *  - Exports the expected API surface
 *  - Produces correct results for basic operations
 *  - Matches version from package.json
 *  - Has parity between minified and non-minified variants
 *
 * Because the root package.json has "type": "module", CJS/UMD/ES5 bundles
 * (which use module.exports) cannot be loaded via import() or require() from
 * this context. To test them, we temporarily write a {"type":"commonjs"}
 * package.json into dist/ so Node treats those .js files as CJS, then load
 * them via a child process.
 */

import assert from 'assert';
import { readFileSync, writeFileSync, unlinkSync, existsSync, mkdtempSync, readdirSync } from 'fs';
import { execFileSync } from 'child_process';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';
import { gzipSync, gunzipSync } from 'zlib';
import jsdom from 'jsdom';
const { JSDOM } = jsdom;

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const pkgPath = resolve(ROOT, 'package.json');
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const EXPECTED_VERSION = pkg.version;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Load an ESM bundle via dynamic import with a cache-busting query string.
 */
let esmCounter = 0;
async function loadESM(relPath) {
  const absPath = resolve(ROOT, relPath);
  const mod = await import(`${absPath}?cb=${++esmCounter}`);
  return mod;
}

/**
 * Load a CJS/UMD/ES5 bundle by copying it to a temp directory as a .cjs file.
 * This is necessary because the project's package.json has "type":"module",
 * which makes Node refuse to require() any .js file under this tree.
 * Copying to a temp dir with .cjs extension bypasses this restriction.
 *
 * Returns { keys: string[], functionNames: string[], version: string|null,
 *           htmlResult: string|null, typeOfArray: string|null,
 *           escapeResult: string|null }
 */
// Load a verify bundle in a real CJS process and report the shape the docs
// teach. Modelled on probeCJS: the repo is "type": "module", so a .js UMD file
// cannot simply be require()d from this ESM test file.
function probeVerifyCJS(relPath) {
  const absPath = resolve(ROOT, relPath);
  const tmpDir = mkdtempSync(join(tmpdir(), 'bw-verify-test-'));
  const bundleCopy = join(tmpDir, 'bundle.cjs');
  writeFileSync(bundleCopy, readFileSync(absPath, 'utf8'));
  const probe = join(tmpDir, 'probe.cjs');
  writeFileSync(probe, `
    const mod = require(${JSON.stringify(bundleCopy)});
    const { verify } = mod;
    let assertThrew = false;
    try { verify.assert({ t: 'h1', cc: 'x' }); } catch (e) { assertThrew = true; }
    console.log(JSON.stringify({
      typeofModule: typeof mod,
      destructuredIsFunction: typeof verify === 'function',
      hasAssert: typeof verify.assert === 'function',
      cleanFindings: verify({ t: 'p', c: 'hi' }),
      assertThrew: assertThrew
    }));
  `);
  const out = execFileSync(process.execPath, [probe], { encoding: 'utf8' });
  return JSON.parse(out);
}

function probeCJS(relPath) {
  const absPath = resolve(ROOT, relPath);
  const tmpDir = mkdtempSync(join(tmpdir(), 'bw-bundle-test-'));
  const bundleCopy = join(tmpDir, 'bundle.cjs');
  const probe = join(tmpDir, 'probe.cjs');

  // Copy the bundle so it has .cjs extension (Node ignores parent package.json type)
  writeFileSync(bundleCopy, readFileSync(absPath, 'utf8'));

  const script = `
    const m = require(${JSON.stringify(bundleCopy)});
    const keys = Object.keys(m);
    const functionNames = keys.filter(k => typeof m[k] === 'function');
    const version = typeof m.version === 'string' ? m.version : null;
    const htmlResult = typeof m.html === 'function'
      ? m.html({ t: 'span', c: 'x' }) : null;
    const typeOfArray = typeof m.typeOf === 'function'
      ? m.typeOf([]) : null;
    const escapeResult = typeof m.escapeHTML === 'function'
      ? m.escapeHTML('<b>') : null;
    console.log(JSON.stringify({
      keys, functionNames, version, htmlResult, typeOfArray, escapeResult
    }));
  `;
  writeFileSync(probe, script);
  try {
    const result = execFileSync(process.execPath, [probe], {
      encoding: 'utf8',
      timeout: 10000,
    });
    return JSON.parse(result.trim());
  } finally {
    try { unlinkSync(bundleCopy); } catch { /* ignore */ }
    try { unlinkSync(probe); } catch { /* ignore */ }
  }
}

/**
 * Read the first line of a bundle file and return it (the banner comment).
 */
function readBanner(relPath) {
  const absPath = resolve(ROOT, relPath);
  const content = readFileSync(absPath, 'utf8');
  // For minified files the banner may be on the first non-empty line
  const lines = content.split('\n');
  for (const line of lines) {
    if (line.trim()) return line;
  }
  return '';
}

// ---------------------------------------------------------------------------
// Expected API surfaces per package
// ---------------------------------------------------------------------------

const CORE_FUNCTIONS = [
  'html', 'create', 'DOM', 'mount', 'uuid', 'typeOf',
  'escapeHTML', 'hexToHsl', 'makeStyles', 'css', 'loremIpsum',
  'hslToHex', 'adjustLightness', 'mixColor', 'relativeLuminance',
  'textOnColor', 'deriveShades', 'derivePalette',
  'colorParse', 'colorRgbToHsl', 'colorHslToRgb', 'colorInterp',
  'arrayUniq', 'arrayBinA', 'arrayBNotInA',
  'mapScale', 'clip', 'choice', 'naturalCompare',
  'multiArray', 'setIntervalX',
];

// The four names the entry always re-exported. The factories are checked
// separately and dynamically: this list being the WHOLE expectation is how
// `import { makeCard } from 'bitwrench/bccl'` stayed undefined for every
// factory while this test passed.
const BCCL_EXPORTS = [
  'BCCL', 'make', 'registerBCCL', 'variantClass',
];

const CODE_EDIT_EXPORTS = [
  'tokenizeJS', 'tokenizeCSS', 'tokenizeHTML', 'highlight',
  'codeEditor', 'install', 'CSS_TEXT',
];

const UTIL_CSS_EXPORTS = [
  'utilCSS', 'install',
];

const UTIL_COLOR_EXPORTS = [
  'colorParse', 'colorRgbToHsl', 'colorHslToRgb', 'colorInterp',
  'utilColor', 'install',
];

const BWSERVE_EXPORTS = [
  'create', 'version', 'BwServeApp', 'BwServeClient', 'generateShell',
];

// ---------------------------------------------------------------------------
// Bundle manifests: which files to test per package
// ---------------------------------------------------------------------------

const MAIN_BUNDLES = {
  esm:     'dist/bitwrench.esm.js',
  esmMin:  'dist/bitwrench.esm.min.js',
  cjs:     'dist/bitwrench.cjs',
  cjsMin:  'dist/bitwrench.min.cjs',
  umd:     'dist/bitwrench.umd.js',
  umdMin:  'dist/bitwrench.umd.min.js',
  es5:     'dist/bitwrench.es5.js',
  es5Min:  'dist/bitwrench.es5.min.js',
};

const LEAN_BUNDLES = {
  esm:     'dist/bitwrench-lean.esm.js',
  esmMin:  'dist/bitwrench-lean.esm.min.js',
  cjs:     'dist/bitwrench-lean.cjs',
  cjsMin:  'dist/bitwrench-lean.min.cjs',
  umd:     'dist/bitwrench-lean.umd.js',
  umdMin:  'dist/bitwrench-lean.umd.min.js',
  es5:     'dist/bitwrench-lean.es5.js',
  es5Min:  'dist/bitwrench-lean.es5.min.js',
};

// bitwrench-verify ships as its own artifact (never bundled into core -- it is
// a development-time tool). These assert the shipped files are loadable and
// behave, which is the only thing that proves the ./verify export works.
const VERIFY_BUNDLES = {
  esm:     'dist/bitwrench-verify.esm.js',
  esmMin:  'dist/bitwrench-verify.esm.min.js',
  cjs:     'dist/bitwrench-verify.cjs',
  umd:     'dist/bitwrench-verify.js',
  umdMin:  'dist/bitwrench-verify.min.js',
};

const BCCL_BUNDLES = {
  esm:     'dist/bitwrench-bccl.esm.js',
  esmMin:  'dist/bitwrench-bccl.esm.min.js',
  cjs:     'dist/bitwrench-bccl.cjs',
  cjsMin:  'dist/bitwrench-bccl.min.cjs',
  umd:     'dist/bitwrench-bccl.umd.js',
  umdMin:  'dist/bitwrench-bccl.umd.min.js',
};

const CODE_EDIT_BUNDLES = {
  esm:     'dist/bitwrench-code-edit.esm.js',
  esmMin:  'dist/bitwrench-code-edit.esm.min.js',
  cjs:     'dist/bitwrench-code-edit.cjs',
  cjsMin:  'dist/bitwrench-code-edit.min.cjs',
  umd:     'dist/bitwrench-code-edit.umd.js',
  umdMin:  'dist/bitwrench-code-edit.umd.min.js',
  es5:     'dist/bitwrench-code-edit.es5.js',
  es5Min:  'dist/bitwrench-code-edit.es5.min.js',
};

const UTIL_CSS_BUNDLES = {
  esm:     'dist/bitwrench-util-css.esm.js',
  esmMin:  'dist/bitwrench-util-css.esm.min.js',
  cjs:     'dist/bitwrench-util-css.cjs',
  cjsMin:  'dist/bitwrench-util-css.min.cjs',
  umd:     'dist/bitwrench-util-css.umd.js',
  umdMin:  'dist/bitwrench-util-css.umd.min.js',
  es5:     'dist/bitwrench-util-css.es5.js',
  es5Min:  'dist/bitwrench-util-css.es5.min.js',
};

const UTIL_COLOR_BUNDLES = {
  esm:     'dist/bitwrench-util-color.esm.js',
  esmMin:  'dist/bitwrench-util-color.esm.min.js',
  cjs:     'dist/bitwrench-util-color.cjs',
  cjsMin:  'dist/bitwrench-util-color.min.cjs',
  umd:     'dist/bitwrench-util-color.umd.js',
  umdMin:  'dist/bitwrench-util-color.umd.min.js',
  es5:     'dist/bitwrench-util-color.es5.js',
  es5Min:  'dist/bitwrench-util-color.es5.min.js',
};

const BWSERVE_BUNDLES = {
  esm:     'dist/bwserve.esm.js',
  cjs:     'dist/bwserve.cjs',
};

// ---------------------------------------------------------------------------
// All bundles flat list (for banner checks)
// ---------------------------------------------------------------------------

const ALL_BUNDLES = [
  ...Object.values(MAIN_BUNDLES),
  ...Object.values(LEAN_BUNDLES),
  ...Object.values(BCCL_BUNDLES),
  ...Object.values(CODE_EDIT_BUNDLES),
  ...Object.values(UTIL_CSS_BUNDLES),
  ...Object.values(BWSERVE_BUNDLES),
];

// =========================================================================
// Tests
// =========================================================================

describe('Dist Bundle Smoke Tests', function () {

  // -------------------------------------------------------------------------
  // 1. Banner version checks
  // -------------------------------------------------------------------------

  describe('Banner version strings', function () {
    for (const bundle of ALL_BUNDLES) {
      it(`${bundle} banner contains v${EXPECTED_VERSION}`, function () {
        const banner = readBanner(bundle);
        assert.ok(
          banner.includes(EXPECTED_VERSION),
          `Banner "${banner}" should contain "${EXPECTED_VERSION}"`
        );
      });
    }
  });

  // -------------------------------------------------------------------------
  // 2. Main bitwrench — ESM bundles
  // -------------------------------------------------------------------------

  describe('bitwrench ESM bundles', function () {

    describe('bitwrench.esm.js', function () {
      let bw;
      before(async function () {
        bw = (await loadESM(MAIN_BUNDLES.esm)).default;
      });

      it('exports default bw object', function () {
        assert.ok(bw);
        assert.strictEqual(typeof bw, 'object');
      });

      it('version matches package.json', function () {
        assert.strictEqual(bw.version, EXPECTED_VERSION);
      });

      it('has all core functions', function () {
        for (const fn of CORE_FUNCTIONS) {
          assert.strictEqual(typeof bw[fn], 'function', `bw.${fn} should be a function`);
        }
      });

      it('bw.html() renders TACO', function () {
        assert.strictEqual(bw.html({ t: 'div', c: 'hello' }), '<div>hello</div>');
      });

      it('bw.typeOf([]) returns "array"', function () {
        assert.strictEqual(bw.typeOf([]), 'array');
      });

      it('bw.escapeHTML("<b>") works', function () {
        assert.strictEqual(bw.escapeHTML('<b>'), '&lt;b&gt;');
      });

      it('bw.uuid() returns a non-empty string', function () {
        const id = bw.uuid();
        assert.strictEqual(typeof id, 'string');
        assert.ok(id.length > 0, 'uuid should be non-empty');
      });
    });

    describe('bitwrench.esm.min.js', function () {
      let bw;
      before(async function () {
        bw = (await loadESM(MAIN_BUNDLES.esmMin)).default;
      });

      it('exports default bw with version', function () {
        assert.ok(bw);
        assert.strictEqual(bw.version, EXPECTED_VERSION);
      });

      it('has all core functions', function () {
        for (const fn of CORE_FUNCTIONS) {
          assert.strictEqual(typeof bw[fn], 'function', `bw.${fn} should be a function`);
        }
      });

      it('bw.html() renders TACO', function () {
        assert.strictEqual(bw.html({ t: 'div', c: 'hello' }), '<div>hello</div>');
      });
    });
  });

  // -------------------------------------------------------------------------
  // 3. Main bitwrench — CJS/UMD/ES5 bundles (via child process)
  // -------------------------------------------------------------------------

  describe('bitwrench CJS/UMD/ES5 bundles', function () {

    for (const [label, path] of [
      ['CJS', MAIN_BUNDLES.cjs],
      ['CJS min', MAIN_BUNDLES.cjsMin],
      ['UMD', MAIN_BUNDLES.umd],
      ['UMD min', MAIN_BUNDLES.umdMin],
      ['ES5', MAIN_BUNDLES.es5],
      ['ES5 min', MAIN_BUNDLES.es5Min],
    ]) {
      describe(`${label} (${path})`, function () {
        let info;
        before(function () {
          info = probeCJS(path);
        });

        it('exports bw object with version', function () {
          assert.strictEqual(info.version, EXPECTED_VERSION);
        });

        it('has all core functions', function () {
          for (const fn of CORE_FUNCTIONS) {
            assert.ok(
              info.functionNames.includes(fn),
              `${label} should export function "${fn}"`
            );
          }
        });

        it('bw.html() renders TACO', function () {
          assert.strictEqual(info.htmlResult, '<span>x</span>');
        });

        it('bw.typeOf([]) returns "array"', function () {
          assert.strictEqual(info.typeOfArray, 'array');
        });

        it('bw.escapeHTML("<b>") works', function () {
          assert.strictEqual(info.escapeResult, '&lt;b&gt;');
        });
      });
    }
  });

  // -------------------------------------------------------------------------
  // 4. Lean bundles
  // -------------------------------------------------------------------------

  describe('bitwrench-lean bundles', function () {

    describe('ESM (bitwrench-lean.esm.js)', function () {
      let bw;
      before(async function () {
        bw = (await loadESM(LEAN_BUNDLES.esm)).default;
      });

      it('exports default bw with version', function () {
        assert.ok(bw);
        assert.strictEqual(bw.version, EXPECTED_VERSION);
      });

      it('has core functions', function () {
        for (const fn of CORE_FUNCTIONS) {
          assert.strictEqual(typeof bw[fn], 'function', `bw.${fn} should be a function`);
        }
      });

      it('bw.html() renders TACO', function () {
        assert.strictEqual(bw.html({ t: 'div', c: 'lean' }), '<div>lean</div>');
      });
    });

    describe('ESM min (bitwrench-lean.esm.min.js)', function () {
      let bw;
      before(async function () {
        bw = (await loadESM(LEAN_BUNDLES.esmMin)).default;
      });

      it('exports default bw with version', function () {
        assert.ok(bw);
        assert.strictEqual(bw.version, EXPECTED_VERSION);
      });

      it('has core functions', function () {
        for (const fn of CORE_FUNCTIONS) {
          assert.strictEqual(typeof bw[fn], 'function', `bw.${fn} should be a function`);
        }
      });
    });

    for (const [label, path] of [
      ['CJS', LEAN_BUNDLES.cjs],
      ['CJS min', LEAN_BUNDLES.cjsMin],
      ['UMD', LEAN_BUNDLES.umd],
      ['UMD min', LEAN_BUNDLES.umdMin],
      ['ES5', LEAN_BUNDLES.es5],
      ['ES5 min', LEAN_BUNDLES.es5Min],
    ]) {
      describe(`${label} (${path})`, function () {
        let info;
        before(function () {
          info = probeCJS(path);
        });

        it('exports bw with version', function () {
          assert.strictEqual(info.version, EXPECTED_VERSION);
        });

        it('has core functions', function () {
          for (const fn of CORE_FUNCTIONS) {
            assert.ok(
              info.functionNames.includes(fn),
              `${label} should export function "${fn}"`
            );
          }
        });

        it('bw.html() renders TACO', function () {
          assert.strictEqual(info.htmlResult, '<span>x</span>');
        });
      });
    }
  });

  // -------------------------------------------------------------------------
  // 5. BCCL bundles
  // -------------------------------------------------------------------------

  describe('bitwrench-bccl bundles', function () {

    describe('ESM (bitwrench-bccl.esm.js)', function () {
      let mod;
      before(async function () {
        mod = await loadESM(BCCL_BUNDLES.esm);
      });

      it('exports expected named exports', function () {
        for (const name of BCCL_EXPORTS) {
          assert.ok(name in mod, `ESM should export "${name}"`);
        }
      });

      it('BCCL is an object and make is a function', function () {
        assert.strictEqual(typeof mod.BCCL, 'object');
        assert.strictEqual(typeof mod.make, 'function');
      });

      it('exports every factory in the BCCL registry as a named export', function () {
        // The documented form is `import { makeCard } from 'bitwrench/bccl'`.
        // The entry re-exported three names while its own comment said "all
        // components", so every one of these was undefined -- and the UMD path
        // hid it, because registerBCCL() copies them onto the global bw.
        const registry = Object.keys(mod.BCCL);
        assert.ok(registry.length > 40, 'registry has ' + registry.length + ' entries');
        const missing = registry
          .map(function (k) { return mod.BCCL[k] && mod.BCCL[k].name; })
          .filter(function (n) { return n && /^make/.test(n) && typeof mod[n] !== 'function'; });
        assert.deepStrictEqual(missing, [],
          'in the BCCL registry but not a named export of bitwrench/bccl');
      });

      it('does not claim the four core-resident factories', function () {
        // makeTable, makeTableFromArray, makeDataTable and makeBarChart live
        // in bitwrench.js, not bitwrench-bccl.js. Docs that import them from
        // bitwrench/bccl are wrong, and this is why.
        ['makeTable', 'makeTableFromArray', 'makeDataTable', 'makeBarChart'].forEach(function (n) {
          assert.strictEqual(typeof mod[n], 'undefined',
            n + ' is core-resident; reach it as bw.' + n + '()');
        });
      });
    });

    describe('ESM min (bitwrench-bccl.esm.min.js)', function () {
      let mod;
      before(async function () {
        mod = await loadESM(BCCL_BUNDLES.esmMin);
      });

      it('exports expected named exports', function () {
        for (const name of BCCL_EXPORTS) {
          assert.ok(name in mod, `ESM min should export "${name}"`);
        }
      });
    });

    for (const [label, path] of [
      ['CJS', BCCL_BUNDLES.cjs],
      ['CJS min', BCCL_BUNDLES.cjsMin],
      ['UMD', BCCL_BUNDLES.umd],
      ['UMD min', BCCL_BUNDLES.umdMin],
    ]) {
      describe(`${label} (${path})`, function () {
        let info;
        before(function () {
          info = probeCJS(path);
        });

        it('exports expected properties', function () {
          for (const name of BCCL_EXPORTS) {
            assert.ok(
              info.keys.includes(name),
              `${label} should export "${name}"`
            );
          }
        });
      });
    }
  });

  // -------------------------------------------------------------------------
  // 6. Code-edit bundles
  // -------------------------------------------------------------------------

  describe('bitwrench-code-edit bundles', function () {

    describe('ESM (bitwrench-code-edit.esm.js)', function () {
      let mod;
      before(async function () {
        mod = await loadESM(CODE_EDIT_BUNDLES.esm);
      });

      it('exports expected named exports', function () {
        for (const name of CODE_EDIT_EXPORTS) {
          assert.ok(name in mod, `ESM should export "${name}"`);
        }
      });

      it('tokenizeJS is a function', function () {
        assert.strictEqual(typeof mod.tokenizeJS, 'function');
      });

      it('highlight is a function', function () {
        assert.strictEqual(typeof mod.highlight, 'function');
      });
    });

    describe('ESM min (bitwrench-code-edit.esm.min.js)', function () {
      let mod;
      before(async function () {
        mod = await loadESM(CODE_EDIT_BUNDLES.esmMin);
      });

      it('exports expected named exports', function () {
        for (const name of CODE_EDIT_EXPORTS) {
          assert.ok(name in mod, `ESM min should export "${name}"`);
        }
      });
    });

    for (const [label, path] of [
      ['CJS', CODE_EDIT_BUNDLES.cjs],
      ['CJS min', CODE_EDIT_BUNDLES.cjsMin],
      ['UMD', CODE_EDIT_BUNDLES.umd],
      ['UMD min', CODE_EDIT_BUNDLES.umdMin],
      ['ES5', CODE_EDIT_BUNDLES.es5],
      ['ES5 min', CODE_EDIT_BUNDLES.es5Min],
    ]) {
      describe(`${label} (${path})`, function () {
        let info;
        before(function () {
          info = probeCJS(path);
        });

        it('exports expected properties', function () {
          for (const name of CODE_EDIT_EXPORTS) {
            assert.ok(
              info.keys.includes(name) ||
              // CJS/UMD may have default export wrapping
              info.functionNames.includes(name),
              `${label} should export "${name}"`
            );
          }
        });
      });
    }
  });

  // -------------------------------------------------------------------------
  // 7. Util-CSS bundles
  // -------------------------------------------------------------------------

  describe('bitwrench-util-css bundles', function () {

    describe('ESM (bitwrench-util-css.esm.js)', function () {
      let mod;
      before(async function () {
        mod = await loadESM(UTIL_CSS_BUNDLES.esm);
      });

      it('exports expected named exports', function () {
        for (const name of UTIL_CSS_EXPORTS) {
          assert.ok(name in mod, `ESM should export "${name}"`);
        }
      });

      it('utilCSS is a function', function () {
        assert.strictEqual(typeof mod.utilCSS, 'function');
      });
    });

    describe('ESM min (bitwrench-util-css.esm.min.js)', function () {
      let mod;
      before(async function () {
        mod = await loadESM(UTIL_CSS_BUNDLES.esmMin);
      });

      it('exports expected named exports', function () {
        for (const name of UTIL_CSS_EXPORTS) {
          assert.ok(name in mod, `ESM min should export "${name}"`);
        }
      });
    });

    for (const [label, path] of [
      ['CJS', UTIL_CSS_BUNDLES.cjs],
      ['CJS min', UTIL_CSS_BUNDLES.cjsMin],
      ['UMD', UTIL_CSS_BUNDLES.umd],
      ['UMD min', UTIL_CSS_BUNDLES.umdMin],
      ['ES5', UTIL_CSS_BUNDLES.es5],
      ['ES5 min', UTIL_CSS_BUNDLES.es5Min],
    ]) {
      describe(`${label} (${path})`, function () {
        let info;
        before(function () {
          info = probeCJS(path);
        });

        it('exports expected properties', function () {
          for (const name of UTIL_CSS_EXPORTS) {
            assert.ok(
              info.keys.includes(name),
              `${label} should export "${name}"`
            );
          }
        });
      });
    }
  });

  // -------------------------------------------------------------------------
  // 8. bitwrench-util-color bundles
  // -------------------------------------------------------------------------

  describe('bitwrench-util-color bundles', function () {

    describe('ESM (bitwrench-util-color.esm.js)', function () {
      let mod;
      before(async function () {
        mod = await loadESM(UTIL_COLOR_BUNDLES.esm);
      });

      it('exports expected named exports', function () {
        for (const name of UTIL_COLOR_EXPORTS) {
          assert.ok(name in mod, `ESM should export "${name}"`);
        }
      });
    });

    describe('ESM min (bitwrench-util-color.esm.min.js)', function () {
      let mod;
      before(async function () {
        mod = await loadESM(UTIL_COLOR_BUNDLES.esmMin);
      });

      it('exports expected named exports', function () {
        for (const name of UTIL_COLOR_EXPORTS) {
          assert.ok(name in mod, `ESM min should export "${name}"`);
        }
      });
    });

    for (const [label, path] of [
      ['CJS', UTIL_COLOR_BUNDLES.cjs],
      ['CJS min', UTIL_COLOR_BUNDLES.cjsMin],
      ['UMD', UTIL_COLOR_BUNDLES.umd],
      ['UMD min', UTIL_COLOR_BUNDLES.umdMin],
      ['ES5', UTIL_COLOR_BUNDLES.es5],
      ['ES5 min', UTIL_COLOR_BUNDLES.es5Min],
    ]) {
      describe(`${label} (${path})`, function () {
        let info;
        before(function () {
          info = probeCJS(path);
        });

        it('exports expected properties', function () {
          for (const name of UTIL_COLOR_EXPORTS) {
            assert.ok(
              info.keys.includes(name),
              `${label} should export "${name}"`
            );
          }
        });
      });
    }
  });

  // -------------------------------------------------------------------------
  // 9. bwserve bundles
  // -------------------------------------------------------------------------

  describe('bwserve bundles', function () {

    describe('ESM (bwserve.esm.js)', function () {
      let mod;
      before(async function () {
        mod = await loadESM(BWSERVE_BUNDLES.esm);
      });

      it('exports expected named exports', function () {
        for (const name of BWSERVE_EXPORTS) {
          assert.ok(name in mod, `ESM should export "${name}"`);
        }
      });

      it('create is a function', function () {
        assert.strictEqual(typeof mod.create, 'function');
      });

      it('version matches package.json', function () {
        assert.strictEqual(mod.version, EXPECTED_VERSION);
      });
    });

    describe('CJS (bwserve.cjs)', function () {
      let info;
      before(function () {
        info = probeCJS(BWSERVE_BUNDLES.cjs);
      });

      it('exports expected properties', function () {
        for (const name of BWSERVE_EXPORTS) {
          assert.ok(
            info.keys.includes(name),
            `CJS should export "${name}"`
          );
        }
      });

      it('version matches package.json', function () {
        assert.strictEqual(info.version, EXPECTED_VERSION);
      });
    });
  });

  // -------------------------------------------------------------------------
  // 9. Minified parity (ESM: in-process comparison)
  // -------------------------------------------------------------------------

  describe('Minified parity', function () {

    describe('bitwrench ESM min vs non-min', function () {
      let bw, bwMin;
      before(async function () {
        bw = (await loadESM(MAIN_BUNDLES.esm)).default;
        bwMin = (await loadESM(MAIN_BUNDLES.esmMin)).default;
      });

      it('min exports same function names', function () {
        const keys = Object.keys(bw).filter(k => typeof bw[k] === 'function').sort();
        const minKeys = Object.keys(bwMin).filter(k => typeof bwMin[k] === 'function').sort();
        assert.deepStrictEqual(keys, minKeys);
      });

      it('min produces same html output', function () {
        assert.strictEqual(
          bwMin.html({ t: 'span', c: 'x' }),
          bw.html({ t: 'span', c: 'x' })
        );
      });
    });

    describe('bitwrench CJS min vs non-min', function () {
      let info, infoMin;
      before(function () {
        info = probeCJS(MAIN_BUNDLES.cjs);
        infoMin = probeCJS(MAIN_BUNDLES.cjsMin);
      });

      it('min exports same function names', function () {
        assert.deepStrictEqual(info.functionNames.sort(), infoMin.functionNames.sort());
      });

      it('min produces same html output', function () {
        assert.strictEqual(info.htmlResult, infoMin.htmlResult);
      });
    });

    describe('bitwrench UMD min vs non-min', function () {
      let info, infoMin;
      before(function () {
        info = probeCJS(MAIN_BUNDLES.umd);
        infoMin = probeCJS(MAIN_BUNDLES.umdMin);
      });

      it('min exports same function names', function () {
        assert.deepStrictEqual(info.functionNames.sort(), infoMin.functionNames.sort());
      });

      it('min produces same html output', function () {
        assert.strictEqual(info.htmlResult, infoMin.htmlResult);
      });
    });

    describe('bitwrench ES5 min vs non-min', function () {
      let info, infoMin;
      before(function () {
        info = probeCJS(MAIN_BUNDLES.es5);
        infoMin = probeCJS(MAIN_BUNDLES.es5Min);
      });

      it('min exports same function names', function () {
        assert.deepStrictEqual(info.functionNames.sort(), infoMin.functionNames.sort());
      });

      it('min produces same html output', function () {
        assert.strictEqual(info.htmlResult, infoMin.htmlResult);
      });
    });

    describe('bitwrench-lean ESM min vs non-min', function () {
      let bw, bwMin;
      before(async function () {
        bw = (await loadESM(LEAN_BUNDLES.esm)).default;
        bwMin = (await loadESM(LEAN_BUNDLES.esmMin)).default;
      });

      it('min exports same function names', function () {
        const keys = Object.keys(bw).filter(k => typeof bw[k] === 'function').sort();
        const minKeys = Object.keys(bwMin).filter(k => typeof bwMin[k] === 'function').sort();
        assert.deepStrictEqual(keys, minKeys);
      });

      it('min produces same html output', function () {
        assert.strictEqual(
          bwMin.html({ t: 'span', c: 'x' }),
          bw.html({ t: 'span', c: 'x' })
        );
      });
    });

    describe('bitwrench-bccl CJS min vs non-min', function () {
      let info, infoMin;
      before(function () {
        info = probeCJS(BCCL_BUNDLES.cjs);
        infoMin = probeCJS(BCCL_BUNDLES.cjsMin);
      });

      it('min exports same property names', function () {
        assert.deepStrictEqual(info.keys.sort(), infoMin.keys.sort());
      });
    });

    describe('bitwrench-code-edit CJS min vs non-min', function () {
      let info, infoMin;
      before(function () {
        info = probeCJS(CODE_EDIT_BUNDLES.cjs);
        infoMin = probeCJS(CODE_EDIT_BUNDLES.cjsMin);
      });

      it('min exports same property names', function () {
        assert.deepStrictEqual(info.keys.sort(), infoMin.keys.sort());
      });
    });

    describe('bitwrench-util-css CJS min vs non-min', function () {
      let info, infoMin;
      before(function () {
        info = probeCJS(UTIL_CSS_BUNDLES.cjs);
        infoMin = probeCJS(UTIL_CSS_BUNDLES.cjsMin);
      });

      it('min exports same property names', function () {
        assert.deepStrictEqual(info.keys.sort(), infoMin.keys.sort());
      });
    });
  });

  // -------------------------------------------------------------------------
  // 10. Cross-format parity
  // -------------------------------------------------------------------------

  describe('Cross-format parity', function () {

    describe('bitwrench: ESM vs CJS vs UMD vs ES5 same functions', function () {
      let esmFns, cjsFns, umdFns, es5Fns;

      before(async function () {
        const esm = (await loadESM(MAIN_BUNDLES.esm)).default;
        esmFns = Object.keys(esm).filter(k => typeof esm[k] === 'function').sort();
        cjsFns = probeCJS(MAIN_BUNDLES.cjs).functionNames.sort();
        umdFns = probeCJS(MAIN_BUNDLES.umd).functionNames.sort();
        es5Fns = probeCJS(MAIN_BUNDLES.es5).functionNames.sort();
      });

      it('ESM and CJS have same function names', function () {
        assert.deepStrictEqual(esmFns, cjsFns);
      });

      it('ESM and UMD have same function names', function () {
        assert.deepStrictEqual(esmFns, umdFns);
      });

      it('ESM and ES5 have same function names', function () {
        assert.deepStrictEqual(esmFns, es5Fns);
      });
    });

    describe('bitwrench-lean: ESM vs CJS vs UMD vs ES5 same functions', function () {
      let esmFns, cjsFns, umdFns, es5Fns;

      before(async function () {
        const esm = (await loadESM(LEAN_BUNDLES.esm)).default;
        esmFns = Object.keys(esm).filter(k => typeof esm[k] === 'function').sort();
        cjsFns = probeCJS(LEAN_BUNDLES.cjs).functionNames.sort();
        umdFns = probeCJS(LEAN_BUNDLES.umd).functionNames.sort();
        es5Fns = probeCJS(LEAN_BUNDLES.es5).functionNames.sort();
      });

      it('ESM and CJS have same function names', function () {
        assert.deepStrictEqual(esmFns, cjsFns);
      });

      it('ESM and UMD have same function names', function () {
        assert.deepStrictEqual(esmFns, umdFns);
      });

      it('ESM and ES5 have same function names', function () {
        assert.deepStrictEqual(esmFns, es5Fns);
      });
    });

    describe('bitwrench-bccl: ESM vs CJS vs UMD same exports', function () {
      let esmKeys, cjsKeys, umdKeys;

      before(async function () {
        const esm = await loadESM(BCCL_BUNDLES.esm);
        esmKeys = Object.keys(esm).filter(k => k !== 'default').sort();
        cjsKeys = probeCJS(BCCL_BUNDLES.cjs).keys.sort();
        umdKeys = probeCJS(BCCL_BUNDLES.umd).keys.sort();
      });

      it('ESM and CJS have same export names', function () {
        assert.deepStrictEqual(esmKeys, cjsKeys);
      });

      it('ESM and UMD have same export names', function () {
        assert.deepStrictEqual(esmKeys, umdKeys);
      });
    });

    describe('bitwrench-code-edit: ESM vs CJS vs UMD same exports', function () {
      let esmKeys, cjsKeys, umdKeys;

      before(async function () {
        const esm = await loadESM(CODE_EDIT_BUNDLES.esm);
        esmKeys = Object.keys(esm).filter(k => k !== 'default').sort();
        const cjsRaw = probeCJS(CODE_EDIT_BUNDLES.cjs).keys;
        cjsKeys = cjsRaw.filter(k => k !== 'default' && k !== '__esModule').sort();
        const umdRaw = probeCJS(CODE_EDIT_BUNDLES.umd).keys;
        umdKeys = umdRaw.filter(k => k !== 'default' && k !== '__esModule').sort();
      });

      it('ESM and CJS have same export names', function () {
        assert.deepStrictEqual(esmKeys, cjsKeys);
      });

      it('ESM and UMD have same export names', function () {
        assert.deepStrictEqual(esmKeys, umdKeys);
      });
    });

    describe('bitwrench-util-css: ESM vs CJS vs UMD same exports', function () {
      let esmKeys, cjsKeys, umdKeys;

      before(async function () {
        const esm = await loadESM(UTIL_CSS_BUNDLES.esm);
        esmKeys = Object.keys(esm).filter(k => k !== 'default').sort();
        const cjsRaw = probeCJS(UTIL_CSS_BUNDLES.cjs).keys;
        cjsKeys = cjsRaw.filter(k => k !== 'default' && k !== '__esModule').sort();
        const umdRaw = probeCJS(UTIL_CSS_BUNDLES.umd).keys;
        umdKeys = umdRaw.filter(k => k !== 'default' && k !== '__esModule').sort();
      });

      it('ESM and CJS have same export names', function () {
        assert.deepStrictEqual(esmKeys, cjsKeys);
      });

      it('ESM and UMD have same export names', function () {
        assert.deepStrictEqual(esmKeys, umdKeys);
      });
    });

    describe('bwserve: ESM vs CJS same exports', function () {
      let esmKeys, cjsKeys;

      before(async function () {
        const esm = await loadESM(BWSERVE_BUNDLES.esm);
        esmKeys = Object.keys(esm).filter(k => k !== 'default').sort();
        const cjsRaw = probeCJS(BWSERVE_BUNDLES.cjs).keys;
        cjsKeys = cjsRaw.filter(k => k !== 'default' && k !== '__esModule').sort();
      });

      it('ESM and CJS have same export names', function () {
        assert.deepStrictEqual(esmKeys, cjsKeys);
      });
    });
  });

  describe('bitwrench-verify bundles', function () {

    describe('ESM (bitwrench-verify.esm.js)', function () {
      let mod;
      before(async function () {
        mod = await loadESM(VERIFY_BUNDLES.esm);
      });

      it('exposes verify as both default and named export', function () {
        assert.strictEqual(typeof mod.default, 'function');
        assert.strictEqual(typeof mod.verify, 'function');
        assert.strictEqual(mod.default, mod.verify);
      });

      it('verify.assert is attached', function () {
        assert.strictEqual(typeof mod.default.assert, 'function');
      });

      it('passes a clean TACO and reports a typo', function () {
        assert.deepStrictEqual(mod.default({ t: 'p', c: 'hi' }), []);
        const f = mod.default({ t: 'h1', a: { clas: 'x' } });
        assert.strictEqual(f.length, 1);
        assert.strictEqual(f[0].code, 'attr-typo');
        assert.strictEqual(f[0].hint, 'class');
      });

      it('wire mode rejects a function handler', function () {
        const f = mod.default({ t: 'b', a: { onclick: function () {} } }, { mode: 'wire' });
        assert.strictEqual(f[0].code, 'function-in-wire');
      });
    });

    describe('ESM min (bitwrench-verify.esm.min.js)', function () {
      let mod;
      before(async function () {
        mod = await loadESM(VERIFY_BUNDLES.esmMin);
      });

      it('survives minification', function () {
        assert.strictEqual(typeof mod.default, 'function');
        assert.strictEqual(typeof mod.default.assert, 'function');
        assert.deepStrictEqual(mod.default({ t: 'p', c: 'hi' }), []);
        assert.strictEqual(mod.default({ t: 'h1', cc: 'x' })[0].code, 'unknown-key');
      });
    });

    for (const [label, path] of [
      ['CJS', VERIFY_BUNDLES.cjs],
      ['UMD', VERIFY_BUNDLES.umd],
      ['UMD min', VERIFY_BUNDLES.umdMin],
    ]) {
      describe(`${label} (${path})`, function () {
        it('exports verify and verify.assert', function () {
          const info = probeCJS(path);
          assert.ok(info.keys.includes('verify'), `${label} should export verify`);
          assert.ok(info.keys.includes('default'), `${label} should export default`);
        });

        it('the documented require shape works and behaves', function () {
          // Rollup's CJS output is { default, verify } -- NOT directly
          // callable -- so docs/verify.md teaches the destructured form.
          // This asserts the exact form the docs teach, in a real CJS process.
          const out = probeVerifyCJS(path);
          assert.strictEqual(out.typeofModule, 'object',
            'require() returns a namespace object, not the function');
          assert.strictEqual(out.destructuredIsFunction, true);
          assert.strictEqual(out.hasAssert, true);
          assert.deepStrictEqual(out.cleanFindings, []);
          assert.strictEqual(out.assertThrew, true);
        });
      });
    }

    // docs/verify.md, README.md, CHANGELOG.md, llms.txt, docs/core-api.md,
    // docs/thinking-in-bitwrench.md and pages/11-debugging.html all promise
    // "under 7 KB raw, under 3 KB gzipped". Those claims went stale once in
    // 2.1.12 (the module grew past the "2.2 KB" they had said) with nothing
    // to catch it. This is that check: grow verify past the claim and the
    // suite fails, which is the prompt to update the prose on purpose.
    // Gzip at level 9 -- the level the shipped .gz artifacts use. zlib's
    // default is 6 and reads larger; see dev/bitwrench-2.1.6-size-opt-findings.md.
    it('stays inside the size the docs promise', function () {
      const raw = readFileSync(resolve(ROOT, 'dist/bitwrench-verify.min.js'));
      const gz = gzipSync(raw, { level: 9 });
      assert.ok(raw.length < 7 * 1024,
        'verify raw is ' + raw.length + ' bytes; the docs say under 7 KB');
      assert.ok(gz.length < 3 * 1024,
        'verify gzipped is ' + gz.length + ' bytes; the docs say under 3 KB');
    });

    it('is NOT bundled into core -- it is a dev-time tool', function () {
      const core = readFileSync(resolve(ROOT, 'dist/bitwrench.umd.min.js'), 'utf8');
      assert.strictEqual(core.indexOf('not-an-element'), -1,
        'a verify-only finding code appears in core: verify leaked into the bundle');
    });
  });
});

// ---------------------------------------------------------------------------
// The CSS split (2.1.14): widget rules ship with the BCCL factories. Measured
// on the shipped files, not the source, because the lean build is produced by
// a Rollup plugin that swaps bitwrench-bccl.js for a stub, and only the
// artifact shows whether the swap took the widget sheet with it.
// ---------------------------------------------------------------------------
describe('CSS split across the shipped bundles (2.1.14)', function () {
  // Themed widget selectors (makeStyles().css carries the themed half; the
  // structural half is covered by test/bitwrench_test_css_split.js).
  const WIDGET = ['.bw_bccl_btn_outline.bw_primary', '.bw_bccl_card.bw_primary', '.bw_bccl_alert.bw_primary', '.bw_bccl_progress_bar.bw_primary'];

  it('lean: makeStyles() emits no widget rule, and keeps tables, grid and role classes', async function () {
    const bw = (await loadESM(LEAN_BUNDLES.esmMin)).default;
    const styles = bw.makeStyles({ primary: '#336699', secondary: '#cc6633' });
    const css = styles.css + styles.alternateCss;
    for (const sel of WIDGET) assert.ok(!css.includes(sel), `lean emits ${sel}`);
    assert.ok(css.includes('.bw_bccl_table'), 'lean keeps table rules');
    assert.ok(css.includes('.bw_primary'), 'lean keeps role classes');
    assert.ok(css.includes('.bw_bccl_table_pagination .bw_bccl_btn_sm'), 'lean styles the table pager itself');
    assert.strictEqual(bw._bw_style_sheets.length, 0, 'no sheet installed in lean');
  });

  it('lean + BCCL (ESM): registerBCCL installs the sheet; makeStyles() then emits every widget rule once', async function () {
    const bw = (await loadESM(LEAN_BUNDLES.esmMin)).default;
    const bccl = await loadESM(BCCL_BUNDLES.esmMin);
    bccl.registerBCCL(bw);
    bccl.registerBCCL(bw);
    assert.strictEqual(bw._bw_style_sheets.length, 1, 'one sheet after two registrations');
    assert.strictEqual(typeof bw.makeTooltip, 'function', 'makeTooltip arrives with the BCCL file (#108)');
    const styles = bw.makeStyles({ primary: '#336699', secondary: '#cc6633' });
    for (const sel of WIDGET) assert.ok(styles.css.includes(sel), `widget rule ${sel} missing after registerBCCL`);
    assert.ok(styles.alternateCss.includes('.bw_bccl_btn_outline.bw_primary'), 'alternate palette colours a button');
    assert.strictEqual(styles.css.split('.bw_bccl_btn_outline.bw_primary:hover {').length - 1, 1, 'printed once');
  });

  it('full: makeStyles() emits the widget rules without any registration', async function () {
    const bw = (await loadESM(MAIN_BUNDLES.esmMin)).default;
    const styles = bw.makeStyles({ primary: '#336699' });
    for (const sel of WIDGET) assert.ok(styles.css.includes(sel), `full build lacks ${sel}`);
  });

  it('the BCCL artifact carries the widget sheet and not the style engine', function () {
    const text = readFileSync(resolve(ROOT, BCCL_BUNDLES.umdMin), 'utf8');
    assert.ok(text.includes('bw_bccl_modal_dialog'), 'widget rules are in the BCCL file');
    assert.ok(!text.includes('derivePalette'), 'derivePalette must not be bundled into BCCL');
    assert.ok(!/bw_m_0|bw_gap_0/.test(text), 'the utility kit must not be bundled into BCCL');
    const lean = readFileSync(resolve(ROOT, LEAN_BUNDLES.umdMin), 'utf8');
    assert.ok(!lean.includes('bw_bccl_modal_dialog'), 'lean must not carry the widget sheet');
  });

  it('lean and BCCL UMD files, loaded in that order on one page, register the sheet through the global', function () {
    const dom = new JSDOM('<!DOCTYPE html><div id="app"></div>', { runScripts: 'outside-only', url: 'http://localhost/' });
    const w = dom.window;
    w.eval(readFileSync(resolve(ROOT, LEAN_BUNDLES.umdMin), 'utf8'));
    assert.strictEqual(typeof w.bw.makeButton, 'undefined', 'lean has no factories');
    w.eval(readFileSync(resolve(ROOT, BCCL_BUNDLES.umdMin), 'utf8'));
    assert.strictEqual(typeof w.bw.makeButton, 'function', 'BCCL registered its factories');
    assert.strictEqual(w.bw._bw_style_sheets.length, 1, 'BCCL registered its sheet');
    const css = w.bw.makeStyles({ primary: '#336699' }).css;
    assert.ok(css.includes('.bw_bccl_btn_outline.bw_primary'), 'widget CSS available after both scripts');
  });

  // The two-file page has to be able to render. registerBCCL() turns every
  // export whose name starts with "make" into a bw.createX helper; the export
  // named `make` has nothing after the prefix, so its helper was installed as
  // bw.create itself, and from then on every bw.create and bw.mount on the page
  // threw `bw.make: unknown component type "[object Object]"`. Present in every
  // published 2.1.x; the earlier test above only checked that makeButton exists.
  function twoFilePage(first, second) {
    const dom = new JSDOM('<!DOCTYPE html><div id="app"></div>', { runScripts: 'outside-only', url: 'http://localhost/' });
    const w = dom.window;
    w.eval(readFileSync(resolve(ROOT, first), 'utf8'));
    w.eval(readFileSync(resolve(ROOT, second), 'utf8'));
    return w;
  }

  it('lean then BCCL (UMD): bw.create and bw.mount still render after the second file loads', function () {
    const w = twoFilePage(LEAN_BUNDLES.umdMin, BCCL_BUNDLES.umdMin);
    const plain = w.bw.create({ t: 'div', c: 'x' });
    assert.strictEqual(plain.tagName, 'DIV', 'bw.create renders a plain TACO');
    const el = w.bw.mount('#app', w.bw.makeButton({ text: 'hi' }));
    assert.strictEqual(el.tagName, 'BUTTON', 'bw.mount renders a factory TACO');
    assert.strictEqual(w.document.querySelector('#app button').textContent, 'hi');
    assert.strictEqual(typeof w.bw.createButton, 'function', 'the createX helpers are still installed');
    assert.strictEqual(w.bw.createButton({ text: 'b' }).tagName, 'BUTTON');
  });

  it('full then BCCL (UMD): loading the component file over the full build is harmless', function () {
    const w = twoFilePage(MAIN_BUNDLES.umdMin, BCCL_BUNDLES.umdMin);
    assert.strictEqual(w.bw.create({ t: 'p', c: 'x' }).tagName, 'P');
    assert.strictEqual(w.bw.mount('#app', w.bw.makeCard({ title: 't' })).tagName, 'DIV');
  });

  it('lean + BCCL (ESM): registerBCCL(bw) leaves bw.create alone and installs only factory helpers', async function () {
    // No DOM in this process, so the check is on the function itself: the
    // broken loop replaced bw.create with a wrapper around make().
    const bw = (await loadESM(LEAN_BUNDLES.esmMin)).default;
    const create = bw.create;
    const bccl = await loadESM(BCCL_BUNDLES.esmMin);
    bccl.registerBCCL(bw);
    assert.strictEqual(bw.create, create, 'registerBCCL must not replace bw.create');
    assert.strictEqual(typeof bw.createBadge, 'function', 'factories get a createX helper');
    assert.ok(bw.html(bw.makeBadge({ text: 'n' })).includes('bw_bccl_badge'), 'the factories render');
  });
});

// ---------------------------------------------------------------------------
// Reproducible artifacts (2.1.17). tools/verify-dist-reproducible.sh rebuilds
// dist/ in CI and requires git to see no change; its first run (PR #152) found
// two machine-dependent outputs. These checks hold the shipped files to the
// two properties that run depends on.
// ---------------------------------------------------------------------------
describe('Reproducible dist artifacts', function () {
  const distDir = resolve(ROOT, 'dist');
  const distFiles = readdirSync(distDir);

  describe('source maps carry no checkout path', function () {
    // The repository root as this machine sees it, plus the usual home
    // prefixes so the test also catches a map built elsewhere.
    const leaks = [ROOT, '/Users/', '/home/', '/private/'];
    distFiles.filter((f) => f.endsWith('.map')).forEach(function (f) {
      it(f, function () {
        const map = JSON.parse(readFileSync(join(distDir, f), 'utf8'));
        const texts = [].concat(map.sources || [], map.sourcesContent || []).filter(Boolean);
        for (const leak of leaks) {
          const hit = texts.find((t) => t.indexOf(leak) !== -1);
          assert.ok(!hit, f + ' contains "' + leak + '" (the map depends on where the repo was checked out)');
        }
      });
    });
  });

  describe('.gz files inflate to their bundle and do not record the build host', function () {
    distFiles.filter((f) => f.endsWith('.gz')).forEach(function (f) {
      it(f, function () {
        const gz = readFileSync(join(distDir, f));
        const bundle = readFileSync(join(distDir, f.slice(0, -3)));
        assert.ok(gunzipSync(gz).equals(bundle), f + ' does not inflate to ' + f.slice(0, -3));
        assert.strictEqual(gz[9], 3, f + ' gzip OS byte is ' + gz[9] + ', expected 3 (Unix); 19 means it was written on macOS');
      });
    });
  });
});
