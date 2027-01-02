'use strict';

// Security primitives for the prompt server. Every boundary the request
// crosses lives here: network origin, identity, input shape, and what is
// allowed back out (redaction). Keep this file dependency-free.

const crypto = require('node:crypto');

// The Supervisor internal network (Core, Supervisor, add-ons) is
// 172.30.32.0/23; direct Core->add-on calls arrive from Core's own container
// IP anywhere in that subnet — NOT from the Supervisor gateway .2 the ingress
// console pins. Loopback is allowed for in-container tooling and the watchdog.
function ipAllowed(remoteAddress) {
  if (typeof remoteAddress !== 'string' || !remoteAddress) return false;
  let ip = remoteAddress;
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1' || ip === '127.0.0.1') return true;
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const n = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (n.some((v) => !Number.isInteger(v) || v > 255)) return false;
  return n[0] === 172 && n[1] === 30 && (n[2] === 32 || n[2] === 33);
}

// Constant-time bearer comparison. Hash both sides first so length
// differences cannot leak through timingSafeEqual's length check.
function tokenMatches(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string') return false;
  if (presented.length === 0 || expected.length < 16) return false;
  const a = crypto.createHash('sha256').update(presented, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

// Every control character except \n and \t: C0 (minus \t\n), DEL, C1.
// Built from codepoints so no literal control bytes live in this source file.
const CONTROL_CHARS_RE = new RegExp(
  // eslint-disable-next-line no-control-regex -- intentional: matches C0/C1 control chars so sanitizePrompt can strip them (log/prompt-injection defense)
  '[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F]', 'g',
);

// Normalize newlines, drop every other control character.
function sanitizePrompt(text) {
  return text.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS_RE, '');
}

// One-line-safe identifier for audit records (defeats log injection).
function sanitizeId(value, max = 64) {
  if (typeof value !== 'string') return '';
  return value.replace(/[^\w.:@-]/g, '_').slice(0, max);
}

const ENTITY_ID_RE = /^[a-z_]+\.[a-z0-9_]+$/;
const INTENT_RE = /^Hass[A-Za-z0-9_]{2,48}$/;

// Validate a client-supplied confirmed-intents array (write mode). Returns
// {ok:true, intents} with a normalized copy, or {ok:false, error}.
// `named`: the targets are the model's REFERENCES to devices (a name or an id),
// not yet looked up — any short line of text. A proposal that leaves the add-on
// is validated again without it, after every reference became an entity id.
function validateIntents(raw, { named = false } = {}) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 5) {
    return { ok: false, error: 'intents must be an array of 1-5 entries' };
  }
  const intents = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return { ok: false, error: 'each intent must be an object' };
    }
    const { intent, targets, data } = entry;
    if (typeof intent !== 'string' || !INTENT_RE.test(intent)) {
      return { ok: false, error: 'invalid intent name' };
    }
    if (!Array.isArray(targets) || targets.length < 1 || targets.length > 10
        || !targets.every((t) => typeof t === 'string' && t.length <= 100
          && (named ? t.trim() !== '' && !/[\n\t]/.test(t) && sanitizePrompt(t) === t : ENTITY_ID_RE.test(t)))) {
      return { ok: false, error: 'invalid intent targets' };
    }
    let cleanData = {};
    if (data !== undefined) {
      if (typeof data !== 'object' || data === null || Array.isArray(data)) {
        return { ok: false, error: 'intent data must be an object' };
      }
      const json = JSON.stringify(data);
      if (json.length > 2048) return { ok: false, error: 'intent data too large' };
      cleanData = JSON.parse(json);
    }
    intents.push({ intent, targets: [...targets], data: cleanData });
  }
  return { ok: true, intents };
}

// Validate the model-produced proposal from structured output. Anything that
// does not strictly conform is dropped (null) — the model's output is
// untrusted.
function validateProposal(raw, { named = false } = {}) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  if (typeof raw.summary !== 'string' || !Array.isArray(raw.intents)) return null;
  const summary = sanitizePrompt(raw.summary).slice(0, 500).trim();
  if (!summary) return null;
  const rawIntents = raw.intents.slice(0, 5);
  const checked = validateIntents(rawIntents, { named });
  if (!checked.ok) return null;
  // Attach the model's per-intent risk hint. It is UNTRUSTED (model output), so
  // it is only a UX hint for the integration; the integration's metadata-aware
  // classifier and the write-path domain backstop are the real gate. Default to
  // the safe value ("sensitive") whenever it is missing or malformed.
  const intents = checked.intents.map((it, i) => ({
    ...it,
    risk: rawIntents[i] && rawIntents[i].risk === 'low' ? 'low' : 'sensitive',
  }));
  return { summary, intents };
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const AUTOMATION_MODES = new Set(['single', 'restart', 'queued', 'parallel']);
// Cap on the serialized draft so a runaway model can't emit a huge config blob.
const AUTOMATION_DRAFT_MAX_BYTES = 8192;

