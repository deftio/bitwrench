# agents.md -- Instructions for AI coding agents working on bitwrench

## Read docs/thinking-in-bitwrench.md first

Read **docs/thinking-in-bitwrench.md** in full before writing or changing
bitwrench code. The rest of this file is a reference and assumes that model.

The reason is measured, not stylistic. Three apps built on bitwrench were
audited after they shipped. Between them they re-implemented eight things the
loaded build already had -- `bw.h`, `bw.patch`, the class verbs, the router,
`bw.el`, `bw.clear`, `makeTooltip`, `syncChildren` -- and the code in each case
followed a React or vanilla-JS habit: `className` for `class`,
`document.querySelector` and `innerHTML` after the first mount, listeners in
`mounted`, a view re-mounted to change one label.

bitwrench is a different model, not a set of helpers over the DOM. The whole UI
(HTML, CSS, actions) is composed from `{t, a, c, o}` objects, and bitwrench
manages the full lifecycle from that object, in JavaScript, with no extra
tools. The same object renders to a string on the server and to live DOM in
the browser; CSS is a function over data; a UI can be validated and sent over
a wire as JSON; no build chain is required. The document sets that model out,
with the three common starting points (React, vanilla JS, server templates)
and what each maps to.

## What bitwrench is

bitwrench is a JavaScript UI library where every UI element is a plain JS
object called a TACO: `{t, a, c, o}` (Tag, Attributes, Content, Options).
bitwrench renders TACOs to live DOM or HTML strings and provides a complete
component library (51 `make*()` components), palette-based theming, state management,
client-side routing, and server-driven UI via SSE (bwserve). ~47 KB gzipped for
the minified script-tag build, zero dependencies, no build step. Only your
code runs between a TACO and the DOM; the two third-party files in the repo
(html2canvas, quikdown) are served by the tooling and are never in the bundle.

bitwrench started in 2011 -- by an author who'd previously co-founded the
Lampdesk webVM that became Palm/HP webOS -- with a simple premise:
JavaScript objects should be the UI primitive, not markup strings. Where
Bootstrap required writing HTML and bolting on behavior separately, TACO
keeps tag, attributes, content, and behavior in one object. JSX went the
other direction (markup-first, toolchain required); bitwrench bets that the
object-first approach is more composable and needs zero tooling. That same
design choice happens to work everywhere from cloud dashboards to ESP32
microcontrollers.

bitwrench is NOT a DOM helper or a lightweight Bootstrap. It is a complete
UI system with its own rendering model. Code that uses bitwrench
looks different from code that uses jQuery, vanilla JS, or React. Code that
contains `document.querySelector`, `innerHTML`, raw CSS strings, or
`addEventListener` inside lifecycle hooks is working around the library
rather than with it; the patterns below show the bitwrench form of each.

## Lifecycle

1. **Define** -- write a TACO object: `{t, a, c, o}`
2. **Create** -- `bw.create(taco)` builds a real DOM element (hydrates; does not fire `o.mounted`)
3. **Hydrate** -- handles attach to `el.bw`, slots wire getters/setters, UUID assigned, state initialized
4. **Mount** -- `bw.mount` / `bw.DOM` / `bw.append` / `bw.replace` insert and run `mountTree`; `o.mounted(el)` fires. Never `parent.appendChild(bw.create(taco))` for lifecycle components.
5. **Interact** -- external code calls `el.bw.method()` -- the component updates its own DOM
6. **Unmount** -- `bw.unmount(el)` fires `o.unmount(el)` and tears down subscriptions, leaving the node in place; `bw.remove(el)` does that **and** removes it

## Required reading

Before writing or modifying bitwrench code, read these docs in order:

1. **docs/thinking-in-bitwrench.md** -- The model. Builds from a static
   HTML string to a live server-driven app, one layer at a time, and
   opens with three common starting points (React, vanilla JS, server
   templates) and what each maps to. Read in full first; the section at
   the top of this file gives the reason.

