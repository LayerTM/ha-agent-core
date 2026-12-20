'use strict';

// What may pass between an agent and Home Assistant's MCP server, by JSON-RPC
// method. Deny by default in both directions.
//
// An agent may initialise a session, send notifications, ping, list tools and
// call them. That is all a prompt run needs, and which tools it may call is the
// agent's own per-run allowlist. Everything else — resources/* (Home Assistant
// serves the whole live context as a resource, outside any tool allowlist),
// prompts/*, completion/* and anything unknown — is answered here with
// "method not found" and never reaches Home Assistant. Measured with both
// supported CLIs against Home Assistant's server: each keeps its session and its
// tool calls working when those methods fail.
//
// From the server, an agent receives responses and notifications only; a
// request the server makes of the client (sampling, elicitation, roots, …) is
// dropped.

// The one rule for a Home Assistant tool name lives in its own leaf, so that an
// adapter can state it the same way without loading the relay. The relay knows
// Home Assistant, and it must never learn engines: the engine-side spelling
// (`runner.toolBasename`) is a different function on a different string, and
// returns null for what arrives here.
const { haBasename } = require('./ha-tool-names');

const MAX_BODY_BYTES = 1024 * 1024;

const CLIENT_METHODS = new Set(['initialize', 'ping', 'tools/list', 'tools/call']);
const NOTIFICATION_PREFIX = 'notifications/';
const METHOD_NOT_FOUND = -32601;
const INVALID_REQUEST = -32600;
const INVALID_PARAMS = -32602;

function isMessage(m) {
  return m !== null && typeof m === 'object' && !Array.isArray(m) && m.jsonrpc === '2.0';
}

function clientMayCall(method) {
  return CLIENT_METHODS.has(method) || method.startsWith(NOTIFICATION_PREFIX);
}

function errorFor(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/**
 * Judges one request body from the agent.
 *
 * `basenames` is what THIS run may call, by Home Assistant basename. An absent
 * or empty set refuses every `tools/call`: a bearer whose run has not said what
 * it may call is not a bearer that may call anything, and a gate's silence must
 * never come from the same path as its ignorance. `tools/list` is deliberately
 * NOT gated — listing is not acting, and the run's own rename detector needs the
 * published catalog to be complete.
 *
 * `ownTool` is the name of the tool the relay answers itself for this run, or null.
 * A call of it comes back as `own`; `lists` are the ids of the tool lists it belongs in.
 *
 * @param {string} text
 * @param {Set<string>|null} [basenames]
 * @param {string|null} [ownTool]
 * @returns {{ forward: true, batch: boolean, calls: {id: unknown, answerable: boolean, name: string, args: unknown}[], lists?: unknown[], own?: undefined }
 *   | { forward: false, status?: number, body?: string, type?: string, own?: {id: unknown, args: unknown} }}
 */
function judgeClientBody(text, basenames = null, ownTool = null) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { forward: false, status: 400, body: JSON.stringify({ error: 'body is not JSON' }) };
  }
  const batch = Array.isArray(parsed);
  const messages = batch ? parsed : [parsed];
  if (messages.length === 0 || !messages.every(isMessage)) {
    return { forward: false, status: 400, body: JSON.stringify({ error: 'body is not JSON-RPC 2.0' }) };
  }
  // A call of the relay's own tool is answered by the relay, so it travels alone
  // and with an id; anything else is refused below like any tool not allowed.
  if (ownTool !== null && !batch) {
    const [m] = messages;
    if (m.method === 'tools/call' && m.params?.name === ownTool && 'id' in m && m.id !== null) {
      return { forward: false, own: { id: m.id, args: m.params.arguments } };
    }
  }
  // A message without a method is the agent's answer to a server request; the
  // server may make none, so there is nothing such a message could answer. A
  // `tools/call` for a tool this run may not call is refused the same way, with
  // its own code and its own wording for the messages that travelled with it.
  const refused = messages.map((m) => {
    if (typeof m.method !== 'string' || !clientMayCall(m.method)) {
      return {
        code: METHOD_NOT_FOUND,
        message: 'Method not found',
        companion: 'Sent together with a method that is not allowed',
      };
    }
    if (m.method !== 'tools/call') return null;
    const name = typeof m.params?.name === 'string' ? m.params.name : '';
    if (basenames && basenames.has(haBasename(name))) return null;
    return {
      code: INVALID_PARAMS,
      message: 'Tool not allowed for this run',
      companion: 'Sent together with a tool call that is not allowed',
    };
  });
  if (!refused.some(Boolean)) {
    // What this body asks Home Assistant to DO, for the record the relay writes:
    // every tool call, including one sent without an id. Such a call still asks
    // Home Assistant to do something; what it does not do is expect an answer,
    // which is a fact about the RECORD, not about the action.
    const calls = messages
      .filter((m) => m.method === 'tools/call')
      .map((m) => ({
        id: m.id,
        answerable: 'id' in m && m.id !== null,
        name: typeof m.params?.name === 'string' ? m.params.name : '',
        args: m.params?.arguments,
      }));
    if (ownTool === null) return { forward: true, batch, calls };
    // The first page of each list asked for, where the relay adds its own tool.
    const lists = messages
      .filter((m) => m.method === 'tools/list' && 'id' in m && m.id !== null && m.params?.cursor === undefined)
      .map((m) => m.id);
    return { forward: true, batch, calls, lists };
  }

  // Nothing of a body with a refused message is forwarded. Every request in it is
  // answered: a refused one with "method not found", the others with "invalid
  // request", so the agent can resend them on their own.
  const companion = refused.filter(Boolean)[0].companion;
  const answers = messages
    .map((m, i) => {
      if (!('id' in m) || m.id === null || typeof m.method !== 'string') return null;
      return refused[i]
        ? errorFor(m.id, refused[i].code, refused[i].message)
        : errorFor(m.id, INVALID_REQUEST, companion);
    })
    .filter(Boolean);
  if (answers.length === 0) return { forward: false, status: 202, body: '' };
  return {
    forward: false,
    status: 200,
    type: 'application/json',
    body: JSON.stringify(batch ? answers : answers[0]),
  };
}