// Validate a model-DRAFTED Home Assistant automation config (the read-side draft).
// The add-on only DRAFTS: it returns the config for display/confirmation —
// it NEVER commits it. The authoritative gate lives in the companion integration,
// which re-validates the dict with HA's own `async_validate_config_item` and
// enforces an action allowlist at commit time (deterministic, no LLM in the write
// path). So here we do STRUCTURAL sanity + size caps only, deliberately NOT
// semantic HA-schema validation (that's the integration's job) and NOT deep
// string-scrubbing of the config blocks (it would corrupt valid Jinja templates
// the integration re-inspects). Returns a normalized draft, or null when the
// shape is unusable. The blocks (triggers/conditions/actions) are passed through
// verbatim as HA config documents; redactDeep still scrubs secrets from them
// before the response leaves the add-on, same as every other structured field.
function validateAutomationDraft(raw) {
  if (!isPlainObject(raw)) return null;
  const alias = typeof raw.alias === 'string' ? sanitizePrompt(raw.alias).slice(0, 200).trim() : '';
  if (!alias) return null;
  if (!Array.isArray(raw.triggers) || !Array.isArray(raw.actions)) return null;
  const triggers = raw.triggers.filter(isPlainObject).slice(0, 20);
  const actions = raw.actions.filter(isPlainObject).slice(0, 40);
  if (triggers.length === 0 || actions.length === 0) return null;
  const draft = { alias, triggers, actions };
  if (Array.isArray(raw.conditions)) {
    const conditions = raw.conditions.filter(isPlainObject).slice(0, 20);
    if (conditions.length) draft.conditions = conditions;
  }
  if (typeof raw.description === 'string') {
    const description = sanitizePrompt(raw.description).slice(0, 500).trim();
    if (description) draft.description = description;
  }
  if (typeof raw.mode === 'string' && AUTOMATION_MODES.has(raw.mode)) draft.mode = raw.mode;
  // Reject an implausibly large draft outright rather than truncating it into an
  // invalid config the integration would only reject anyway.
  if (Buffer.byteLength(JSON.stringify(draft), 'utf8') > AUTOMATION_DRAFT_MAX_BYTES) return null;
  return draft;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Redactor: shape-based patterns for credential formats plus exact matches of
// every secret value this process knows about. Applied to all model output
// before it leaves the add-on (exfiltration-via-answer defense).
// The shapes here are every credential format the core knows, applied whatever
// the engine: redacting a format an engine never produces costs nothing, while a
// format left to an adapter that forgets it would leak. `enginePatterns` (global
// regular expressions from the adapter) only add to them.
function buildRedactor(secretValues, enginePatterns = []) {
  const values = (secretValues || [])
    .filter((v) => typeof v === 'string' && v.length >= 8)
    .sort((a, b) => b.length - a.length);
  const exact = values.map((v) => new RegExp(escapeRegExp(v), 'g'));
  const shapes = [
    ...enginePatterns,
    /\bsk-ant-[A-Za-z0-9_-]{8,}/g, // Anthropic API keys
    /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, // OpenAI API keys
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, // JWT / HA LLAT
    /\b(?:Bearer|Token)\s+[A-Za-z0-9._~+/=-]{20,}/g, // auth header values
  ];
  const redact = (text) => {
    if (typeof text !== 'string' || !text) return text;
    let out = text;
    for (const re of exact) out = out.replace(re, '[REDACTED]');
    for (const re of shapes) out = out.replace(re, '[REDACTED]');
    return out;
  };
  // Where the end of a growing text may still become a secret given by value: the
  // start of its longest tail, longer than `shortest`, that begins one of them.
  redact.pending = (text, shortest = 0) => {
    let from = text.length;
    for (const v of values) {
      for (let k = Math.min(v.length - 1, text.length); k > shortest && text.length - k < from; k -= 1) {
        if (text.endsWith(v.slice(0, k))) { from = text.length - k; break; }
      }
    }
    return from;
  };
  return redact;
}

// Redact every string of a JSON-ish value by serializing and running the string
// redactor over the whole blob at once — no recursion, so no depth limit. Used as
// the fallback when the tree walk hits its depth cap, so deeply-nested model
// output (e.g. an automation `choose`/`sequence` chain) can never smuggle a secret
// past the redactor by burying it. The redactor only ever replaces credential-
// SHAPED substrings (which exclude JSON structural characters like `"` `{` `,`)
// with a literal, so the result stays valid JSON; the try/catch is a belt-and-
// braces guard against any non-serializable input (unreachable for JSON-origin
// data — drop to null rather than risk leaking a raw value).
function redactViaJson(value, redact) {
  if (typeof value === 'string') return redact(value);
  if (value === null || typeof value !== 'object') return value;
  try {
    return JSON.parse(redact(JSON.stringify(value)));
  } catch {
    return null;
  }
}

// Apply a redactor to every string inside a JSON-ish value (strings, arrays,
// object values). Used so model-controlled structured output (proposal intents,
// their free-form `data`; the automation draft's arbitrarily-nested blocks) is
// redacted just like plain text — closing the exfiltration-via-answer channel for
// ALL response fields, not only text. The depth cap bounds recursion against
// pathological nesting; PAST the cap we do NOT return the value raw (that would
// leak secrets buried deep in a config document) — we fall back to whole-blob
// string redaction, which is depth-independent.
function redactDeep(value, redact, depth = 0) {
  if (depth > 8) return redactViaJson(value, redact);
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redact, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, redact, depth + 1);
    return out;
  }
  return value;
}

