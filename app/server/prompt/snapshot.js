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
// Best-effort via the bundled ImageMagick; on ANY failure (magick missing, a
// non-image, a timeout) the original file is used unchanged — vision still
// works, just costlier. Output stays 0600.
async function resizeSnapshot(srcFile, workDir, execImpl = execFile) {
  const out = path.join(workDir, `snap-${crypto.randomBytes(9).toString('hex')}.jpg`);
  try {
    await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
      // `1024x1024>` = shrink to fit only if larger; never upscale. execImpl
      // passes args literally (no shell), so the `>` is a plain argument.
      execImpl('magick', [srcFile, '-resize', '1024x1024>', '-quality', '85', out],
        { timeout: 15000 }, (err) => (err ? reject(err) : resolve()));
    }));
    if ((await fsp.stat(out)).size === 0) throw new Error('empty output');
    await fsp.chmod(out, 0o600);
    await fsp.rm(srcFile, { force: true });
    return out;
  } catch {
    await fsp.rm(out, { force: true }).catch(() => {});
    return srcFile;
  }
}

// Fetch a camera's current snapshot with the (restricted) HA token and write it
// to a 0600 temp file in workDir, downscaled for a sane vision token cost.
// Returns the file path, or null on any failure (no image → the model just
// answers without vision). Bounded by SNAPSHOT_CAP_BYTES.
async function fetchSnapshot(entity, relay, workDir, fetchImpl = fetch) {
  if (!relay || !relay.url || !relay.token || !CAMERA_ENTITY_RE.test(entity)) return null;
  let resp;
  try {
    // Through the loopback relay, which holds the HA token and owns how Core is
    // reached — including when Core terminates TLS itself. (ClaudeInHA#47)
    resp = await fetchImpl(`${relay.url}/api/camera_proxy/${entity}`, {
      headers: { Authorization: `Bearer ${relay.token}` },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return null;
  }
  if (!resp.ok) return null;
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length === 0 || buf.length > SNAPSHOT_CAP_BYTES) return null;
  const file = path.join(workDir, `snap-${crypto.randomBytes(9).toString('hex')}.jpg`);
  try {
    await fsp.writeFile(file, buf, { mode: 0o600 });
  } catch {
    return null;
  }
  return resizeSnapshot(file, workDir);
}

// The same picture as bytes, for an answer that carries it itself; no file is left.
async function readSnapshot(entity, relay, workDir) {
  const file = await fetchSnapshot(entity, relay, workDir);
  if (file === null) return null;
  try {
    return await fsp.readFile(file);
  } catch {
    return null;
  } finally {
    await fsp.rm(file, { force: true }).catch(() => {});
  }
}

module.exports = { fetchSnapshot, resizeSnapshot, readSnapshot };