2. **docs/quickstart.md** -- Hello world in one script tag, which dist
   file to load, ten calls the audited apps re-implemented, then an
   annotated 100-line app covering the full lifecycle.

3. **docs/when-you-want.md** -- The core API indexed by the problem you
   have ("change one label", "update a list without losing typed input",
   "a tooltip"), one running example each. Check it before writing any
   helper function.

4. **docs/llm-bitwrench-guide.md** -- Compact code-first tutorial.
   Covers TACO format, rendering, events, CSS, BCCL components, state,
   handles/slots, routing, bwserve, and the #1 mistake (events in
   o.mounted). ~780 lines -- you can read it in full.

5. **docs/component-cheatsheet.md** -- Every built-in component with
   key props and handle methods. Check this BEFORE building custom
   UI -- bitwrench ships 51 components. If one exists for your need,
   use it; do not hand-build a replacement.

6. **docs/bitwrench-northstar-principles.md** -- Core design philosophy.
   Read when proposing architectural changes or new patterns.

7. **docs/core-api.md** -- One-page card of the core calls (mount, patch,
   syncChildren, css, pub/sub) and the table of what is in the lean
   build. Keep it open while writing code.

SVG is ordinary TACO (`{t: 'svg', ...}`) -- full guide in **docs/svg.md**,
short version in docs/taco-format.md#svg. Never build SVG as strings with
bw.raw(), and update a mounted drawing with bw.toggleClass / bw.patch /
bw.syncChildren rather than re-mounting it.

## The bitwrench mental model

This is what most AI agents get wrong. bitwrench is closer to Qt/MFC
than to React or jQuery:

- **UI is data.** You never write HTML strings. You build JS objects.
  Functions return objects. Arrays of objects are lists. .map() is
  iteration. Ternaries are conditionals. The full language is available
  at every point in the tree.

- **Components own their DOM.** After `bw.mount()`, the component has a
  real DOM element. You call methods on it: `el.bw.setTitle('new')`,
  `el.bw.goToSlide(3)`. There is no virtual DOM, no diffing, no
  automatic re-render. You tell the component what to update.

- **CSS is generated from data.** bitwrench generates a full color
  palette from 2-3 seed colors. Custom CSS uses `bw.css()` with palette
  values, not string literals with hardcoded hex colors. Dark mode is
  `bw.toggleThemeMode()`, not a `.dark` class override.

- **bitwrench is the rendering layer.** You do not "use bitwrench to
  help build a page" -- bitwrench IS how the page is built. Every
  element goes through bw.DOM(), bw.mount(), or bw.html(). If you
  find yourself mixing bitwrench calls with raw DOM manipulation,
  something is wrong.

## The five patterns you must follow

### 1. TACO objects, not DOM calls

Every UI element is a TACO object. Never use document.getElementById(),
document.querySelector(), document.createElement(), or innerHTML.

```javascript
// WRONG -- raw DOM
document.getElementById('app').innerHTML = '<div class="card"><h2>Title</h2></div>';
var el = document.querySelector('.card');
el.style.background = '#f5f5f5';

// WRONG -- building HTML strings
var html = '<ul>' + items.map(function(i) { return '<li>' + i + '</li>'; }).join('') + '</ul>';

// RIGHT -- TACO objects
bw.DOM('#app', bw.makeCard({ title: 'Title' }));

// RIGHT -- lists as arrays of TACOs
bw.DOM('#app', { t: 'ul', c: items.map(function(i) { return { t: 'li', c: i }; }) });
```

For querying existing elements, use `bw.$()` (returns array) or `bw.el()`.

### 2. BCCL components first, custom TACO second

bitwrench ships 51 ready-made components (47 in the BCCL module, plus
makeTable, makeTableFromArray, makeDataTable and makeBarChart in core).
ALWAYS check the component library before building custom UI:

<!-- doc-test: skip (WRONG/RIGHT contrast; the hand-built half is deliberately not a shape to copy) -->
```javascript
// WRONG -- hand-building a table
{ t: 'table', c: [
  { t: 'thead', c: { t: 'tr', c: cols.map(function(c) { return { t: 'th', c: c }; }) } },
  { t: 'tbody', c: rows.map(function(r) {
    return { t: 'tr', c: cols.map(function(c) { return { t: 'td', c: r[c] }; }) };
  }) }
]}

// RIGHT -- bitwrench has a sortable, paginated table
bw.makeTable({ data: rows, columns: cols, sortable: true, pageSize: 20 })

// WRONG -- hand-building a modal
{ t: 'div', a: { class: 'modal-overlay', onclick: close }, c: [
  { t: 'div', a: { class: 'modal-box' }, c: [
    { t: 'h2', c: 'Confirm' }, { t: 'p', c: 'Are you sure?' },
    { t: 'button', a: { onclick: close }, c: 'OK' }
  ]}
]}

// RIGHT -- bitwrench modal with ESC/backdrop/X/handles
var el = bw.mount('#app', bw.makeModal({
  title: 'Confirm', content: 'Are you sure?',
  footer: bw.makeButton({ text: 'OK', variant: 'primary', onclick: confirm })
}));
el.bw.open();   // programmatic control
el.bw.close();
```

Key components: makeCard, makeTable, makeModal, makeToast, makeTabs,
makeAccordion, makeCarousel, makeButton, makeNavbar, makeNav, makeInput,
makeSelect, makeSwitch, makeFormGroup, makeProgress, makeStatCard,
makeAlert, makeDropdown, makeChipInput, makeSearchInput, makeBadge,
makeBarChart. See `docs/component-cheatsheet.md` for the full list.

### 3. CSS from palette, not string literals

bitwrench generates a complete color palette from seed colors. All CSS
should reference palette values, not hardcoded colors.

```javascript
// WRONG -- hardcoded colors, no theme integration, won't dark-mode
bw.injectCSS('.sidebar { background: #f5f5f5; border-right: 1px solid #ddd; }');
bw.injectCSS('.header { color: #333; font-size: 1.25rem; }');

// drift-lint:ignore-start: counter-example of CSS custom properties as theming path
// WRONG -- theming bitwrench components through custom properties: the library
// defines none (drift-lint forbids them in src/), so var(--bw_surface) is empty
bw.injectCSS('.card { background: var(--bw_surface); }');
// drift-lint:ignore-end
// (Your OWN tokens are fine in application CSS -- see docs/theming.md,
// "Bring your own design". Use bw.css([...]) when a selector repeats.)

// RIGHT -- CSS as a function of the palette + layout tokens
var p = styles.palette;
var L = styles.layout;
bw.injectCSS(bw.css({
  '.sidebar': {
    background: p.surfaceAlt,
    'border-right': '1px solid ' + p.light.border,
    padding: L.spacing.card
  },
  '.header': {
    color: p.dark.base,
    'font-size': L.typeScale.xl + 'px',
    'border-radius': L.radius.card,
    'box-shadow': L.elevation.sm
  }
}));
```

The palette provides: primary, secondary, tertiary, success, danger,
warning, info, light, dark (each an object with .base, .hover, .active,
.light, .darkText, .text, .border, .focus, .textOn; .text is the role as
readable text on every surface). Also surface, surfaceAlt,
background, textMuted, textFaint (plain strings -- NOT objects, do not access
.base on them). Secondary text is p.textMuted (>= 4.5:1 on every surface);
secondary.base is an accent, not a text colour.

`styles.layout` provides spacing, radius, typeScale, elevation, and motion
tokens resolved from the same `loadStyles` / `makeStyles` config.

For dark mode, call `bw.toggleThemeMode()`. Do not write `.bw_theme_alt`
CSS overrides or `.dark` class selectors.

### 4. Events in attributes, not addEventListener

This is the single most common bug. Handlers attached via addEventListener
in o.mounted are silently lost when a component re-renders.