// A JavaScript string is UTF-16: a character outside the Basic Multilingual
// Plane (an emoji, most musical and many CJK extension characters) is stored as
// two code units, and `.length` counts those units. So any cut at a computed
// index can land between the two halves of one character, and half a character
// is not text: JSON.stringify writes it as a lone surrogate escape, and a strict
// UTF-8 encoder reading that back — Python's, which the companion integration
// uses — refuses the whole line. Every cut of text that leaves this process goes
// through here; it moves the end back off a trailing leading-surrogate, leaving
// the character whole for the next cut (which sees both halves) to carry.
function wholeCharEnd(text, end) {
  if (!(end > 0) || end >= text.length) return Math.max(0, Math.min(end, text.length));
  const code = text.charCodeAt(end - 1);
  return code >= 0xD800 && code <= 0xDBFF ? end - 1 : end;
}

// How much of a growing, already redacted answer may stream. A secret of a shape
// the redactor knows is one run of key characters (letters and digits of ASCII and
// `._~+/=-`), after `Bearer` or `Token` and blanks when it is a header value; until
// that run has ended it may still become one, so none of it goes out, nor the word
// that would make it a header. Any other character ends a run, so text written
// without blanks (Japanese, Chinese, Thai) still streams.
// A secret given by value may hold blanks: the redactor says where one may still be
// starting (`pending`), and `window` more characters stay behind for any other
// shape it knows.
const HEADER_WORDS = ['Bearer', 'Token'];
const BLANK_RE = /\s/;
const KEY_CHAR_RE = /[A-Za-z0-9_.~+/=-]/;
function streamableEnd(text, window, redact) {
  let open = text.length;
  while (open > 0 && KEY_CHAR_RE.test(text[open - 1])) open -= 1;
  let gap = open;
  while (gap > 0 && BLANK_RE.test(text[gap - 1])) gap -= 1;
  if (gap < open) {
    for (const word of HEADER_WORDS) {
      const start = gap - word.length;
      if (start >= 0 && text.slice(start, gap) === word && (start === 0 || !/\w/.test(text[start - 1]))) {
        open = start;
        break;
      }
    }
  }
  const kept = Math.max(0, text.length - window);
  const value = redact && typeof redact.pending === 'function' ? redact.pending(text, window) : text.length;
  return wholeCharEnd(text, Math.min(open, kept, value));
}

// Facts the user chose to keep (read requests): the client stores them and
// sends them; the core only renders them as data and never keeps them. A fact
// is one line — a line break inside one could otherwise pose as the start of
// the user's message in the run input.
const MEMORY_MAX_ITEMS = 100;
const MEMORY_TEXT_MAX = 200;
// One stated budget for the facts a read carries: the UTF-8 bytes of their
// texts. 100 full-length facts in a multibyte script would not fit the body
// limit, so the list is held to this instead, and /api/status publishes it.
const MEMORY_MAX_BYTES = 16 * 1024;
const MEMORY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const REMEMBER_MAX = 3;
const FORGET_MAX = 20;

