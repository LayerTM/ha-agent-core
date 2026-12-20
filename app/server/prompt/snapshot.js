'use strict';

// One camera picture: fetched through the relay, downscaled, and held in a
// private file only for as long as it is needed. Both ways a read gets to see a
// camera go through here: the snapshot a request names (`image_entity`) and the
// look_at_camera tool (camera-tool.js).

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { CAMERA_ENTITY_RE } = require('./camera-tool');

const SNAPSHOT_CAP_BYTES = 8 * 1024 * 1024;

// Downscale a snapshot to ~1024px on the long edge and re-encode JPEG, so a
// multi-megapixel camera frame does not blow up Claude's vision token cost.
// Returns the new file (0600), or null on ANY failure (ImageMagick missing, a
// non-image, a timeout, an abort), and then leaves nothing of its own behind.
async function downscale(srcFile, workDir, execImpl = execFile, signal = undefined) {
  const out = path.join(workDir, `snap-${crypto.randomBytes(9).toString('hex')}.jpg`);
  try {
    await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
      // `[0]` = the first frame: an animated source would be written as several
      // files, none of them `out`. `1024x1024>` = shrink to fit only if larger;
      // never upscale. execImpl passes args literally (no shell), so the `>` is a
      // plain argument.
      execImpl('magick', [`${srcFile}[0]`, '-resize', '1024x1024>', '-quality', '85', out],
        { timeout: 15000, signal }, (err) => (err ? reject(err) : resolve()));
    }));
    if ((await fsp.stat(out)).size === 0) throw new Error('empty output');
    await fsp.chmod(out, 0o600);
    return out;
  } catch {
    await fsp.rm(out, { force: true }).catch(() => {});
    return null;
  }
}

// The downscaled file in place of `srcFile`, or `srcFile` itself when it could not
// be downscaled — vision still works, just costlier.
async function resizeSnapshot(srcFile, workDir, execImpl = execFile) {
  const out = await downscale(srcFile, workDir, execImpl);
  if (out === null) return srcFile;
  await fsp.rm(srcFile, { force: true }).catch(() => {});
  return out;
}

// A camera's current snapshot as the camera sent it, fetched with the (restricted)
// HA token into a 0600 temp file in workDir. Returns the file path, or null on any
// failure. Bounded by SNAPSHOT_CAP_BYTES.
async function fetchOriginal(entity, relay, workDir, fetchImpl = fetch, signal = undefined) {
  if (!relay || !relay.url || !relay.token || !CAMERA_ENTITY_RE.test(entity)) return null;
  const limit = AbortSignal.timeout(10000);
  let buf;
  try {
    // Through the loopback relay, which holds the HA token and owns how Core is
    // reached — including when Core terminates TLS itself. (ClaudeInHA#47)
    const resp = await fetchImpl(`${relay.url}/api/camera_proxy/${entity}`, {
      headers: { Authorization: `Bearer ${relay.token}` },
      signal: signal ? AbortSignal.any([limit, signal]) : limit,
    });
    if (!resp.ok) return null;
    buf = Buffer.from(await resp.arrayBuffer());
  } catch {
    return null;
  }
  if (buf.length === 0 || buf.length > SNAPSHOT_CAP_BYTES) return null;
  const file = path.join(workDir, `snap-${crypto.randomBytes(9).toString('hex')}.jpg`);
  try {
    await fsp.writeFile(file, buf, { mode: 0o600 });
  } catch {
    return null;
  }
  return file;
}

// The snapshot a request names, downscaled for a sane vision token cost. Returns
// the file path, or null on any failure (no image → the model just answers
// without vision).
async function fetchSnapshot(entity, relay, workDir, fetchImpl = fetch) {
  const file = await fetchOriginal(entity, relay, workDir, fetchImpl);
  return file === null ? null : resizeSnapshot(file, workDir);
}

// A picture as bytes, for an answer that carries it itself: the JPEG `downscale`
// wrote, or null, never what the camera sent. No file is left.
async function readSnapshot(entity, relay, workDir, signal = undefined) {
  const original = await fetchOriginal(entity, relay, workDir, fetch, signal);
  if (original === null) return null;
  const picture = await downscale(original, workDir, execFile, signal);
  try {
    return picture === null ? null : await fsp.readFile(picture);
  } catch {
    return null;
  } finally {
    await fsp.rm(original, { force: true }).catch(() => {});
    if (picture !== null) await fsp.rm(picture, { force: true }).catch(() => {});
  }
}

module.exports = { fetchSnapshot, resizeSnapshot, readSnapshot };
