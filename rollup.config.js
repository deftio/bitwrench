// rollup.config.js for bitwrench 2.x project
// 2024-12-20

import { readFileSync, writeFileSync, existsSync } from 'fs';
import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import babel from '@rollup/plugin-babel';
import terser from '@rollup/plugin-terser'
import css from 'rollup-plugin-css-only'
import { execSync } from 'child_process';

import { fileURLToPath } from 'url';
import { dirname, resolve as pathResolve } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
// Shared terser options. `passes: 2` lets the compressor re-run its
// analysis after the first round of substitutions, which finds folds the
// single default pass misses. passes: 3 measured identical to 2.
const minify = () => terser({ format: { comments: /^!/ }, compress: { passes: 2 } });

// Test-only helpers are useful to the suite and dead weight to everyone else.
// `bw._resetForTest` alone is ~0.7KB minified in every shipped bundle, and the
// tests import from src/ rather than dist/, so nothing needs it at runtime.
//
// The region is blanked rather than deleted, newlines included, so every line
// and column that follows keeps its position and the sourcemaps stay honest.
const stripTestOnly = () => ({
  name: 'bw-strip-test-only',
  transform(code) {
    if (code.indexOf('@bw-test-only') === -1) return null;
    const out = code.replace(
      /\/\* @bw-test-only start \*\/[\s\S]*?\/\* @bw-test-only end \*\//g,
      (m) => m.replace(/[^\n]/g, ' ')
    );
    return { code: out, map: null };
  }
});

const banner = `/*! bitwrench v${pkg.version} | ${pkg.license} | ${pkg.homepage} */`;
const leanBanner = `/*! bitwrench-lean v${pkg.version} | ${pkg.license} | ${pkg.homepage} */`;
const bwserveBanner = `/*! bwserve v${pkg.version} | ${pkg.license} | ${pkg.homepage} */`;
const bcclBanner = `/*! bitwrench-bccl v${pkg.version} | ${pkg.license} | ${pkg.homepage} */`;
const utilCssBanner = `/*! bitwrench-util-css v${pkg.version} | ${pkg.license} | ${pkg.homepage} */`;
const utilColorBanner = `/*! bitwrench-util-color v${pkg.version} | ${pkg.license} | ${pkg.homepage} */`;
const debugBanner = `/*! bitwrench-debug v${pkg.version} | ${pkg.license} | ${pkg.homepage} */`;
const verifyBanner = `/*! bitwrench-verify v${pkg.version} | ${pkg.license} | ${pkg.homepage} */`;

// Inline plugin: redirect component imports to empty stub (for lean build)
function stubComponents() {
  const stubPath = pathResolve(__dirname, 'src/bitwrench-components-stub.js');
  const componentPath = pathResolve(__dirname, 'src/bitwrench-bccl.js');
  return {
    name: 'stub-components',
    resolveId(source, importer) {
      if (importer && source.includes('bitwrench-bccl')) {
        return stubPath;
      }
      return null;
    }
  };
}

// Generate version.js before building
execSync('node tools/generate-version.cjs', { stdio: 'inherit' });

const extensions = ['.js', '.jsx'];
// Configure Babel to produce ES5 code for older browsers.
const babelConfig = {
    babelHelpers: 'bundled',
    presets: [
      [
        '@babel/preset-env',
        {
          targets: '> 0.25%, IE 11,IE 8', // legacy browsers support
        },
      ],
    ],
  };

// Source maps must not record where the repository was checked out. Rollup's
// own `sources` are already relative, but @rollup/plugin-commonjs writes the
// absolute path of the wrapped module into the synthetic `?commonjs-entry`
// module, and that text lands in `sourcesContent`. A map built on this machine
// then differs from the same commit built in CI (/Users/... against
// /home/runner/...), which tools/verify-dist-reproducible.sh rejects, and the
// maintainer's directory layout ships in every release. Rewrite the checkout
// root to `.` so the map depends only on the source.
//
// Done on the written .map file in writeBundle: Rollup serialises the map
// after generateBundle, so a mutation of `chunk.map` there is discarded.
const portableSourcemaps = () => ({
  name: 'bw-portable-sourcemaps',
  writeBundle(options, bundle) {
    if (!options.sourcemap || !options.file) return;
    const outDir = dirname(pathResolve(__dirname, options.file));
    for (const file of Object.values(bundle)) {
      if (file.type !== 'chunk') continue;
      const mapPath = pathResolve(outDir, file.fileName + '.map');
      if (!existsSync(mapPath)) continue;
      const text = readFileSync(mapPath, 'utf8');
      const out = text.split(__dirname).join('.');
      if (out !== text) writeFileSync(mapPath, out);
    }
  }
});