```javascript
// WRONG -- lost after bw.refresh()
{
  t: 'div', c: [
    { t: 'button', c: 'Save' },
    { t: 'input', c: '' }
  ],
  o: {
    mounted: function(el) {
      el.querySelector('button').addEventListener('click', save);
      el.querySelector('input').addEventListener('input', filter);
    }
  }
}

// RIGHT -- survives re-render
{
  t: 'div', c: [
    { t: 'button', a: { onclick: save }, c: 'Save' },
    { t: 'input', a: { oninput: filter } }
  ]
}

// ALSO RIGHT -- use BCCL
bw.makeButton({ text: 'Save', onclick: save })
```

o.mounted is only for non-event setup: IntersectionObserver, measuring
dimensions, third-party library initialization.

<!-- drift-lint:ignore-start: naming the retired attribute is the point of this note -->
No `data-*` attributes in bitwrench's own source (`src/`, including bwserve --
drift-lint enforces it). Application code may use them (`data-testid`, a
`[data-theme]` switch). Declarative attribute binding (`data-bw-action` and
similar) is a framework pattern, not a bitwrench one; bwserve carried it by mistake until v2.1.0. Server-driven
click handling uses `bw_act_*` class tokens instead, which the thin client
delegates on: `{ t: 'button', a: { class: 'bw_act_save' } }`.
<!-- drift-lint:ignore-end -->

Attribute booleans follow one rule in every sink (`bw.html`, `bw.create`,
`bw.patch(ref, attrs)`): presence for HTML boolean attributes (`disabled: true`
renders `disabled`, `false` omits it), the word for ARIA states and
`draggable`/`contenteditable`/`spellcheck` (`'aria-pressed': true` renders
`aria-pressed="true"`, `'aria-expanded': false` renders the meaningful
`aria-expanded="false"`). Write booleans, not the strings "true"/"false".

### 5. Explicit state, not hand-coded reactivity

Do not manually track state in outer variables and update DOM nodes by
hand. Use bitwrench's state model:

```javascript
// WRONG -- manual state tracking and DOM updates
var count = 0;
function render() {
  document.getElementById('count').textContent = count;
}
document.getElementById('btn').onclick = function() { count++; render(); };

// RIGHT -- stateful TACO
bw.DOM('#app', {
  t: 'div',
  o: {
    state: { count: 0 },
    render: function(el, state) {
      bw.DOM(el, { t: 'div', c: [
        { t: 'span', c: 'Count: ' + state.count },
        bw.makeButton({ text: '+1', onclick: function() {
          state.count++;
          bw.refresh(el);
        }})
      ]});
    }
  }
});

// ALSO RIGHT (cheaper) -- targeted update, nothing rebuilt: bw.patch() by id.
// It runs unmount on anything it replaces, which a textContent write does not.
var count = 0;
bw.mount('#app', {
  t: 'div', c: [
    { t: 'span', a: { id: 'count' }, c: '0' },
    { t: 'button', a: { onclick: function() { bw.patch('count', String(++count)); } }, c: '+1' }
  ]
});
```

Four levels -- use the simplest that fits:
1. **Static TACO**: plain objects, no state. Most UI is this.
2. **Re-render on demand**: call bw.mount() again with new data (replaces the
   elements -- an input mid-edit or mid-drag loses it).
3. **Targeted updates**: `bw.toggleClass()` for a visual state, `bw.patch()` for
   content or one attribute, `bw.syncChildren()` for keyed lists, handle methods
   (`el.bw.*`). Nothing is rebuilt, so focus and transitions survive.
4. **Stateful TACO**: o.state + o.render + bw.refresh() -- full rebuild, the most
   expensive update.

Never write `el.innerHTML = ''` to empty something: `bw.clear(ref)` does it and
fires the unmount hooks. Never write `classList.toggle` loops: `bw.toggleClass`
takes a selector and changes every match.

## Source layout

