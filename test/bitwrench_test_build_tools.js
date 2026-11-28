/**
 * Build-tool unit tests: the helpers under tools/lib/ that the release
 * pipeline depends on for reproducible artifacts and safe shell commands.
 *
 * Both came out of the first run of the PR-based release flow (2.1.17,
 * PR #152, 2026-11-28): the CI rebuild of dist/ did not match the commit, and
 * the squash subject lost the word `main` to backtick expansion in sh.
 */

import assert from 'assert';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { gzipSync, gunzipSync } from 'zlib';
import { createRequire } from 'module';
import { shq } from '../tools/lib/shell.js';

const require = createRequire(import.meta.url);
const gzArtifact = require('../tools/lib/gz-artifact.cjs');

describe('tools/lib/gz-artifact.cjs', function () {
  let dir;
  before(function () { dir = mkdtempSync(join(tmpdir(), 'bw-gz-')); });
  after(function () { rmSync(dir, { recursive: true, force: true }); });

  const payload = Buffer.from('var bw = {}; '.repeat(200) + 'bw.version = "2.1.17";\n');

  it('gzipArtifact writes OS byte 3 (Unix) whatever the host', function () {
    const gz = gzArtifact.gzipArtifact(payload);
    assert.strictEqual(gz[9], 3, 'OS byte must not follow the build machine');
    assert.ok(gunzipSync(gz).equals(payload), 'round trip');
  });

  it('writeGzipIfChanged writes when the file is missing', function () {
    const p = join(dir, 'a.min.js.gz');
    const r = gzArtifact.writeGzipIfChanged(p, payload);
    assert.strictEqual(r.written, true);
    assert.ok(readFileSync(p).equals(r.gz));
  });

  it('keeps an existing .gz whose payload is unchanged, even with different bytes', function () {
    // A stream another compressor or another zlib wrote: level 6 and the
    // Apple OS byte, valid gzip of the same payload.
    const other = gzipSync(payload, { level: 6 });
    other[9] = 19;
    const p = join(dir, 'b.min.js.gz');
    writeFileSync(p, other);
    const r = gzArtifact.writeGzipIfChanged(p, payload);
    assert.strictEqual(r.written, false, 'same payload must keep the committed bytes');
    assert.ok(readFileSync(p).equals(other), 'file on disk unchanged');
    assert.ok(r.gz.equals(other), 'the size measured is the size of the file that ships');
  });

  it('rewrites when the payload changed', function () {
    const p = join(dir, 'c.min.js.gz');
    writeFileSync(p, gzArtifact.gzipArtifact(payload));
    const next = Buffer.concat([payload, Buffer.from('bw.x = 1;\n')]);
    const r = gzArtifact.writeGzipIfChanged(p, next);
    assert.strictEqual(r.written, true);
    assert.ok(gunzipSync(readFileSync(p)).equals(next));
  });

  it('rewrites when the existing file is not a gzip stream', function () {
    const p = join(dir, 'd.min.js.gz');
    writeFileSync(p, 'not gzip');
    const r = gzArtifact.writeGzipIfChanged(p, payload);
    assert.strictEqual(r.written, true);
    assert.ok(gunzipSync(readFileSync(p)).equals(payload));
  });
});

describe('tools/lib/shell.js shq', function () {
  // Round-trip through the same shell execSync uses.
  const viaSh = (s) => execFileSync('/bin/sh', ['-c', `printf %s ${shq(s)}`], { encoding: 'utf8' });

  it('keeps backticks literal (the PR #152 subject)', function () {
    const s = 'v2.1.17: The CodeQL scan that GitHub runs after a push to `main` now al...';
    assert.strictEqual(viaSh(s), s);
  });

  it('keeps $vars, $(cmd), quotes and backslashes literal', function () {
    const cases = ['$HOME and $(whoami)', 'it\'s "quoted"', 'back\\slash', '', 'a  b\tc', '`id`;rm -rf /x'];
    for (const s of cases) assert.strictEqual(viaSh(s), s, JSON.stringify(s));
  });

  it('produces one single-quoted token', function () {
    assert.strictEqual(shq("it's"), "'it'\\''s'");
    assert.strictEqual(shq('plain'), "'plain'");
  });
});
