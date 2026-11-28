/**
 * gz-artifact.cjs -- write the shipped .gz artifacts so a rebuild on another
 * machine leaves them byte-identical.
 *
 * Two things make a gzip stream depend on the machine that wrote it:
 *
 *   - the header's OS byte (offset 9): zlib writes 3 (Unix) on Linux and
 *     19 (Apple) on macOS, so the same payload differs by one byte between
 *     the maintainer's Mac and the CI runner;
 *   - the compressed bytes themselves: a different zlib build (upstream vs
 *     Chromium's fork, which Node switches between across releases) can pick
 *     different matches at the same level and emit a different, equally valid
 *     stream.
 *
 * The first is fixed by writing 3 always. The second cannot be fixed by
 * choice of parameters, so the artifact is kept rather than rewritten: when
 * a .gz already exists and inflates to exactly the payload being written,
 * the existing bytes stay. The payload (the minified bundle) is reproducible,
 * so the committed .gz is reproducible by construction, and the size the
 * release gate measures is the size of the file that ships.
 *
 * Found on 2026-11-28, when the first run of tools/verify-dist-reproducible.sh
 * in CI reported sixteen .gz files that did not match a fresh build.
 */
'use strict';

var fs = require('fs');
var zlib = require('zlib');

var OS_UNIX = 3;

/** gzip at level 9 with the header's OS byte fixed to Unix. */
function gzipArtifact(buf) {
  var gz = zlib.gzipSync(buf, { level: 9 });
  gz[9] = OS_UNIX;
  return gz;
}

/** True when `gzBuf` is a gzip stream that inflates to exactly `payload`. */
function inflatesTo(gzBuf, payload) {
  try {
    return zlib.gunzipSync(gzBuf).equals(payload);
  } catch (e) {
    return false;
  }
}

/**
 * Write `payload` gzipped to `gzPath` unless the file already holds a gzip of
 * that exact payload. Returns { written, gz } where `gz` is the bytes now on
 * disk, so callers measure the shipped file rather than a recompression.
 */
function writeGzipIfChanged(gzPath, payload) {
  if (fs.existsSync(gzPath)) {
    var existing = fs.readFileSync(gzPath);
    if (inflatesTo(existing, payload)) return { written: false, gz: existing };
  }
  var gz = gzipArtifact(payload);
  fs.writeFileSync(gzPath, gz);
  return { written: true, gz: gz };
}

module.exports = { gzipArtifact: gzipArtifact, inflatesTo: inflatesTo, writeGzipIfChanged: writeGzipIfChanged, OS_UNIX: OS_UNIX };