```
src/bitwrench.js              Main library (~5800 lines)
src/bitwrench-styles.js       Theme/CSS generation (~1100 lines)
src/bitwrench-color-utils.js  Color utilities (~550 lines)
src/bitwrench-bccl.js         Component library (BCCL)
src/bitwrench-code-edit.js    Code editor component
src/bitwrench-router.js       Client-side routing
src/bitwrench-file-ops.js     File I/O (browser + Node)
src/bitwrench-debug.js        Debug utilities
src/bitwrench-verify.js       TACO checker (opt-in; its own dist artifact, not in core)
src/bwserve/                  Server-driven UI (SSE)
src/cli/                      CLI tool (bwcli)
dist/                         Built output (UMD, ESM, CJS, ES5). For a script tag:
                              bitwrench.umd.min.js; -lean = no BCCL; unminified
                              .umd.js/.esm.js are for stack traces only
test/                         Mocha tests (+ Playwright specs in tests/)
pages/                        Live demo pages (dogfood bitwrench)
examples/                     Standalone examples
docs/                         Documentation
```

## Build and test

```bash
npm run build          # Rollup -> dist/ (UMD, ESM, CJS, ES5)
npm run test           # Mocha + c8 (gates: 99% statements/lines, 96% branches, 95% functions)
npm run lint           # ESLint on src/
npm run lint:drift     # Doc/API consistency checker
npm run test:e2e       # Browser tests (Playwright)
npm run test:gcc       # C/C++ suite under gcc on Linux (Docker)
npm run ci:local       # GitHub's CI job locally: lint + build + test, Node 22 and 24
npm run cleanbuild     # Full build + SRI hashes + README
```

**If you touch `embedded_c/` or the C/C++ examples, run `npm run test:gcc`.**
The host compiler on macOS is clang; CI uses gcc, which additionally enforces
`-Wformat-truncation` and rejects a nesting destination that is not larger than
its source. v2.1.11 reached main green locally and red in CI for exactly that
reason. `npm run ci:local` runs the whole CI job the same way before you push.

## Key API

### Rendering
| Function | Returns | When to use |
|----------|---------|-------------|
| bw.mount(sel, taco) | mounted element | Mount into a container; keep the return value for el.bw |
| bw.DOM(sel, taco) | mounted element | Same function as bw.mount |
| bw.create(taco) | detached element | Build/hydrate before inserting (does not fire `o.mounted`) |
| bw.append(target, taco) | new child element | Add child + `mountTree` (prefer over create+appendChild) |
| bw.html(taco) | HTML string | SSR, emails, Node.js, CLI output |
| bw.h(tag, a?, c?, o?) | TACO object | Shorthand TACO constructor |
| bw.replace(el, taco) | new element | Swap one element (old one unmounted) |
| bw.syncChildren(parent, items, opts) | -- | Keyed list update; kept rows are the same nodes |
| bw.toggleClass(ref, names, force?) | elements changed | Flip/force classes on every match |
| bw.addClass / bw.removeClass / bw.hasClass | elements / boolean | The rest of the class verbs |
| bw.clear(ref) | element | Empty a container, unmount hooks fire |
| bw.el(ref, apply) / bw.$(sel, apply) | element / array | Find and apply: text, TACO, or a function per element |

### Styling
| Function | What it does |
|----------|-------------|
| bw.loadStyles() | Inject structural CSS (component styles) |
| bw.loadStyles(config) | Generate palette + inject themed CSS |
| bw.makeStyles(config) | Generate styles object (palette, css, rules) |
| bw.css(rules, {minify}) | JS object (or array of them, for repeated selectors) to CSS string |
| bw.injectCSS(css, {id, append, minify}) | Insert CSS into document; readable by default |
| bw.toggleThemeMode() | Switch primary/alternate palettes |