// One line of visible text: control and format characters (zero-width, bidi
// overrides, BOM) and lone surrogate halves are removed, whitespace collapses.
// A bidi override cannot break a line, but it can show a fact in a different
// order than the one stored.
const FORMAT_OR_LONE_SURROGATE_RE = /\p{Cf}|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu;

function oneLine(text) {
  return sanitizePrompt(text).replace(FORMAT_OR_LONE_SURROGATE_RE, '').replace(/\s+/g, ' ').trim();
}

// A name the owner gave something of the home (a camera, an area): one line.
const MAX_LABEL_CHARS = 80;
// eslint-disable-next-line no-control-regex -- a label is one line
const NOT_ONE_LINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function isLabel(value) {
  return typeof value === 'string' && value.trim() !== '' && [...value].length <= MAX_LABEL_CHARS && !NOT_ONE_LINE.test(value);
}

// The request's `area`: {ok:true, area} as one line of visible text, or {ok:false, error}.
function validateArea(raw) {
  const area = isLabel(raw) ? oneLine(raw) : '';
  return area ? { ok: true, area } : { ok: false, error: `area must be one line of 1-${MAX_LABEL_CHARS} characters` };
}

function factText(raw) {
  if (typeof raw !== 'string') return '';
  const text = oneLine(raw);
  return [...text].length <= MEMORY_TEXT_MAX ? text : '';
}

// Validate the request's `memory`. Returns {ok:true, memory} with a normalized
// copy, {ok:false, error}, or {ok:false, tooLarge:true} past MEMORY_MAX_BYTES.
// Strict like every other field: anything outside the shape is refused, never
// trimmed to fit.
function validateMemory(raw) {
  if (!Array.isArray(raw) || raw.length > MEMORY_MAX_ITEMS) {
    return { ok: false, error: `memory must be an array of at most ${MEMORY_MAX_ITEMS} facts` };
  }
  const memory = [];
  const ids = new Set();
  for (const item of raw) {
    if (!isPlainObject(item) || Object.keys(item).some((k) => k !== 'id' && k !== 'text')) {
      return { ok: false, error: 'each memory fact must be {id, text}' };
    }
    if (typeof item.id !== 'string' || !MEMORY_ID_RE.test(item.id) || ids.has(item.id)) {
      return { ok: false, error: 'each memory id must be a unique 1-32 character [A-Za-z0-9_-] string' };
    }
    const text = factText(item.text);
    if (!text) {
      return { ok: false, error: `each memory text must be 1-${MEMORY_TEXT_MAX} characters` };
    }
    ids.add(item.id);
    memory.push({ id: item.id, text });
  }
  if (memory.reduce((n, f) => n + Buffer.byteLength(f.text, 'utf8'), 0) > MEMORY_MAX_BYTES) {
    return { ok: false, tooLarge: true };
  }
  return { ok: true, memory };
}

// The model's suggested change to the memory, kept only within its bounds: at
// most three new facts, each one line of 1-200 characters, and only ids that
// were sent in this request may be forgotten. Nothing left → null.
function validateMemoryChange(raw, sentIds) {
  if (!isPlainObject(raw)) return null;
  const remember = [...new Set((Array.isArray(raw.remember) ? raw.remember : []).map(factText).filter(Boolean))]
    .slice(0, REMEMBER_MAX);
  const known = new Set(sentIds);
  const forget = [...new Set((Array.isArray(raw.forget) ? raw.forget : []).filter((id) => known.has(id)))]
    .slice(0, FORGET_MAX);
  return remember.length || forget.length ? { remember, forget } : null;
}

function sha12(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

module.exports = {
  ipAllowed,
  tokenMatches,
  sanitizePrompt,
  sanitizeId,
  validateIntents,
  validateProposal,
  validateAutomationDraft,
  validateMemory,
  validateMemoryChange,
  factText,
  oneLine,
  isLabel,
  validateArea,
  MAX_LABEL_CHARS,
  MEMORY_MAX_BYTES,
  buildRedactor,
  redactDeep,
  sha12,
  wholeCharEnd,
  streamableEnd,
};
