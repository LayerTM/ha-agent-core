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
// A picture travels as base64, a third larger, and an engine may print every tool
// result it got: the pictures of one run together stay within half of what a run may
// print (STREAM_CAP_BYTES in run.js). A downscaled camera frame is far below this.
const MAX_PICTURE_BYTES = 1024 * 1024;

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
 * Home Assistant's answer with `tool` added to the first page of each tool list in
 * `lists`, and a tool of the home with the same name taken out of every page.
 * Anything else is unchanged.
 * @param {string} text  a JSON-RPC message or batch
 * @param {{id: unknown, first: boolean}[]} lists  the requests for a page of tools
 * @param {{name: string}} tool
 */
function addTool(text, lists, tool) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return text; }
  let changed = false;
  for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
    const page = m && lists.find((l) => l.id === m.id);
    if (page && m.result && Array.isArray(m.result.tools)) {
      m.result.tools = m.result.tools.filter((t) => !t || t.name !== tool.name);
      if (page.first) m.result.tools.push(tool);
      changed = true;
    }
  }
  return changed ? JSON.stringify(parsed) : text;
}

const textAnswer = (text) => ({ content: [{ type: 'text', text }] });

// The answer that carries the picture itself, or null when there is none to carry.
// `jpeg` is what readSnapshot (snapshot.js) wrote, never a camera's own bytes: an
// engine can end the whole run over a picture it cannot read.
function pictureAnswer(jpeg) {
  if (!jpeg || jpeg.length > MAX_PICTURE_BYTES) return null;
  return { content: [{ type: 'image', data: jpeg.toString('base64'), mimeType: 'image/jpeg' }] };
}

module.exports = {
  LOOK_AT_CAMERA, MAX_LOOKS, MAX_PICTURE_BYTES, CAMERA_ENTITY_RE, validateCameras, toolFor, addTool, pictureAnswer, textAnswer,
};