// A server message the agent may see: a response, or a notification.
function serverMayReach(m) {
  if (!isMessage(m)) return false;
  if (typeof m.method !== 'string') return 'id' in m && ('result' in m || 'error' in m);
  return m.method.startsWith(NOTIFICATION_PREFIX) && !('id' in m);
}

/**
 * Filters a JSON response body from the server. Returns the body to send, or ''
 * when nothing of it may reach the agent.
 * @param {string} text
 */
function filterServerJson(text, observe = null) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return '';
  }
  // Every server message this sees, before any filtering: what Home Assistant
  // answered is what tells a preview from a change, and it is read here because
  // this is the one place the answer is already parsed.
  if (observe) for (const m of (Array.isArray(parsed) ? parsed : [parsed])) observe(m);
  if (Array.isArray(parsed)) {
    const kept = parsed.filter(serverMayReach);
    return kept.length ? JSON.stringify(kept) : '';
  }
  return serverMayReach(parsed) ? text : '';
}

/**
 * Filters a server-sent-events stream event by event, passing each allowed event
 * on as soon as it is complete. Events without data (comments, retry, id) pass;
 * an event whose data is not an allowed JSON-RPC message is dropped.
 * @param {(chunk: string) => void} write
 * @param {((message: unknown) => void)|null} [observe]
 * @param {(data: string) => string} [rewrite]  what the agent gets in place of an event's data
 */
function createSseFilter(write, observe = null, rewrite = (data) => data) {
  let pending = '';
  let pendingBytes = 0;
  const flushEvent = (event) => {
    const data = event.split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (data !== '' && filterServerJson(data, observe) !== data) return;
    const given = rewrite(data);
    if (given === data) {
      write(`${event}\n\n`);
      return;
    }
    const rest = event.split('\n').filter((line) => !line.startsWith('data:'));
    write(`${[...rest, `data: ${given}`].join('\n')}\n\n`);
  };
  return {
    push(chunk) {
      const text = chunk.replace(/\r\n/g, '\n');
      pending += text;
      pendingBytes += Buffer.byteLength(text);
      let cut;
      while ((cut = pending.indexOf('\n\n')) !== -1) {
        const event = pending.slice(0, cut);
        flushEvent(event);
        pending = pending.slice(cut + 2);
        pendingBytes -= Buffer.byteLength(event) + 2;
      }
    },
    // How many bytes are waiting for the rest of their event.
    held: () => pendingBytes,
    // Nobody is left to read the rest.
    discard() {
      pending = '';
      pendingBytes = 0;
    },
    end() {
      if (pending.trim() !== '') flushEvent(pending);
      pending = '';
      pendingBytes = 0;
    },
  };
}

module.exports = {
  MAX_BODY_BYTES, CLIENT_METHODS, judgeClientBody, filterServerJson, createSseFilter,
};