### State and lifecycle
| Function | What it does |
|----------|-------------|
| bw.refresh(el) | Re-invoke o.render |
| bw.update(ref, data) | Dispatch to el.bw.update(data) |
| bw.unmount(el) | Tear down lifecycle; node stays in the DOM |
| bw.remove(ref) | Tear down lifecycle **and** remove the node |
| bw.patch(ref, content) | Update one element's content (text/TACO/array/raw); runs unmount on what it replaces |
| bw.pub(topic, data) | Publish to all subscribers |
| bw.sub(topic, fn, el?) | Subscribe (auto-cleans on unmount if el given) |

### Components (BCCL)
All `bw.make*()` functions return TACO objects. Mount with bw.mount() (or
bw.DOM(), the same function) and keep the returned element: components with
handles -- table (sort, setData, update, getData), modal, carousel, tabs,
accordion, progress, chipInput -- expose them on el.bw. Update through the
handle instead of re-mounting.

### Checking TACO you generated (bitwrench-verify)

If you are an agent emitting TACO, this is how you check your own output:
`verify.assert(taco)` in a test. It throws on a malformed tree and names the
key and the path, so a wrong `cc`/`tag`/`attrs` fails the test instead of
rendering an empty div.

<!-- doc-test: skip (shows the import/require form itself; verify is a separate module) -->
```javascript
const { verify } = require('bitwrench/verify');   // ESM: import verify from 'bitwrench/verify'

verify({ t: 'h1', cc: 'hi' });
// [ { severity: 'error', code: 'unknown-key', path: '', key: 'cc', hint: 'c' } ]

verify.assert(taco);                       // true when clean, throws otherwise
verify(frame, { mode: 'wire' });           // also rejects functions and string on* handlers
```

`verify(input, opts)` returns an array of findings (`[]` when clean), never
throws and never mutates the input. It is NOT required: bitwrench renders
without it and it never runs in production. Reach for it when TACOs are
generated, numerous, or leaving your hands. Full guide: `docs/verify.md`.

There are two doors to the same checker. A JavaScript caller imports the
library; anything else pipes the CLI, which defaults to wire mode:

```
bwcli verify frame.json
some-generator | bwcli verify
```

Exit codes: 0 nothing fatal, 1 an error (or a warning under `--strict`), 2
unparseable input. Full guide: [docs/verify.md](docs/verify.md).

### Server and device-driven UI (bwserve)

The browser renders; the logic can live in a C++ program, a Python process or a
shell script. Agents touching this path must keep the asymmetry: the device
sends *descriptions*, never code or CSS.

| Function | What it does |
|----------|-------------|
| bw.connect(url) | Open an SSE stream; every frame goes through bw.apply(). Accepts strict JSON and the relaxed `r{'v':1,...}` form |
| bw.apply(msg) | Dispatch one protocol message (mount, patch, append, replace, remove, refresh, update, message, batch, call, listen) |
| bw.actions.enable() | Turn clicks/changes on `bw_act_*` elements into post-backs. For inputs and selects the `value` and `name` ride along |
| bw.registerRemote(name, fn) | Expose a capability the server may invoke with `{type:'call', name, args}` |
| bw.sub('bw:message', fn) | Receive device notifications (`{type:'message', level, text}`). They are published, NOT rendered -- the page decides |

Rules:

- A `patch` may carry `text` and `attrs` together; both apply.
- `message` means two things, told apart by `action`: with it, dispatch to
  `el.bw[action]`; without it, a notification on `bw:message`.
- String `on*` attributes are stripped from wire TACOs. Events return only via
  `bw_act_*` classes.
- The device never authors CSS. It sends a seed (`{type:'call', name:'theme',
  args:[{primary:'#...'}]}`) and the page calls `bw.loadStyles(cfg)`.
- BCCL factories are browser-side. A device sends TACO with `bw_bccl_*` classes,
  or sends data and the page composes with `makeTable`.

C/C++ helpers are in `embedded_c/` (header-only, zero I/O). They are
example-grade and unpublished as of 2.1.11; before changing them read
`dev/bw-embedded-release-plan-2.1.x.md`, which holds the scope boundary, the
inconsistency register and the open decisions.

