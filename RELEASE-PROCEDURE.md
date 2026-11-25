# Release Procedure

The canonical release process for bitwrench. It is driven by two scripts --
`tools/start-release.js` and `tools/release.js` -- and every step below is
what those scripts actually do. If this document and the scripts disagree,
the scripts are right and this file is a bug.

Contributors do not need this file; see [CONTRIBUTING.md](CONTRIBUTING.md) for
the pull-request workflow.

## Branch Model

- `main` is always releasable, and nothing pushes it from a machine. It
  changes only when GitHub squash-merges a release pull request whose head
  commit has passed CI (Node 22 and 24) and CodeQL. A ruleset on `main`
  requires that of everyone, maintainer included, with no bypass list.
- Development happens on `feature/<name>` branches. They stay local until
  `tools/release.js` pushes one as the release pull request; GitHub deletes
  the remote branch when the PR merges.
- `main` receives exactly one commit per release: the squash commit GitHub
  creates, with the PR title and body (the CHANGELOG section) as its message.
- A `pre-push` hook (`tools/hooks/pre-push`) refuses any push to `main`
  locally. The ruleset is the control; the hook is the same rule a
  millisecond earlier.
- The GitHub settings this depends on (ruleset, squash-only auto-merge,
  push protection) are code: `tools/repo-settings.sh` applies them and
  `--check` reports drift. `npm run release` runs the check in pre-flight.

## 1. Start a dev cycle

Always bump the version **first**, before any source change.

```bash
npm run start-release -- patch "fix the thing"       # 2.1.12 -> 2.1.13
npm run start-release -- minor "new subsystem"       # 2.1.12 -> 2.2.0
npm run start-release -- major "breaking change"     # 2.1.12 -> 3.0.0
```

The bump level is the **first** argument. Omit it and you get a patch bump;
pass it wrongly and the mistake is silent, so check the version it prints.

`tools/start-release.js` then:

1. Verifies you are on `main` with a clean working tree
2. Pulls the latest `main`
3. Bumps the version (`npm version <level> --no-git-tag-version`)
4. Regenerates `src/version.js`
5. Creates and checks out `feature/<slugified-name>`
6. Commits the bump (`package.json`, `package-lock.json`, `src/version.js`,
   `library.properties`, `library.json`, `idf_component.yml`, `dist`, `dbg`)

It does **not** push. The branch is local for its whole life.

## 2. Develop

Work on the feature branch. Before releasing, the local gates should be green:

```bash
npm run lint          # ESLint over src/
npm test              # Mocha + c8; coverage gates 99/99/96/95 and drift-lint
npm run test:gcc      # the C/C++ suite under gcc on Linux, in Docker
npm run ci:local      # the full GitHub CI job locally, Node 22 and 24
npm run codeql:local  # GitHub's CodeQL scan locally; needs the CodeQL CLI (brew install codeql)
bash tools/repo-settings.sh --check   # the GitHub settings the pipeline relies on, unchanged
```

Run `npm run ci:local` before releasing anything that touches `embedded_c/`
or the C/C++ examples. macOS ships clang and CI runs gcc, and they are not
interchangeable -- v2.1.11 reached `main` green locally and failed CI three
times because clang does not implement `-Wformat-truncation`.

## 3. Release

On the feature branch:

```bash
npm run release              # the real thing
npm run release -- --dry-run # every gate, no mutations, nothing pushed
```

`tools/release.js` runs ten steps and stops at the first failure:

| # | Step | What it does |
|---|------|--------------|
| 1 | Pre-flight checks | Clean tree; this version not already on npm |
| 2 | Clean build | `npm run clean && npm run build && npm run build:generated` |
| 3 | Lint | `npm run lint` |
| 4 | Tests | `npm test` (which includes `test:cli` since v2.1.4), the C/C++ suite under gcc in Docker, the E2E suite in Docker, drift-lint, then CodeQL locally (skipped with a notice when the CLI is absent) |
| 5 | Version consistency | `package.json`, `src/version.js` and the dist banner must agree |
| 6 | Bundle size gate | Gzipped UMD **and** ESM must each be under 48 KB (lean 30 KB), measured on the level-9 `.gz` the build writes |
| 7 | Docker clean-room test | Skipped with a warning if Docker is absent |
| 8 | Archive | `tools/build-release.js` snapshots `dist/` into `releases/v2/` |
| 9 | Commit | `git add . && git commit` on the **feature branch** |
| 10 | Pull request | Prompts, then `git push -u origin <branch>`, `gh pr create`, `gh pr merge --squash --auto`, and waits for the checks |