const configs = [
    // Modern builds — UMD + CJS (default export only, no named exports)
    {
      input: 'src/bitwrench.js',
      output: [
        // UMD (non-minified)
        {
          file: 'dist/bitwrench.umd.js',
          format: 'umd',
          name: 'bw', // Global name under which your library is exposed
          banner,
          sourcemap: true,
        },
        // UMD (minified)
        {
          file: 'dist/bitwrench.umd.min.js',
          format: 'umd',
          name: 'bw',
          banner,
          plugins: [minify()],
          sourcemap: true,
        },
        // CommonJS
        {
          file: 'dist/bitwrench.cjs',
          format: 'cjs',
          exports: 'auto',
          banner,
          sourcemap: true,
        },
        // CommonJS (minified)
        {
          file: 'dist/bitwrench.min.cjs',
          format: 'cjs',
          exports: 'auto',
          banner,
          plugins: [minify()],
          sourcemap: true,
        },
      ],
      plugins: [
        stripTestOnly(),
        resolve(),
        commonjs(),
      ],
    },

    // Modern builds — ESM (default + named exports for tree-shaking)
    // Uses bitwrench-esm-entry.js which re-exports BCCL functions as
    // named exports. Bundlers (Vite, webpack, esbuild) can tree-shake:
    //   import { makeCard, makeButton } from 'bitwrench';
    {
      input: 'src/bitwrench-esm-entry.js',
      output: [
        // ESM (non-minified)
        {
          file: 'dist/bitwrench.esm.js',
          format: 'esm',
          banner,
          sourcemap: true,
        },
        // ESM (minified)
        {
          file: 'dist/bitwrench.esm.min.js',
          format: 'esm',
          banner,
          plugins: [minify()],
          sourcemap: true,
        },
      ],
      plugins: [
        stripTestOnly(),
        resolve(),
        commonjs(),
      ],
    },
  
    // ES5 build (for legacy browsers)
    {
      input: 'src/bitwrench.js',
      output: [
        {
          file: 'dist/bitwrench.es5.js',
          format: 'umd',
          name: 'bw',
          banner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench.es5.min.js',
          format: 'umd',
          name: 'bw',
          banner,
          plugins: [minify()],
          sourcemap: true,
        },
      ],
      plugins: [
        stripTestOnly(),
        resolve(),
        commonjs(),
        babel(babelConfig),
      ],
    },

    // Code editor addon — modern builds (UMD, CJS, ESM)
    {
      input: 'src/bitwrench-code-edit.js',
      output: [
        {
          file: 'dist/bitwrench-code-edit.umd.js',
          format: 'umd',
          name: 'bwCodeEdit',
          exports: 'named',
          banner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-code-edit.umd.min.js',
          format: 'umd',
          name: 'bwCodeEdit',
          exports: 'named',
          banner,
          plugins: [minify()],
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-code-edit.cjs',
          format: 'cjs',
          exports: 'named',
          banner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-code-edit.min.cjs',
          format: 'cjs',
          exports: 'named',
          banner,
          plugins: [minify()],
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-code-edit.esm.js',
          format: 'esm',
          banner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-code-edit.esm.min.js',
          format: 'esm',
          banner,
          plugins: [minify()],
          sourcemap: true,
        },
      ],
      plugins: [
        stripTestOnly(),
        resolve(),
        commonjs(),
      ],
    },

    // Code editor addon — ES5 build (legacy browsers)
    {
      input: 'src/bitwrench-code-edit.js',
      output: [
        {
          file: 'dist/bitwrench-code-edit.es5.js',
          format: 'umd',
          name: 'bwCodeEdit',
          exports: 'named',
          banner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-code-edit.es5.min.js',
          format: 'umd',
          name: 'bwCodeEdit',
          exports: 'named',
          banner,
          plugins: [minify()],
          sourcemap: true,
        },
      ],
      plugins: [
        stripTestOnly(),
        resolve(),
        commonjs(),
        babel(babelConfig),
      ],
    },

    // Lean build — core library WITHOUT BCCL components (UMD, ESM, CJS)
    {
      input: 'src/bitwrench-lean.js',
      output: [
        {
          file: 'dist/bitwrench-lean.umd.js',
          format: 'umd',
          name: 'bw',
          banner: leanBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-lean.umd.min.js',
          format: 'umd',
          name: 'bw',
          banner: leanBanner,
          plugins: [minify()],
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-lean.esm.js',
          format: 'esm',
          banner: leanBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-lean.esm.min.js',
          format: 'esm',
          banner: leanBanner,
          plugins: [minify()],
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-lean.cjs',
          format: 'cjs',
          exports: 'auto',
          banner: leanBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-lean.min.cjs',
          format: 'cjs',
          exports: 'auto',
          banner: leanBanner,
          plugins: [minify()],
          sourcemap: true,
        },
      ],
      plugins: [
        stubComponents(),
        stripTestOnly(),
        resolve(),
        commonjs(),
      ],
    },

    // Lean build — ES5 (legacy browsers)
    {
      input: 'src/bitwrench-lean.js',
      output: [
        {
          file: 'dist/bitwrench-lean.es5.js',
          format: 'umd',
          name: 'bw',
          banner: leanBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-lean.es5.min.js',
          format: 'umd',
          name: 'bw',
          banner: leanBanner,
          plugins: [minify()],
          sourcemap: true,
        },
      ],
      plugins: [
        stubComponents(),
        stripTestOnly(),
        resolve(),
        commonjs(),
        babel(babelConfig),
      ],
    },

    // BCCL component addon — modern builds (UMD, CJS, ESM)
    // Use alongside bitwrench-lean for a split-bundle setup
    {
      input: 'src/bitwrench-bccl-entry.js',
      output: [
        {
          file: 'dist/bitwrench-bccl.umd.js',
          format: 'umd',
          name: 'bwBCCL',
          exports: 'named',
          banner: bcclBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-bccl.umd.min.js',
          format: 'umd',
          name: 'bwBCCL',
          exports: 'named',
          banner: bcclBanner,
          plugins: [minify()],
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-bccl.cjs',
          format: 'cjs',
          exports: 'named',
          banner: bcclBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-bccl.min.cjs',
          format: 'cjs',
          exports: 'named',
          banner: bcclBanner,
          plugins: [minify()],
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-bccl.esm.js',
          format: 'esm',
          banner: bcclBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-bccl.esm.min.js',
          format: 'esm',
          banner: bcclBanner,
          plugins: [minify()],
          sourcemap: true,
        },
      ],
      plugins: [
        stripTestOnly(),
        resolve(),
        commonjs(),
      ],
    },

    // Util CSS addon — modern builds (UMD, CJS, ESM)
    {
      input: 'src/bitwrench-util-css.js',
      output: [
        {
          file: 'dist/bitwrench-util-css.umd.js',
          format: 'umd',
          name: 'bwUtilCSS',
          exports: 'named',
          banner: utilCssBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-util-css.umd.min.js',
          format: 'umd',
          name: 'bwUtilCSS',
          exports: 'named',
          banner: utilCssBanner,
          plugins: [minify()],
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-util-css.cjs',
          format: 'cjs',
          exports: 'named',
          banner: utilCssBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-util-css.min.cjs',
          format: 'cjs',
          exports: 'named',
          banner: utilCssBanner,
          plugins: [minify()],
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-util-css.esm.js',
          format: 'esm',
          banner: utilCssBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-util-css.esm.min.js',
          format: 'esm',
          banner: utilCssBanner,
          plugins: [minify()],
          sourcemap: true,
        },
      ],
      plugins: [
        stripTestOnly(),
        resolve(),
        commonjs(),
      ],
    },

    // Util CSS addon — ES5 build (legacy browsers)
    {
      input: 'src/bitwrench-util-css.js',
      output: [
        {
          file: 'dist/bitwrench-util-css.es5.js',
          format: 'umd',
          name: 'bwUtilCSS',
          exports: 'named',
          banner: utilCssBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-util-css.es5.min.js',
          format: 'umd',
          name: 'bwUtilCSS',
          exports: 'named',
          banner: utilCssBanner,
          plugins: [minify()],
          sourcemap: true,
        },
      ],
      plugins: [
        stripTestOnly(),
        resolve(),
        commonjs(),
        babel(babelConfig),
      ],
    },

    // Util Color addon — modern builds (UMD, CJS, ESM)
    {
      input: 'src/bitwrench-util-color.js',
      output: [
        {
          file: 'dist/bitwrench-util-color.umd.js',
          format: 'umd',
          name: 'bwUtilColor',
          exports: 'named',
          banner: utilColorBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-util-color.umd.min.js',
          format: 'umd',
          name: 'bwUtilColor',
          exports: 'named',
          banner: utilColorBanner,
          plugins: [minify()],
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-util-color.cjs',
          format: 'cjs',
          exports: 'named',
          banner: utilColorBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-util-color.min.cjs',
          format: 'cjs',
          exports: 'named',
          banner: utilColorBanner,
          plugins: [minify()],
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-util-color.esm.js',
          format: 'esm',
          banner: utilColorBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-util-color.esm.min.js',
          format: 'esm',
          banner: utilColorBanner,
          plugins: [minify()],
          sourcemap: true,
        },
      ],
      plugins: [
        stripTestOnly(),
        resolve(),
        commonjs(),
      ],
    },

    // Util Color addon — ES5 build (legacy browsers)
    {
      input: 'src/bitwrench-util-color.js',
      output: [
        {
          file: 'dist/bitwrench-util-color.es5.js',
          format: 'umd',
          name: 'bwUtilColor',
          exports: 'named',
          banner: utilColorBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-util-color.es5.min.js',
          format: 'umd',
          name: 'bwUtilColor',
          exports: 'named',
          banner: utilColorBanner,
          plugins: [minify()],
          sourcemap: true,
        },
      ],
      plugins: [
        stripTestOnly(),
        resolve(),
        commonjs(),
        babel(babelConfig),
      ],
    },

    // bwserve — server-driven UI library (Node.js only, CJS + ESM)
    {
      input: 'src/bwserve/index.js',
      output: [
        {
          file: 'dist/bwserve.cjs',
          format: 'cjs',
          exports: 'named',
          banner: bwserveBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bwserve.esm.js',
          format: 'esm',
          banner: bwserveBanner,
          sourcemap: true,
        },
      ],
      plugins: [
        stripTestOnly(),
        resolve(),
        commonjs(),
      ],
    },

    // Debug toolkit — UMD for browsers, plus a .cjs so require() works.
    // A UMD .js file cannot serve require() here: package.json sets
    // "type": "module", so Node parses any .js as ESM and the UMD wrapper
    // resolves to its global branch, handing the caller an empty namespace.
    {
      input: 'src/bitwrench-debug.js',
      output: [
        {
          file: 'dist/bitwrench-debug.js',
          format: 'umd',
          name: 'bwd',
          banner: debugBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-debug.min.js',
          format: 'umd',
          name: 'bwd',
          banner: debugBanner,
          plugins: [minify()],
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-debug.cjs',
          format: 'cjs',
          banner: debugBanner,
          sourcemap: true,
        },
      ],
      plugins: [
        stripTestOnly(),
        resolve(),
        commonjs(),
      ],
    },

    // bitwrench-verify — the TACO checker. Deliberately its own artifact and
    // NOT bundled into core: it is a development-time tool, and nobody should
    // pay for a checker in a production page. That is also why it sits outside
    // the 46KB core budget.
    {
      input: 'src/bitwrench-verify.js',
      output: [
        {
          file: 'dist/bitwrench-verify.js',
          format: 'umd',
          name: 'bwv',
          banner: verifyBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-verify.min.js',
          format: 'umd',
          name: 'bwv',
          banner: verifyBanner,
          plugins: [minify()],
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-verify.cjs',
          format: 'cjs',
          banner: verifyBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-verify.esm.js',
          format: 'es',
          banner: verifyBanner,
          sourcemap: true,
        },
        {
          file: 'dist/bitwrench-verify.esm.min.js',
          format: 'es',
          banner: verifyBanner,
          plugins: [minify()],
          sourcemap: true,
        },
      ],
      plugins: [
        stripTestOnly(),
        resolve(),
        commonjs(),
      ],
    },
  ];

// Every bundle gets the portable-sourcemap pass, after its own plugins.
export default configs.map((c) => ({ ...c, plugins: [...(c.plugins || []), portableSourcemaps()] }));