## Helpers and tools (optional, outside the core bundle)

None of these is required to use bitwrench, and none is in the core budget.
They exist because the UI is data, so it can be checked, driven and generated
by tools. Point users at them; do not reimplement them.

| Tool | What it is | Doc |
|---|---|---|
| `bwcli` | Command line: Markdown to themed HTML, theme presets, `verify`, a pipe server that turns any program into a bwserve backend | docs/cli.md |
| `bwcli attach` | A REPL on a live bitwrench page: inspect the component tree, call handles, click, screenshot. For anything a headless browser cannot reach (Web MIDI, hardware, a device) | docs/bw-attach.md |
| `bitwrench-verify` | Structural checker for TACO you did not write: findings or a throw, authored and wire modes, under 3 KB, its own artifact | docs/verify.md |
| `drift-lint` | Maintainer tool: fails the build when docs, types or examples name an API that is not in the source | docs/drift-lint.md |
| `bwmcp` | MCP server exposing bitwrench to AI agents: component catalog, live rendering, screenshots | docs/bitwrench-mcp.md |
| `bitwrench-debug.js` | Console toolkit (`bwd.tree`, `bwd.state`, `bwd.listen`, `bwd.screenshot`) -- the attach helpers without the server | dist/bitwrench-debug.min.js; same commands as docs/bw-attach.md |
| `bitwrench-util-css` | `bw.u('flex gap4 p4')`: utility shorthand to a style object, a CSS string or class names. A plugin loaded after bitwrench | docs/llm-bitwrench-guide.md, "bw.u()" |
| `bitwrench-util-color` | Legacy CSS color parsing, RGB/HSL conversion and multi-stop interpolation, extracted from core in 2.1 | docs/bitwrench_api.md, Color |
| `bitwrench-code-edit` | `bw.codeEditor()` and `bw.highlight()`: a live, syntax-colored editable code block as TACO | pages/13-code-editor.html |
| `dist/builds.json` | Every shipped file with size and SRI hash; the source of truth for "which file do I load" | docs/core-api.md |

## Commit and release rules

- NEVER commit directly to main -- work on feature branches
- NEVER push main from a machine -- `npm run release` opens the release pull request and GitHub squash-merges it when CI and CodeQL pass (ruleset, no bypass)
- NEVER push feature branches by hand -- the release script pushes the one it opens the PR from
- NEVER run npm publish or create tags manually -- CI owns this
- Bundle budget: 48 KB gzipped for both UMD and ESM, 30 KB for lean, measured on the shipped .gz (raised from 47 KB in 2.1.15; each raise and its reason is in `tools/release.js`)

<!-- drift-lint:ignore-start: removal documentation must name the removed APIs -->
## Removed APIs (will throw or silently fail)

- bw.component(), bw.compile(), bw.when(), bw.each() -- REMOVED
- bw.toggleStyles() -- REMOVED, use bw.toggleThemeMode()
- bw.createDOM() -- renamed to bw.create()
- bw.cleanup() -- renamed to bw.unmount()
- bw.random() -- never existed
<!-- drift-lint:ignore-end -->

## Documentation

For the full doc map, see llms.txt in the project root.

Essential reading for code changes:
- docs/thinking-in-bitwrench.md -- the model; read first (see top of this file)
- docs/quickstart.md -- hello world, which file to load, ten calls that already exist, annotated 100-line app
- docs/when-you-want.md -- core API indexed by problem, one running example each
- docs/llm-bitwrench-guide.md -- compact tutorial with all API patterns
- docs/core-api.md -- one-page core API card (also: what is in the lean build)
- docs/svg.md -- SVG as TACO: charts, diagrams, interaction, in-place updates
- docs/component-cheatsheet.md -- all 51 components, props, handles
- docs/verify.md -- bitwrench-verify: checking generated TACO, findings, modes
- docs/bitwrench-northstar-principles.md -- core design philosophy