Step 1 also verifies that `gh` is signed in as the account that owns `origin`
and that the repository settings match `tools/repo-settings.sh`; drift aborts
the release before any gate runs.

Step 10 is interactive. The PR title comes from `--squash-msg` if given,
otherwise the matching CHANGELOG section, otherwise the branch name; the
CHANGELOG section is the PR body. Both become the squash commit's message
(repository setting). Auto-merge is enabled on the PR, so GitHub merges the
moment the required checks pass on its head commit; the script watches the
checks and reports the merge. `--no-wait` returns as soon as the PR is open.
A failed check leaves the PR open and `main` untouched: fix on the branch,
commit, and run `npm run release` again, which reuses the open PR.

Before attempting any size optimization for step 6, read
[Bundle size findings](dev/bitwrench-2.1.6-size-opt-findings.md) -- string
interning, `passes: 3` and toplevel mangling have all been measured and are
useless or counterproductive.

If you decline step 10, do it by hand -- the pull request is the only way
onto `main`:

```bash
git push -u origin feature/<name>
gh pr create --base main --head feature/<name> --title "v<version>: <description>" --body-file .git/BW_RELEASE_BODY
gh pr merge --squash --auto --subject "v<version>: <description>" --body-file .git/BW_RELEASE_BODY
```

Commits on `main` are authored by the maintainer and signed by GitHub. The
squash message is the PR title and body, never a concatenation of branch
commits, so no `Co-Authored-By` trailer from a branch commit can reach it.

## 4. Everything after the pull request is automatic

1. `.github/workflows/ci.yml` and `.github/workflows/codeql-analysis.yml` run
   on the PR. CI also proves the committed `dist/` is a byte-for-byte rebuild
   of the commit (`tools/verify-dist-reproducible.sh`), on release commits.
2. When all required checks pass, GitHub squash-merges the PR into `main`.
3. `ci.yml` runs again on the push to `main`.
4. On success, `.github/workflows/publish.yml` fires on `workflow_run`,
   checks out the exact commit CI tested, and:
   - rebuilds and requires `dist/` to match git, then runs the tests
   - stops if the version is already on npm
   - publishes to npm with provenance via OIDC
   - creates and pushes the `vX.Y.Z` tag and the GitHub Release with the dist
     files attached (each half skips itself if it already exists)

Publish runs one at a time and has no manual trigger. **Never** run
`npm publish` by hand and **never** create a tag by hand -- CI owns both.

## 5. Post-release verification

- [ ] GitHub Release is present: https://github.com/deftio/bitwrench/releases
- [ ] npm has the version: `npm view bitwrench version`
- [ ] CDN serves it: https://cdn.jsdelivr.net/npm/bitwrench@latest/dist/bitwrench.umd.min.js
- [ ] Docs site looks right: https://deftio.github.io/bitwrench/

## Manual recovery

If the publish run fails for a transient reason (registry outage, runner
hiccup), re-run it; every step is idempotent, so the re-run finishes whatever
was left:

```bash
gh run list --workflow "Publish to npm" --limit 3
gh run rerun <run-id>
```

If it fails for a reason that needs a code change, the version is on `main`
but not on npm. Fix on a feature branch and run `npm run release` again under
the same version; pre-flight allows it because npm does not have it yet, and
GitHub squashes just the fix onto `main`.

If a required check fails on the release PR, nothing has landed. Fix on the
branch and run `npm run release` again; it reuses the open PR.

If `tools/repo-settings.sh --check` reports drift (a setting was changed in
the web UI, or the repository was forked or recreated), apply the recorded
settings and release again:

```bash
bash tools/repo-settings.sh
```

A published version can never be replaced. If a bad build reaches npm, bump
the patch version and release again.

## Rules

- No commits directly to `main` -- all work lands as the squash merge of a
  release pull request, and only GitHub performs that merge.
- No pushing feature branches to the remote by hand; `tools/release.js`
  pushes the one it opens the pull request from.
- No `npm publish` by hand, and no hand-made tags.
- No `--force` pushes to `main`, and no `--no-verify` to skip hooks.
- No skipped tests (`it.skip`, `describe.skip`, `xit`).
- Lint warnings get resolved, not suppressed.
- Secrets and credentials are never committed.
- **`dist/` must be byte-for-byte what the release build produced.**
  `src/version.js` embeds a build date that propagates into every artifact and
  cascades into `sri.json` and `builds.json`, so any stray rebuild dirties
  roughly 44 files. Stale artifacts mean npm gets a different package than
  GitHub, and that cannot be undone for a published version.
- There is **one** path to `main`: this pipeline. Non-shipping cleanups ride
  along in the next patch release rather than taking a shortcut.
