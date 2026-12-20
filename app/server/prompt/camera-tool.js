'use strict';

// look_at_camera: the one tool the relay offers an agent beside Home Assistant's
// own, so that the model decides whether a question needs a camera and the caller
// decides which cameras it may look at (`cameras` on POST /api/prompt). What the
// tool is, says and answers is here; who may call it, how often, and the reading
// itself are the relay's (core-relay.js).

const LOOK_AT_CAMERA = 'look_at_camera';
// Pictures one run may take, failed ones included.
const MAX_LOOKS = 3;
const MAX_CAMERAS = 32;
const MAX_LABEL_CHARS = 80;
// A picture travels as base64, a third larger, and engines refuse one over 5 MB.
// A downscaled snapshot is far below this; only one that could not be is not.
const MAX_PICTURE_BYTES = 3.5 * 1024 * 1024;

// Only a well-formed `camera.<object_id>` may be read; which cameras a caller may
// name is the caller's to decide (those exposed to the assistant).
const CAMERA_ENTITY_RE = /^camera\.[a-z0-9_]{1,120}$/;
// eslint-disable-next-line no-control-regex -- a label is one line
const NOT_ONE_LINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** @typedef {{entity_id: string, name: string, area?: string}} Camera */

function isLabel(value) {
  return typeof value === 'string' && value.trim() !== '' && [...value].length <= MAX_LABEL_CHARS && !NOT_ONE_LINE.test(value);
}

/**
 * The `cameras` of a request, checked.
 * @param {unknown} value
 * @returns {{ok: boolean, cameras?: Camera[], error?: string}}
 */
function validateCameras(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CAMERAS) {
    return { ok: false, error: `cameras must be a list of 1-${MAX_CAMERAS} cameras` };
  }
  for (const c of value) {
    if (typeof c !== 'object' || c === null || Array.isArray(c)
        || Object.keys(c).some((key) => !['entity_id', 'name', 'area'].includes(key))) {
      return { ok: false, error: 'each camera must be an object {entity_id, name, area?}' };
    }
    if (typeof c.entity_id !== 'string' || !CAMERA_ENTITY_RE.test(c.entity_id)) {
      return { ok: false, error: 'a camera entity_id must be a camera.<id> entity' };
    }
    if (!isLabel(c.name) || (c.area !== undefined && !isLabel(c.area))) {
      return { ok: false, error: `a camera name or area must be one line of 1-${MAX_LABEL_CHARS} characters` };
    }
  }
  return { ok: true, cameras: value };
}

/**
 * The tool as an agent is shown it. The names are the user's own words: quoted,
 * so that none of them can pass for a part of the description.
 * @param {Camera[]} cameras
 */
function toolFor(cameras) {
  const listed = cameras.map((c) => (
    `${c.entity_id}: ${JSON.stringify(c.name)}${c.area === undefined ? '' : `, area ${JSON.stringify(c.area)}`}`));
  return {
    name: LOOK_AT_CAMERA,
    description: 'Look through one camera of the home now and get its current picture. '
      + `At most ${MAX_LOOKS} pictures for one question. The cameras, by entity_id, with the names their owner gave them:\n${listed.join('\n')}`,
    inputSchema: {
      type: 'object',
      properties: { entity_id: { type: 'string', enum: [...new Set(cameras.map((c) => c.entity_id))] } },
      required: ['entity_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  };
}

/**
 * Home Assistant's answer with `tool` added to the tool lists asked for by `ids`,
 * in place of a tool of the home with the same name. Anything else is unchanged.
 * @param {string} text  a JSON-RPC message or batch
 * @param {unknown[]} ids
 * @param {{name: string}} tool
 */
function addTool(text, ids, tool) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return text; }
  let added = false;
  for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
    if (m && ids.includes(m.id) && m.result && Array.isArray(m.result.tools)) {
      m.result.tools = [...m.result.tools.filter((t) => !t || t.name !== tool.name), tool];
      added = true;
    }
  }
  return added ? JSON.stringify(parsed) : text;
}

// What a picture is, by its own first bytes: a camera's declared type can be
// wrong, and an engine ends the whole run over a picture it cannot read.
function imageType(bytes) {
  const ascii = (from, to) => bytes.toString('latin1', from, to);
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(0, 4) === 'GIF8') return 'image/gif';
  return null;
}

const textAnswer = (text) => ({ content: [{ type: 'text', text }] });

// The answer that carries the picture itself, or null when there is none to carry.
function pictureAnswer(bytes) {
  const mimeType = bytes && bytes.length <= MAX_PICTURE_BYTES ? imageType(bytes) : null;
  return mimeType === null ? null : { content: [{ type: 'image', data: bytes.toString('base64'), mimeType }] };
}

module.exports = {
  LOOK_AT_CAMERA, MAX_LOOKS, CAMERA_ENTITY_RE, validateCameras, toolFor, addTool, imageType, pictureAnswer, textAnswer,
};
