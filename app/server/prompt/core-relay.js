'use strict';

// A loopback relay in front of Home Assistant Core.
//
// Why it exists, in one sentence: it is the single place that holds the Home
// Assistant token and decides how to reach Core, so nothing else has to.
//
// Two problems it solves at once.
//
// 1. TLS on Core. When Core terminates TLS itself, the certificate is issued for
//    the name users type from outside, while the add-on reaches Core over the
//    internal docker network as `homeassistant`. The names cannot match, by
//    construction, so the name is not checked; the rest of the certificate is
//    judged by core-trust.js. The core only ever dials the address it derives
//    from the Supervisor, never a user-supplied host, so there is no setting
//    that could point the token elsewhere.
//
//    The relay is what lets the core decide that for MCP too: the TLS peer there
//    would be the bundled `claude` CLI, not our code, and the MCP config we write
//    it carries only {type, url, headers} — there is no TLS knob to set. Pointing
//    the CLI at plain HTTP on loopback moves the TLS decision back to us.
//
// 2. The child process no longer holds a Home Assistant credential. Before, the
//    spawned `claude` read the LLAT out of its MCP config. Now it gets a
//    per-boot relay token that is useless anywhere else, and the LLAT stays in
//    this process.
//
// The relay is deliberately narrow: loopback only, one bearer token, and an
// exact allowlist of the two paths the add-on actually uses. On the MCP path it
// also decides which JSON-RPC methods pass, in both directions (mcp-filter.js).

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const {
  MAX_BODY_BYTES, judgeClientBody, filterServerJson, createSseFilter,
} = require('./mcp-filter');
const { maskSecrets } = require('../audit-mask');
const { haBasename } = require('./ha-tool-names');
const { createStateNames } = require('./state-names');
const { readExposedIds } = require('./exposure');
const { readEntityAliases, coreWebSocketUrl } = require('./registry');
const { openStateStream } = require('./state-stream');
const { createCoreTrust, CERT_REFUSED } = require('./core-trust');
const { LOOK_AT_CAMERA, MAX_LOOKS, toolFor, addTool, pictureAnswer, textAnswer } = require('./camera-tool');

// Exactly what the add-on needs, and nothing else.
const MCP_PATH = '/api/mcp';
const MCP_METHODS = new Set(['POST', 'GET', 'DELETE']);
const CAMERA_PATH_RE = /^\/api\/camera_proxy\/[a-z_]+\.[a-z0-9_]+$/;
const CAMERA_PREFIX = '/api/camera_proxy/';

// The record of one call, in the shape the audit hook writes for a console run,
// so one log holds one format: `<tool> run=<id><mark>: <arguments>`. The caps are
// the hook's, in bytes, because the arguments are the model's text: capped so one
// dashboard configuration cannot fill the log, and stripped of control characters
// so nothing in them can start a line of its own.
// eslint-disable-next-line no-control-regex -- these are exactly what must go
const CONTROL = /[\u0000-\u001f\u007f]/g;
const ARGS_CAP = 300;
const LINE_CAP = 1000;
const DRY_RUN_TEXT = /"dry_run"\s*:\s*true/;
// The one tool a lookup calls, and how long Core has to answer one.
const LIVE_CONTEXT = 'GetLiveContext';
const LOOKUP_TIMEOUT_MS = 10000;

// What is read of Home Assistant's answers. MAX_BODY_BYTES bounds what an agent
// may send; these bound what the house may hold, and a large house is not an abuse
// of anything.
//
// MAX_ANSWERS_HELD_BYTES is one budget for the whole process, shared by every
// answer being read or delivered to an agent at the same moment, so that two runs
// cannot multiply it. An answer that would pass it is refused as too large, at once.
// The core's own answers (a lookup, an action) draw on a second budget of the same
// size: an agent may keep its share for as long as the delivery deadline, and that
// must not refuse the core a question of its own. What a resolution remembers of the
// lookups it has read draws on a third, or a full memory would refuse the next read:
// what does not fit is asked for again (targets.js). A JSON answer costs up to about
// seven times its bytes while it is parsed (the bytes, their text, what that parses
// to). A tool answer carries only what is exposed to Assist.
//
// MAX_STATES_BYTES is how much of one states list is read at all. The list is not
// held (state-names.js), so it can pass the budget's size. /api/states carries
// every state whether exposed or not: 6,300 states are about 4 MiB, so this is room
// for about 100,000.
const MIB = 1024 * 1024;
const MAX_ANSWERS_HELD_BYTES = 16 * MIB;
const MAX_STATES_BYTES = 64 * MIB;
// How long an agent has to read one answer it holds a share for, however busy its
// socket looks. Over loopback the largest answer takes well under a second.
const DELIVERY_DEADLINE_MS = 60000;
// How long a request stays open once its agent has left, for a tool still running.
// Home Assistant ends a call itself long before this: it is for one that never does.
const ABANDONED_REQUEST_MS = 60 * 60 * 1000;
// How many POSTs may wait for Home Assistant to start answering before new ones are
// refused, whether their agents stayed or left; the ones waiting are never closed for
// it. Home Assistant gives up on a request after 60 seconds and the core runs at most
// two agents at once: this is room for 32 parallel calls from each of them.
const MAX_UNANSWERED_REQUESTS = 64;
// How long Home Assistant may go silent in the middle of an answer that holds a share.
const ANSWER_STALL_MS = 10000;
const answerTooLarge = (what) => `Home Assistant's answer to ${what} is too large (over ${MAX_ANSWERS_HELD_BYTES / MIB} MiB, counting answers being read at the same time)`;
const statesTooLarge = () => `Home Assistant's states list is too large (over ${MAX_STATES_BYTES / MIB} MiB)`;
// A refusal the caller can tell from an answer that failed.
const tooLargeError = (message) => Object.assign(new Error(message), { tooLarge: true });

// A budget, and how to open one answer's share of it. `take` is false when there is
// no room for that many more bytes, and then nothing is taken; a negative count gives
// bytes back. `release` gives back all of it, may be called any number of times, and
// is final: a released share takes nothing more, so no order of events can leave
// bytes charged with nobody left to give them back. `held` says how many bytes the
// budget holds now, across every share of it.
function answerBudget() {
  let held = 0;
  const open = () => {
    let mine = 0;
    let released = false;
    return {
      take(bytes) {
        if (released || held + bytes > MAX_ANSWERS_HELD_BYTES) return false;
        held += bytes;
        mine += bytes;
        return true;
      },
      release() {
        released = true;
        held -= mine;
        mine = 0;
      },
    };
  };
  open.held = () => held;
  return open;
}
const agentAnswerHold = answerBudget();
const ownAnswerHold = answerBudget();
const rememberedAnswerHold = answerBudget();

// Calls `onStall` when `stream` has delivered nothing for `ms`, until it closes or
// ends. A timer of its own, not the socket's: that socket goes back to the pool.
function watchStall(stream, ms, onStall) {
  const timer = setTimeout(onStall, ms);
  timer.unref();
  stream.on('data', () => timer.refresh());
  const stop = () => clearTimeout(timer);
  stream.once('end', stop);
  stream.once('close', stop);
}

// The relay's own question to Home Assistant about the token: an MCP
// `initialize`, which every MCP server answers and which acts on nothing.
const AUTH_PROBE = {
  jsonrpc: '2.0',
  id: 'auth-probe',
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ha-agent-core', version: 'auth-probe' } },
};

// What one Home Assistant answer on the MCP path says about the token, or null
// when it says nothing about it. 401 and 403 are both a refusal of THIS token:
// Home Assistant answers 401 for a token it does not know, and for a valid
// non-administrator token when its Model Context Protocol Server requires an
// administrator (401 up to 2026.10.1, 403 after). Any 2xx means it was accepted.
function authFromStatus(status) {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 401 || status === 403) return 'unauthorized';
  return null;
}

/**
 * What a person has to fix when Home Assistant's side refused a request: its
 * token (`ha-token-refused`, with the status) or its certificate
 * (`core-certificate-refused`, nothing was sent); null for anything else. The one
 * judgement of both, for a run's own requests (the relay marks the run) and for
 * a lookup after it (the caller reads the lookup's error).
 * @param {{status?: number, error?: unknown}} seen
 * @returns {null|{reason: 'ha-token-refused', status: number}|{reason: 'core-certificate-refused'}}
 */
function upstreamRefusal({ status, error }) {
  if (error && /** @type {NodeJS.ErrnoException} */ (error).code === CERT_REFUSED) return { reason: 'core-certificate-refused' };
  if (status !== undefined && authFromStatus(status) === 'unauthorized') return { reason: 'ha-token-refused', status };
  return null;
}

// What the person running the add-on can do about a refused token, said once
// for every place that reports one.
function refusedTokenHint(status) {
  return `refused the add-on's Home Assistant token (${status}) — check the token in the add-on's `
    + 'configuration, and that its user is an administrator if the Model Context Protocol Server '
    + 'requires one';
}

function capBytes(text, limit) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= limit) return text;
  return buf.subarray(0, limit).toString('utf8').replace(/\uFFFD+$/, '');
}

// Only an explicit dry_run makes a line a preview — in the arguments, in the
// answer, or in the text the answer carries. Anything unproven is a change.
// (Same polarity, and the same three places, as cc-hook-audit.)
function isDryRun(call, answer) {
  if (call.args && typeof call.args === 'object' && call.args.dry_run === true) return true;
  const result = answer && answer.result;
  if (typeof result === 'string') return DRY_RUN_TEXT.test(result);
  if (result && typeof result === 'object') {
    if (result.dry_run === true) return true;
    const texts = Array.isArray(result.content)
      ? result.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join(' ')
      : '';
    return DRY_RUN_TEXT.test(texts);
  }
  return false;
}

function describeCall(call, mark) {
  let args;
  try {
    args = JSON.stringify(call.args === undefined ? {} : call.args);
  } catch {
    args = '(arguments that are not JSON)';
  }
  const line = `${call.name || '(unnamed tool)'} run=${call.runId}${mark}: ${capBytes(maskSecrets(args), ARGS_CAP)}`;
  return capBytes(line.replace(CONTROL, ' '), LINE_CAP);
}

// The text a tool answer carries, its content parts joined.
function toolText(result) {
  return Array.isArray(result && result.content)
    ? result.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('')
    : '';
}

// Why Home Assistant's answer to one action is a failure, or null when it is
// not. An intent tool answers with the intent's response as JSON text. An
// intent that raised is marked isError and carries the reason, as text or as
// {error}; one that ran but could not act on a target names it in
// `data.failed`; one that could not run at all is `response_type: "error"`.
function actionError({ status, json }) {
  if (status !== 200 || !json || typeof json !== 'object') return `Home Assistant answered ${status}`;
  if (json.error) {
    return json.error && typeof json.error.message === 'string'
      ? json.error.message : 'Home Assistant answered with an error';
  }
  const { result } = json;
  if (!result || typeof result !== 'object') return 'Home Assistant answered without a result';
  const text = toolText(result);
  let answer;
  try { answer = JSON.parse(text); } catch { answer = null; }
  if (result.isError === true) {
    if (answer && typeof answer === 'object' && typeof answer.error === 'string') return answer.error;
    return text || 'Home Assistant answered with an error';
  }
  if (!answer || typeof answer !== 'object') return null;
  if (answer.response_type === 'error') {
    const speech = answer.speech && answer.speech.plain && answer.speech.plain.speech;
    return typeof speech === 'string' && speech ? speech : 'Home Assistant could not carry out the intent';
  }
  const failed = answer.data && Array.isArray(answer.data.failed) ? answer.data.failed : [];
  if (failed.length > 0) {
    const names = failed.map((t) => (t && typeof t.name === 'string' ? t.name : '')).filter(Boolean);
    return `Home Assistant could not act on ${names.length > 0 ? names.join(', ') : 'the target'}`;
  }
  return null;
}

// Headers copied client -> Core. `authorization` is deliberately absent: it is
// replaced, never forwarded. Neither are `content-length` and
// `transfer-encoding`: the relay sets the length of the one body it sends. The
// MCP set matches what the Supervisor's own proxy forwards for streamable HTTP.
const FORWARD_TO_CORE = new Set([
  'accept',
  'accept-language',
  'content-type',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
]);

// Headers copied Core -> client. Session id must survive or MCP cannot resume.
const FORWARD_TO_CLIENT = new Set([
  'content-type',
  'content-length',
  'cache-control',
  'mcp-session-id',
]);

// What THIS run may reach, by method and path. The MCP door is the same for every
// run — which tools it may call through it is judged from the body. The camera
// door is not: a camera read is a Home Assistant action of its own, it carries no
// tool name, and the bearer that opens it lives in the agent's own MCP
// configuration, so a run given one camera must not be able to read another. The
// run's entity is the whole permission: no entity, no camera path.
function allowed(method, pathname, entry) {
  if (pathname === MCP_PATH) return MCP_METHODS.has(method);
  if (method !== 'GET' || !CAMERA_PATH_RE.test(pathname)) return false;
  return entry.cameras.has(pathname.slice(CAMERA_PREFIX.length));
}

// The whole body of a message, or null the moment `admit` turns a chunk's size
// down. `done` is called once; what still arrives after a refusal is dropped.
function readAdmitted(stream, admit, done) {
  let chunks = [];
  stream.on('data', (chunk) => {
    if (chunks === null) return;
    if (admit(chunk.length)) {
      chunks.push(chunk);
      return;
    }
    chunks = null;
    done(null);
  });
  stream.on('end', () => {
    if (chunks === null) return;
    const whole = Buffer.concat(chunks);
    chunks = null;
    done(whole);
  });
}

// What an agent sends, up to `limit`.
function readBody(stream, limit, done) {
  let size = 0;
  readAdmitted(stream, (bytes) => {
    size += bytes;
    return size <= limit;
  }, done);
}

// A JSON answer from Home Assistant, as coreRequest gives it. It holds its share
// until it is parsed; one that passes the budget, or breaks, gives it back as its
// connection closes.
function readJsonAnswer(stream, done, hold = ownAnswerHold()) {
  stream.once('close', hold.release);
  readAdmitted(stream, hold.take, (raw) => {
    let json;
    try { json = raw === null ? null : JSON.parse(raw.toString('utf8')); } catch { json = null; }
    hold.release();
    done({ json, tooLarge: raw === null });
    if (raw === null) stream.destroy();
  });
}

// The states list the same way, reduced to what a lookup reads as it arrives.
function readStatesAnswer(stream, done) {
  const names = createStateNames();
  const hold = ownAnswerHold();
  stream.once('close', hold.release);
  let size = 0;
  let settled = false;
  const refuse = (why) => {
    settled = true;
    hold.release();
    done({ json: null, tooLarge: true, why });
    stream.destroy();
  };
  stream.on('data', (chunk) => {
    if (settled) return;
    size += chunk.length;
    if (size > MAX_STATES_BYTES) {
      refuse(statesTooLarge);
      return;
    }
    const before = names.held();
    names.push(chunk);
    if (!hold.take(names.held() - before)) refuse(() => answerTooLarge('the states list'));
  });
  stream.on('end', () => {
    if (settled) return;
    settled = true;
    hold.release();
    done({ json: names.end(), tooLarge: false });
  });
}

// Whether a message is a JSON-RPC response to a call: an id and an outcome, and no
// method, which would make it a request of the server's own.
function isResponse(message) {
  return Boolean(message) && typeof message === 'object'
    && message.id !== undefined && message.id !== null && message.method === undefined
    && (message.result !== undefined || message.error !== undefined);
}

// Whether a JSON-RPC answer says its call failed.
function answerFailed(message) {
  return message.error !== undefined
    || Boolean(message.result && typeof message.result === 'object' && message.result.isError === true);
}

// What an agent is told of a tool Home Assistant gave up on (504, with no body). As an
// answer to its call, or all it can say is that the request failed.
function toolCutOff(id, seconds) {
  const text = `Home Assistant cut this tool off after ${seconds} s, at its limit for one call. `
    + 'It may have stopped halfway: steps already done stay done, the rest did not happen. '
    + 'Check the state of the devices before calling it again.';
  return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text }] } };
}

// Whether a request says it has a body. Only POST /api/mcp may, and that body
// is read and judged; any other request with one is refused.
function hasBody(req) {
  if (req.headers['transfer-encoding'] !== undefined) return true;
  const length = req.headers['content-length'];
  return length !== undefined && length !== '0';
}

function deny(res, status, message) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: message }));
}

/**
 * Start the relay.
 *
 * @param {object} opts
 * @param {string} opts.coreOrigin  Origin derived from the Supervisor (never user input).
 * @param {string} opts.haToken     The Home Assistant LLAT. Stays in this process.
 * @param {string} [opts.supervisorToken]  Reads the exposed-entities list (exposure.js) and nothing else.
 * @param {(opts: {token: string}) => Promise<Set<string>>} [opts.readExposed]  How that list is read (exposure.js unless a test stands in).
 * @param {(opts: {url: string, token: string, entityIds: string[], tls?: object}) => Promise<Map<string, string[]>>} [opts.readAliases]
 *   How the registry aliases are read, with the Home Assistant token (registry.js unless a test stands in).
 * @param {(opts: {url: string, token: string, entityIds: string[], tls?: object, timeoutMs?: number}) => Promise<import('./state-stream').StateStream>} [opts.openStream]
 *   How a write's state stream is opened, with the Home Assistant token (state-stream.js unless a test stands in).
 * @param {(msg: string) => void} [opts.log]
 * @param {(line: string) => void} [opts.record]  One audit line per tool call.
 * @param {number} [opts.authProbeEveryMs]  Probe the token at start and then this
 *   often; 0 (the default) probes only when asked.
 * @param {number} [opts.deliveryDeadlineMs]  How long an agent has to read one answer.
 * @param {number} [opts.abandonedRequestMs]  How long a tool may outlive the agent that called it.
 * @param {number} [opts.maxUnansweredRequests]  How many POSTs may wait for Home Assistant to answer.
 * @param {number} [opts.answerStallMs]  How long Home Assistant may go silent mid-answer.
 * @param {(entity: string, door: {url: string, token: string}, signal: AbortSignal) => Promise<Buffer|null>} [opts.takeSnapshot]
 *   How look_at_camera gets a picture, a JPEG: through this relay, by the one-camera bearer it is handed, until the signal (snapshot.js).
 * @param {{options: object}} [opts.trust]  How Core's certificate is judged over TLS (core-trust.js).
 * @returns {Promise<{
 *   url: string, port: number, issue: (runId: string) => string,
 *   issueSession: (may?: {basenames?: string[], lookAt?: import('./camera-tool').Camera[]}) => string,
 *   bindSession: (sessionToken: string, runToken: string) => boolean,
 *   unbindSession: (sessionToken: string) => void,
 *   revokeSession: (sessionToken: string) => void,
 *   revoke: (token: string) => void, close: () => void,
 *   mcpAuth: () => null|'ok'|'unauthorized'|'unreachable',
 *   mcpUsable: () => boolean,
 *   probeAuth: () => Promise<null|'ok'|'unauthorized'|'unreachable'>,
 *   refusal: (runId: string) => ReturnType<typeof upstreamRefusal>,
 *   lookup: (runId: string) => {
 *     memoryHold: () => { take: (bytes: number) => boolean, release: () => void },
 *     live: (name: string) => Promise<{ok: boolean, text: string}>,
 *     liveDomain: (domain: string) => Promise<{ok: boolean, text: string}>,
 *     states: () => Promise<Array<{entity_id: string, attributes?: object}>>,
 *     aliases: (entityIds: string[]) => Promise<Map<string, string[]>>,
 *   },
 *   act: (runId: string) => (basename: string, args: object) => Promise<{ok: boolean, error?: string}>,
 *   watchStates: (runId: string) => (entityIds: string[], opts?: {timeoutMs?: number}) => Promise<import('./state-stream').StateStream>,
 * }>}
 *
 * The bearer is per RUN, not per boot: `issue(runId)` mints one and `revoke`
 * takes it back, so every request the relay serves names the run that made it.
 * One relay serves them all, and the core permits two runs at once, so a bearer
 * is the only thing that can tell them apart without asking Home Assistant for
 * something Home Assistant never promised.
 */
async function startCoreRelay({
  coreOrigin, haToken, supervisorToken = '', readExposed = readExposedIds, readAliases = readEntityAliases,
  openStream = openStateStream,
  log = () => {}, record = () => {}, authProbeEveryMs = 0,
  deliveryDeadlineMs = DELIVERY_DEADLINE_MS,
  abandonedRequestMs = ABANDONED_REQUEST_MS,
  maxUnansweredRequests = MAX_UNANSWERED_REQUESTS,
  answerStallMs = ANSWER_STALL_MS,
  takeSnapshot = async () => null,
  trust = createCoreTrust({ log }),
}) {
  // Whether Home Assistant accepts the add-on's token on the MCP path, from the
  // latest answer that said so: 'ok', 'unauthorized', 'unreachable' (a probe got
  // no answer about the token), or null before anything has answered. Every
  // answer on the MCP path writes it — a run's, a lookup's and the relay's own
  // probe — so health does not depend on a chat having happened, and a run that
  // is refused is reported by the refusal itself. A change is logged; a repeat
  // is not.
  /** @type {null|'ok'|'unauthorized'|'unreachable'} */
  let mcpAuth = null;
  // How many answers about the token have arrived. A probe that ends without
  // one may say 'unreachable' only if none arrived while it was in flight:
  // otherwise a late failure of the probe would overwrite a newer, real answer.
  let tokenAnswers = 0;
  // The runs whose requests met a refusal a person has to fix (upstreamRefusal):
  // Home Assistant refused the bearer, or the add-on refused its certificate.
  // Kept per run because the bearer is per run: the server asks about the run it
  // is ending, and another run's refusal says nothing about it. The mark ends
  // with the run (revoke) so it can never outlive the bearer it describes.
  /** @type {Map<string, NonNullable<ReturnType<typeof upstreamRefusal>>>} */
  const refusedRuns = new Map();
  // Only while the run is still live: a refusal that lands after its bearer was
  // revoked would leave a mark nothing ever clears.
  function noteRefusal(runId, refusal) {
    if (refusal !== null && [...runs.values()].some((entry) => entry.runId === runId)) refusedRuns.set(runId, refusal);
  }
  function noteMcpAuth(next, why) {
    if (next === mcpAuth) return;
    mcpAuth = next;
    log(`home assistant mcp token: ${next} (${why})`);
  }
  function observeMcpAnswer(status, why) {
    const next = authFromStatus(status);
    if (next === null) return;
    tokenAnswers += 1;
    noteMcpAuth(next, `${why} answered ${status}`);
  }
  // What a bearer IS: the run it belongs to and what that run may do — the Home
  // Assistant tool basenames it may call and the camera entities it may read (a
  // request names at most one). Both are given when the bearer is minted, so
  // there is no moment in which a live bearer means less than it will mean later.
  // An entry with an empty set may call nothing and read nothing: unset refuses.
  // `looks` is what the run may look at with look_at_camera, and how many pictures
  // it has left; null when it was given no cameras, and then it has no such tool.
  // `look` marks the bearer of one such picture: its read is recorded by `look()`.
  /** @typedef {{runId: string, basenames: Set<string>, cameras: Set<string>, looks: Looks|null, ended: boolean, idle?: boolean, look?: {mark: string}}} RunEntry */
  /** @typedef {{tool: {name: string}, cameras: Set<string>, left: number, stop: AbortController}} Looks */
  /** @type {Map<string, RunEntry>} */
  const runs = new Map();
  // A warm session's bearer: one agent process serves several runs in turn, so
  // its bearer means whichever run it is serving NOW (`current`), set when a
  // turn starts and cleared when it ends. Between turns it means only `idle`:
  // the session may start and list its tools (the read allowlist, which every
  // turn shares), and nothing else — no tool call, no camera.
  /** @type {Map<string, {current: RunEntry|null, idle: RunEntry}>} */
  const sessions = new Map();
  // Calls a run has sent and Home Assistant has not answered yet, per run rather
  // than per request: the answer may come back on this POST or on the run's own
  // event stream, and either resolves it.
  /** @type {Map<string, Map<string, {id: unknown, name: string, args: unknown, runId: string}>>} */
  const awaiting = new Map();
  let unansweredRequests = 0;
  const openUpstreams = new Set();

  function looksFor(lookAt) {
    if (lookAt.length === 0) return null;
    return { tool: toolFor(lookAt), cameras: new Set(lookAt.map((c) => c.entity_id)), left: MAX_LOOKS, stop: new AbortController() };
  }

  // One look_at_camera call. The run's own list is the permission. The picture is
  // then read through the camera door below, as every camera read is, by a bearer for
  // that one camera that lives for that one read: the agent's bearer does not open
  // the door, or it could pass the limit. It is recorded here, because only here is it
  // known whether the model got a picture. Resolves to null when `gone` says that
  // whoever asked may no longer be told.
  async function look(run, args, gone) {
    const entity = args && typeof args === 'object' ? args.entity_id : undefined;
    if (typeof entity !== 'string' || !run.looks.cameras.has(entity)) {
      log(`relay refused ${LOOK_AT_CAMERA}: run ${run.runId} was not given that camera`);
      return textAnswer('That is not one of the cameras this question may look at. They are in the description of this tool.');
    }
    if (run.looks.left <= 0) {
      log(`relay refused ${LOOK_AT_CAMERA}: run ${run.runId} is at its limit of ${MAX_LOOKS} pictures`);
      return textAnswer(`The limit of ${MAX_LOOKS} pictures for one question is reached. Answer from what you have.`);
    }
    run.looks.left -= 1;
    const token = crypto.randomBytes(32).toString('base64url');
    const read = { mark: '' };
    runs.set(token, { runId: run.runId, basenames: new Set(), cameras: new Set([entity]), looks: null, ended: false, look: read });
    let answer = null;
    try {
      const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
      answer = pictureAnswer(await takeSnapshot(entity, { url: `http://127.0.0.1:${port}`, token }, run.looks.stop.signal));
    } catch (err) {
      log(`${LOOK_AT_CAMERA}: ${err.message}`);
    } finally {
      runs.delete(token);
    }
    const left = gone();
    if (left) {
      recordCamera(run.runId, entity, ' (not delivered)');
      return null;
    }
    recordCamera(run.runId, entity, read.mark || (answer === null ? ' (no picture)' : ''));
    return answer
      || textAnswer(`No picture could be taken from ${entity}. Say that you could not see it; do not guess.`);
  }

  // The end of a run's life settles the calls it never got an answer to. A call
  // Home Assistant never answered is still something the run asked for, and
  // silence is not a record of it — the same reason a failed call is recorded
  // rather than dropped.
  //
  // It lives here, once, because it is a property of a run ENDING and not of the
  // particular way it ended: `revoke` ends one run, `close` ends the server and
  // with it every run still open. `close` used to clear the tokens and leave
  // `awaiting` untouched, so a shutdown with calls in the air erased them, and
  // the reader of the log saw silence where Home Assistant had simply not
  // answered yet. A third ending must come through here too.
  function settleUnanswered(runId) {
    const pending = awaiting.get(runId);
    awaiting.delete(runId);
    if (!pending) return;
    for (const call of pending.values()) record(describeCall(call, ' (no answer)'));
  }

  function observerFor(runId) {
    return (message) => {
      if (!message || typeof message !== 'object' || !('id' in message) || message.id === null) return;
      const pending = awaiting.get(runId);
      const call = pending && pending.get(String(message.id));
      if (!call) return;
      pending.delete(String(message.id));
      record(describeCall(call, isDryRun(call, message) ? ' (dry-run)' : (answerFailed(message) ? ' (failed)' : '')));
    };
  }

  // What is left to say of a request's calls once its run may have ended: the lines
  // for each outcome, because the calls themselves carry their whole arguments and
  // this lasts for as long as the tool runs.
  function lateLines(calls, runId) {
    return new Map(calls.map((call) => [String(call.id), {
      answered: describeCall({ ...call, runId }, ' (answered after its run ended)'),
      failed: describeCall({ ...call, runId }, ' (failed, after its run ended)'),
    }]));
  }

  // An answer nobody is left to read still says how the tool ended. While the run is
  // live its call is settled as usual; once the run has ended the call is already
  // recorded as unanswered, and this is the line that corrects it. Each call once, by
  // the first real answer to it; anything else in the body says nothing about it.
  function recordUnread(json, run, observe, late) {
    for (const message of Array.isArray(json) ? json : [json]) {
      const lines = isResponse(message) ? late.get(String(message.id)) : undefined;
      if (lines) {
        late.delete(String(message.id));
        if (run.ended) record(answerFailed(message) ? lines.failed : lines.answered);
        else observe(message);
      }
    }
  }
  const target = new URL(coreOrigin);
  const secure = target.protocol === 'https:';
  const transport = secure ? https : http;
  const tlsOptions = secure ? trust.options : {};

  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    } catch {
      deny(res, 400, 'bad request');
      return;
    }

    const auth = req.headers.authorization || '';
    // Constant-time comparison is not warranted here: the token never leaves
    // loopback, and an attacker able to time it is already inside the container.
    // A lookup rather than a comparison, because the answer is WHICH run this is,
    // not merely whether it may pass; an unknown bearer is refused as before.
    const presented = auth.startsWith('Bearer ') ? auth.slice(7) : undefined;
    const session = presented === undefined ? undefined : sessions.get(presented);
    // A session's bearer is resolved here, once per request: a request that
    // arrived during a turn keeps that turn's run even if the turn ends while it
    // is in flight, exactly like a run's own bearer.
    const entry = session ? (session.current || session.idle) : (presented === undefined ? undefined : runs.get(presented));
    if (entry === undefined) {
      // A refusal says so. Until this line the relay refused in silence, and the
      // silence arrived by the same path as "nothing happened": the run still
      // answered 200 with no tool call, the audit recorded only successful calls,
      // and a rejected bearer was indistinguishable from an engine that chose not
      // to call anything. What is logged is everything about the presented
      // credential EXCEPT the credential: whether a header came at all, whether it
      // had the `Bearer ` form, how long the presented part was, and how many runs
      // the relay currently knows. No byte of the value, and no fragment of it,
      // because a log is read by more eyes than a bearer is.
      log(`relay refused ${req.method} ${pathname}: unauthorized `
        + `(authorization header ${auth ? 'present' : 'absent'}, `
        + `bearer form ${auth.startsWith('Bearer ') ? 'yes' : 'no'}, `
        + `presented ${auth.startsWith('Bearer ') ? auth.length - 7 : 0} chars, `
        + `${runs.size} run(s) known)`);
      deny(res, 401, 'unauthorized');
      req.resume();
      return;
    }
    const { runId } = entry;
    if (entry.idle && pathname !== MCP_PATH) {
      log(`relay refused ${req.method} ${pathname}: a warm session between turns may not read the house`);
      deny(res, 401, 'between turns');
      req.resume();
      return;
    }
    if (!allowed(req.method, pathname, entry)) {
      deny(res, 404, 'not found');
      req.resume();
      return;
    }

    if (pathname === MCP_PATH && req.method === 'POST') {
      readBody(req, MAX_BODY_BYTES, (body) => {
        if (body === null) {
          deny(res, 413, 'request body too large');
          return;
        }
        // The bearer was resolved at the headers; the body may complete much later.
        // What it is judged by is what the bearer means NOW: a run that has ended,
        // or a session turn that is over, sends nothing on.
        const stale = () => entry.ended || (session !== undefined
          && (sessions.get(presented) !== session || (!entry.idle && session.current !== entry)));
        if (stale()) {
          log(`relay refused ${req.method} ${pathname}: its run ended while the request was arriving`);
          deny(res, 401, 'run ended');
          return;
        }
        const verdict = judgeClientBody(body.toString('utf8'), entry.basenames, entry.looks ? LOOK_AT_CAMERA : null);
        const { own } = verdict;
        if (own) {
          if (entry.idle) {
            log(`relay refused ${req.method} ${pathname}: a warm session between turns called a tool`);
            deny(res, 401, 'between turns');
            return;
          }
          look(entry, own.args, () => res.destroyed || stale()).then((result) => {
            if (res.destroyed) return;
            if (result === null) {
              deny(res, 401, 'run ended');
              return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: own.id, result }));
          });
          return;
        }
        if (verdict.forward === true) {
          // Before anything is recorded as sent: this one goes nowhere. Only a call of a
          // tool: the rest cannot pile up, and an agent still needs them to start.
          const callsTool = (verdict.calls || []).length > 0;
          if (callsTool && entry.idle) {
            log(`relay refused ${req.method} ${pathname}: a warm session between turns called a tool`);
            deny(res, 401, 'between turns');
            return;
          }
          if (callsTool && unansweredRequests >= maxUnansweredRequests) {
            const why = `too many requests are waiting for Home Assistant to answer (${unansweredRequests})`;
            log(`relay refused ${req.method} ${pathname}: ${why}`);
            deny(res, 503, why);
            return;
          }
          // Registered before the body goes on, so an answer cannot arrive first.
          for (const call of (verdict.calls || [])) {
            if (!call.answerable) {
              // Nothing will ever answer it, so waiting for an answer would mean
              // never recording it. Written here, where it goes on to Home
              // Assistant: the action happened, the answer could not.
              record(describeCall({ ...call, runId }, ' (no answer possible)'));
              continue;
            }
            let pending = awaiting.get(runId);
            if (!pending) { pending = new Map(); awaiting.set(runId, pending); }
            pending.set(String(call.id), { ...call, runId });
          }
          const answerable = (verdict.calls || []).filter((call) => call.answerable);
          const { lists } = verdict;
          forward(req, res, pathname, body, observerFor(runId), runId, { mayRunTool: callsTool, late: lateLines(answerable, runId), run: entry, callIds: answerable.map((call) => call.id), batch: verdict.batch, rewrite: lists && lists.length > 0 ? (text) => addTool(text, lists, entry.looks.tool) : undefined });
          return;
        }
        res.writeHead(verdict.status, verdict.type ? { 'content-type': verdict.type } : {});
        res.end(verdict.body);
      });
      return;
    }
    if (hasBody(req)) {
      deny(res, 400, `a ${req.method} request carries no body`);
      req.resume();
      return;
    }
    req.resume();
    forward(req, res, pathname, null, observerFor(runId), runId, { mayRunTool: false, late: new Map(), run: entry, callIds: [], batch: false });
  });

  // The request to Core, with the Home Assistant token in place of the relay's.
  // Only POST /api/mcp carries a body to Core: `body` is that body, already read
  // and judged, or null for a request that sends none. Nothing is streamed.
  function recordCamera(runId, entity, mark) {
    record(capBytes(`camera run=${runId}${mark}: ${entity}`, LINE_CAP));
  }

  // How Home Assistant answered a camera read. A look notes it, and records itself.
  function cameraAnswered(run, pathname, mark) {
    if (run.look) run.look.mark = mark;
    else recordCamera(run.runId, pathname.slice(CAMERA_PREFIX.length), mark);
  }

  function forward(req, res, pathname, body, observe, runId, { mayRunTool, late, run, callIds, batch, rewrite = (text) => text }) {
    // The agent left while its request was being read; nothing was sent for it.
    if (res.destroyed) return;
    // What this answer holds of the budget. The response owns it: every way an
    // answer ends, delivered, refused, broken or abandoned, closes the response, and
    // the listener is in place before anything can be read or anyone can leave.
    const share = agentAnswerHold();
    const asked = Date.now();
    let answerStream = null;
    let upstreamOpen = true;
    // Counted until an agent starts reading its answer or the request ends.
    let waiting = mayRunTool;
    if (waiting) unansweredRequests += 1;
    const stopWaiting = () => {
      if (waiting) unansweredRequests -= 1;
      waiting = false;
    };
    const headers = { authorization: `Bearer ${haToken}` };
    for (const [name, value] of Object.entries(req.headers)) {
      if (FORWARD_TO_CORE.has(name)) headers[name] = value;
    }
    if (body !== null) headers['content-length'] = String(body.length);

    const upstream = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        method: req.method,
        path: pathname,
        headers,
        ...tlsOptions,
      },
      (upRes) => {
        answerStream = upRes;
        if (pathname === MCP_PATH) observeMcpAnswer(upRes.statusCode, `${req.method} ${pathname}`);
        noteRefusal(runId, upstreamRefusal({ status: upRes.statusCode }));
        if (upRes.statusCode === 504 && callIds.length > 0) {
          upRes.resume();
          stopWaiting();
          const seconds = Math.round((Date.now() - asked) / 1000);
          const answers = callIds.map((id) => toolCutOff(id, seconds));
          log(`relay upstream: Home Assistant cut off ${answers.length} tool call(s) after ${seconds} s (504)`);
          recordUnread(answers, run, observe, late);
          if (!res.destroyed) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(batch ? answers : answers[0]));
          }
          return;
        }
        const redirected = upRes.statusCode >= 300 && upRes.statusCode < 400;
        if (CAMERA_PATH_RE.test(pathname)) {
          // A camera read is a Home Assistant action too, and it is not a tool
          // call: no name, no arguments, so it gets a line of its own rather than
          // a place in one that would have to leave them empty. A redirect is not
          // an error answer to the read — it is no answer to it, and the mark says
          // only what it means.
          const ok = upRes.statusCode >= 200 && upRes.statusCode < 300;
          cameraAnswered(run, pathname, ok ? '' : (redirected ? ' (no answer)' : ' (failed)'));
        }
        // Nobody is left to read it: what it says about the token and the camera read
        // is noted above, what it says about the tool is recorded, and the rest goes
        // nowhere. An event stream is not read for that: it has no end to wait for.
        if (res.destroyed) {
          const isJson = String(upRes.headers['content-type'] || '').startsWith('application/json');
          if (pathname === MCP_PATH && late.size > 0 && isJson) {
            // An agent's answer on the agents' budget, and not for longer than any other.
            watchStall(upRes, answerStallMs, () => upRes.destroy());
            readJsonAnswer(upRes, ({ json }) => {
              if (json !== null) recordUnread(json, run, observe, late);
            }, agentAnswerHold());
          } else {
            upRes.resume();
          }
          return;
        }
        stopWaiting();
        // A redirect is never followed: node does not follow by default, and the
        // Authorization header must not travel to another origin. Surfaced as a
        // plain error so it cannot be mistaken for an auth failure.
        if (redirected) {
          upRes.resume();
          deny(res, 502, `core returned a redirect (${upRes.statusCode}) — not followed`);
          return;
        }
        const out = {};
        for (const [name, value] of Object.entries(upRes.headers)) {
          if (FORWARD_TO_CLIENT.has(name)) out[name] = value;
        }
        // An answer that breaks must end what the agent is reading: without this it
        // waits on a response that will never finish. Before the headers it can
        // still be told why; after them, only that the answer did not complete.
        const stopped = () => {
          if (res.destroyed) return;
          log(`relay upstream: Home Assistant stopped answering ${req.method} ${pathname}`);
          if (!res.headersSent) deny(res, 502, 'Home Assistant stopped answering');
          else res.destroy();
        };
        upRes.once('error', stopped);
        const type = String(upRes.headers['content-type'] || '');
        if (pathname !== MCP_PATH || !(upRes.statusCode >= 200 && upRes.statusCode < 300)) {
          // An answer Home Assistant refused used to travel back untouched and
          // unsaid: the agent reported that its tool was unavailable, this relay's
          // log held nothing, and the audit records only calls that happened. A
          // wrong Home Assistant token therefore looked exactly like an agent that
          // never dialled — the failure that explains everything was the one fact
          // nobody could see. The wording separates it from this relay's own
          // refusal (`relay refused …`, a bearer THIS relay does not know), and
          // 401/403 are named as configuration, because that is what the person
          // running the add-on can fix. The token is never logged.
          if (!(upRes.statusCode >= 200 && upRes.statusCode < 300)) {
            const what = authFromStatus(upRes.statusCode) === 'unauthorized'
              ? refusedTokenHint(upRes.statusCode)
              : `answered ${upRes.statusCode}`;
            log(`relay upstream: Home Assistant ${what} for ${req.method} ${pathname}`);
          }
          res.writeHead(upRes.statusCode, out);
          upRes.pipe(res);
        } else if (type.startsWith('text/event-stream')) {
          // Streamed, not buffered: each allowed event goes on as soon as it is
          // complete.
          delete out['content-length'];
          res.writeHead(upRes.statusCode, out);
          upRes.setEncoding('utf8');
          // Home Assistant waits for an agent that is not reading, so what piles up
          // here is the event still being read and what the socket has not taken yet.
          // Both count as held, and neither side may stall for long while holding
          // them. A stream with nothing held may be silent for as long as a tool takes.
          let unflushed = 0;
          let charged = 0;
          let deliveryTimer = null;
          let stallTimer = null;
          const settle = () => {
            const now = sse.held() + unflushed;
            const room = share.take(now - charged);
            if (room) charged = now;
            return room;
          };
          // The deadline runs from the moment the socket is behind until it has
          // caught up: only then does `unflushed` reach zero, however busy it looks.
          const write = (chunk) => {
            const bytes = Buffer.byteLength(chunk);
            if (unflushed === 0) {
              deliveryTimer = setTimeout(() => res.destroy(), deliveryDeadlineMs);
              deliveryTimer.unref();
            }
            unflushed += bytes;
            const room = res.write(chunk, () => {
              unflushed -= bytes;
              if (unflushed === 0) clearTimeout(deliveryTimer);
              settle();
            });
            if (!room) upRes.pause();
          };
          // Paused, Home Assistant is waiting for the agent, not silent.
          const watchHeldEvent = () => {
            clearTimeout(stallTimer);
            if (sse.held() === 0 || upRes.isPaused()) return;
            stallTimer = setTimeout(() => {
              stopped();
              upRes.off('error', stopped);
              upRes.destroy();
            }, answerStallMs);
            stallTimer.unref();
          };
          const sse = createSseFilter(write, observe, rewrite);
          res.on('drain', () => {
            upRes.resume();
            watchHeldEvent();
          });
          res.once('close', () => {
            clearTimeout(deliveryTimer);
            clearTimeout(stallTimer);
            // The stream can stay open after this, and its share has gone back.
            sse.discard();
          });
          upRes.on('data', (chunk) => {
            if (res.destroyed) return;
            sse.push(chunk);
            if (settle()) {
              watchHeldEvent();
              return;
            }
            log(`relay upstream: ${answerTooLarge(`${req.method} ${pathname}`)}`);
            res.destroy();
          });
          upRes.on('end', () => {
            clearTimeout(stallTimer);
            sse.end();
            res.end();
          });
        } else if (type.startsWith('application/json')) {
          // Its share is held until the agent has the answer: a slow reader keeps the
          // bytes here. So neither side may stall for long while holding it, or one
          // connection could keep every other answer refused. No limit runs before
          // the headers: nothing is held yet, and a tool may rightly take its time.
          watchStall(upRes, answerStallMs, () => {
            stopped();
            upRes.off('error', stopped);
            upRes.destroy();
          });
          readAdmitted(upRes, share.take, (raw) => {
            if (raw === null) {
              // Not an answer that may not reach the agent, which would leave it
              // waiting for one: it gets its own refusal, like a redirect.
              const why = answerTooLarge(`${req.method} ${pathname}`);
              log(`relay upstream: ${why}`);
              share.release();
              deny(res, 502, why);
              upRes.off('error', stopped);
              upRes.destroy();
              return;
            }
            const text = raw.toString('utf8');
            const kept = rewrite(filterServerJson(text, observe));
            if (kept === '') {
              delete out['content-type'];
              delete out['content-length'];
              res.writeHead(202, out);
              res.end();
              return;
            }
            // The bytes as they came when all of it may pass: once the agent is
            // only being written to, the text and what it parsed to are not held.
            const answer = kept === text ? raw : Buffer.from(kept);
            const deadline = setTimeout(() => res.destroy(), deliveryDeadlineMs);
            deadline.unref();
            res.once('close', () => clearTimeout(deadline));
            out['content-length'] = String(answer.length);
            res.writeHead(upRes.statusCode, out);
            res.end(answer);
          });
        } else {
          // A success the agent cannot read as JSON-RPC carries nothing it may
          // see: its status passes, its body does not.
          upRes.resume();
          delete out['content-length'];
          delete out['content-type'];
          res.writeHead(upRes.statusCode, out);
          res.end();
        }
      },
    );

    // An agent that leaves has no use for the rest of an answer, so Home Assistant is
    // not kept sending it. But Home Assistant cancels a tool whose request closes,
    // wherever it has got to, and a script stopped halfway can leave a device on, so
    // a POST whose tool may still be running stays open: one with no answer yet, or
    // answered by an event stream, which can start before the tool is done. What still
    // arrives is discarded, and it counts as waiting again, because nobody will read it
    // to its end. Same tick as the request: nothing can have closed in between.
    res.once('close', () => {
      share.release();
      if (res.writableFinished || !upstreamOpen) return;
      const toolDone = answerStream !== null
        && !String(answerStream.headers['content-type'] || '').startsWith('text/event-stream');
      if (!mayRunTool || toolDone) {
        upstream.destroy();
        return;
      }
      if (answerStream !== null) answerStream.resume();
      if (!waiting) {
        waiting = true;
        unansweredRequests += 1;
      }
      const limit = setTimeout(() => upstream.destroy(), abandonedRequestMs);
      limit.unref();
      upstream.once('close', () => clearTimeout(limit));
    });

    openUpstreams.add(upstream);
    upstream.once('close', () => {
      upstreamOpen = false;
      openUpstreams.delete(upstream);
      stopWaiting();
    });
    upstream.on('error', (err) => {
      if (!res.destroyed) log(`relay upstream error: ${err.message}`);
      noteRefusal(runId, upstreamRefusal({ error: err }));
      // The read never reached Home Assistant, or its answer never came back.
      // Silence is not a record of it.
      if (CAMERA_PATH_RE.test(pathname)) cameraAnswered(run, pathname, ' (no answer)');
      if (!res.headersSent) deny(res, 502, /** @type {NodeJS.ErrnoException} */ (err).code === CERT_REFUSED ? 'core certificate refused' : 'core unreachable');
      else res.end();
    });

    if (body !== null) upstream.end(body);
    else upstream.end();
  }

  await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  }));
  server.on('error', (err) => log(`relay server error: ${err.message}`));

  // A connection reaching the relay is itself a fact worth saying, and nothing
  // else says it: every other line here is written by the request handler, which
  // runs only once a whole HTTP request has been parsed. A caller that opens a
  // socket and never completes a request therefore looked exactly like a caller
  // that never dialled at all — the silence of "nobody came" and the silence of
  // "came and did not finish" arrived by the same path. Measured 2026-09-18: an
  // agent whose MCP transport failed left this relay's log empty either way.
  //
  // One line per accepted connection: when, which local port answered, which
  // remote port dialled, and how many connections this relay has accepted since
  // it started. No byte of any credential — a connection has none yet.
  let accepted = 0;
  server.on('connection', (socket) => {
    accepted += 1;
    log(`relay accepted connection ${accepted} on 127.0.0.1:${socket.localPort} from port ${socket.remotePort}`);
  });

  // One request of the relay's OWN to Core, with the Home Assistant token: no
  // agent is behind it, so it opens no door on the loopback server. Resolves to
  // {status, json, tooLarge} (json null when the body is not JSON or is past the
  // bound); rejects when Core cannot be reached, does not answer within the
  // timeout, or stops halfway through its answer.
  function coreRequest(method, pathname, payload, readAnswer = readJsonAnswer) {
    const body = payload === undefined ? null : Buffer.from(JSON.stringify(payload));
    const headers = { authorization: `Bearer ${haToken}`, accept: 'application/json' };
    if (body !== null) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(body.length);
    }
    return new Promise((resolve, reject) => {
      const upstream = transport.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        method,
        path: pathname,
        headers,
        timeout: LOOKUP_TIMEOUT_MS,
        ...tlsOptions,
      }, (upRes) => {
        if (pathname === MCP_PATH) observeMcpAnswer(upRes.statusCode, `${method} ${pathname}`);
        upRes.on('error', reject);
        readAnswer(upRes, (answer) => resolve({ status: upRes.statusCode, ...answer }));
      });
      upstream.on('timeout', () => upstream.destroy(new Error('core did not answer in time')));
      upstream.on('error', reject);
      upstream.end(body === null ? undefined : body);
    });
  }

  // The core's own MCP conversation with Home Assistant, for one lookup or one
  // write: the tool list is asked for once, and a basename resolves to the name
  // Home Assistant publishes it under (it renames and namespaces them).
  // `request` resolves to the raw {status, json}; `callTool` to the result of an
  // answer that is one, and rejects otherwise.
  function coreTools() {
    let rpcId = 0;
    let tools = null;
    function request(method, params) {
      rpcId += 1;
      return coreRequest('POST', MCP_PATH, { jsonrpc: '2.0', id: rpcId, method, params });
    }
    async function rpc(method, params) {
      const { status, json, tooLarge } = await request(method, params);
      if (tooLarge) throw tooLargeError(answerTooLarge(method));
      if (status !== 200 || !json || json.error || !json.result) {
        throw new Error(`Home Assistant answered ${method} with ${status}`);
      }
      return json.result;
    }
    return {
      request,
      async publishedName(basename) {
        if (tools === null) {
          const listed = await rpc('tools/list', {});
          tools = Array.isArray(listed.tools) ? listed.tools : [];
        }
        const published = tools.filter((t) => t && haBasename(t.name) === basename);
        if (published.length === 0) throw new Error(`Home Assistant publishes no ${basename} tool`);
        return published[0].name;
      },
      callTool: (name, args) => rpc('tools/call', { name, arguments: args }),
    };
  }

  // The relay's own probe of the token. One at a time: a probe asked for while
  // one is in flight gets that one's answer. An answer that says nothing about
  // the token (no answer, a redirect, a 404 because the Model Context Protocol
  // Server is not set up, a 5xx) is 'unreachable' — the token could not be
  // checked, which is not the same as refused — unless an answer about the
  // token arrived while the probe was in flight, which is newer and stands.
  let probing = null;
  function probeAuth() {
    if (probing) return probing;
    const answersBefore = tokenAnswers;
    const unanswered = (why) => {
      if (tokenAnswers === answersBefore) noteMcpAuth('unreachable', why);
    };
    probing = coreRequest('POST', MCP_PATH, AUTH_PROBE)
      .then(({ status }) => {
        if (authFromStatus(status) === null) unanswered(`initialize answered ${status}`);
      }, (err) => {
        unanswered(`initialize: ${err.message}`);
      })
      .then(() => {
        probing = null;
        return mcpAuth;
      });
    return probing;
  }
  // The start asks at once rather than waiting for the first chat, then asks
  // again on a timer, so a token that stops being accepted (its user demoted,
  // the server's administrator option turned on) shows without a chat.
  //
  // The timer does not ask while the token is refused. Home Assistant counts
  // every 401 as a failed login: it writes a warning, raises a "Login attempt
  // failed" notification, and with `login_attempts_threshold` set it bans the
  // add-on's address — after which even a corrected token is refused. So a
  // refused token is asked about again only by a run or a lookup, which someone
  // asked for, or by the start that follows a change of the add-on's options.
  let probeTimer = null;
  if (authProbeEveryMs > 0) {
    probeAuth();
    probeTimer = setInterval(() => {
      if (mcpAuth !== 'unauthorized') probeAuth();
    }, authProbeEveryMs);
    probeTimer.unref();
  }

  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    // A bearer for one run, carrying what that run may do. `cameras` are the
    // entities the run may read itself, `lookAt` the ones it may look at with
    // look_at_camera ({entity_id, name, area}). Anything absent means the run may not: this is
    // the only place a bearer is created, so there is no window in which it means
    // more.
    //
    // `basenames` go through `haBasename` here — the SAME rule the wire name is
    // reduced by — so both sides of the comparison speak basenames and no name can
    // mean one thing on the way in and another on the way out. A confirmed intent
    // may legitimately carry `__` (`INTENT_RE` in security.js allows `_`), and
    // storing it verbatim would refuse every call of that run while the adapter
    // allowed it: fail-closed, silent, and impossible to see from either side.
    issue(runId, { basenames = [], cameras = [], lookAt = [] } = {}) {
      const token = crypto.randomBytes(32).toString('base64url');
      runs.set(token, {
        runId,
        basenames: new Set([...basenames].map(haBasename)),
        cameras: new Set(cameras),
        looks: looksFor(lookAt),
        ended: false,
      });
      return token;
    },
    revoke(token) {
      const entry = runs.get(token);
      if (entry === undefined) return;
      // With it goes the bearer of a look still being taken.
      for (const [t, e] of runs) if (e.runId === entry.runId) runs.delete(t);
      entry.ended = true;
      if (entry.looks) entry.looks.stop.abort();
      // A session still bound to this run is between turns from now on.
      for (const s of sessions.values()) if (s.current === entry) s.current = null;
      refusedRuns.delete(entry.runId);
      settleUnanswered(entry.runId);
    },
    // A warm session's bearer: minted unbound, with the basenames its process may
    // list (the read allowlist, and look_at_camera for `lookAt`). `bindSession` lends it one live run for one turn;
    // `unbindSession` takes it back; `revokeSession` ends it.
    issueSession({ basenames = [], lookAt = [] } = {}) {
      const token = crypto.randomBytes(32).toString('base64url');
      sessions.set(token, {
        current: null,
        idle: {
          runId: `session-${crypto.randomBytes(4).toString('hex')}`,
          basenames: new Set([...basenames].map(haBasename)),
          cameras: new Set(),
          looks: looksFor(lookAt),
          ended: false,
          idle: true,
        },
      });
      return token;
    },
    bindSession(sessionToken, runToken) {
      const s = sessions.get(sessionToken);
      const entry = runs.get(runToken);
      if (!s || !entry) return false;
      s.current = entry;
      return true;
    },
    unbindSession(sessionToken) {
      const s = sessions.get(sessionToken);
      if (s) s.current = null;
    },
    revokeSession(sessionToken) {
      sessions.delete(sessionToken);
    },
    // What the core asks Home Assistant to learn which entity a device the model
    // named is (targets.js): the live-context tool by name, and the states list.
    // Each tool call is recorded against the run, marked as a lookup.
    lookup(runId) {
      const ha = coreTools();
      async function callLive(args) {
        const call = { name: await ha.publishedName(LIVE_CONTEXT), args, runId };
        let result;
        try {
          result = await ha.callTool(call.name, args);
        } catch (err) {
          record(describeCall(call, err.tooLarge ? ' (lookup, answer too large)' : ' (lookup, failed)'));
          throw err;
        }
        const text = toolText(result);
        let answer;
        try { answer = JSON.parse(text); } catch { answer = null; }
        // Home Assistant before 2026.10 answered {success: true, result}; from
        // 2026.10 it answers {result} and marks a miss with isError alone. A
        // result is read unless one of the two says it failed.
        const ok = result.isError !== true && answer !== null && typeof answer === 'object'
          && typeof answer.result === 'string' && answer.success !== false;
        record(describeCall(call, ok ? ' (lookup)' : ' (lookup, no match)'));
        return { ok, text: ok ? answer.result : '' };
      }
      return {
        memoryHold: rememberedAnswerHold,
        live: (name) => callLive({ name }),
        liveDomain: (domain) => callLive({ domain }),
        // Which entities Home Assistant exposes to its assistant, exactly (exposure.js).
        // Recorded like every lookup; rejects when the list cannot be read.
        async exposed() {
          const call = { name: 'homeassistant/expose_entity/list', args: {}, runId };
          try {
            const ids = await readExposed({ token: supervisorToken });
            record(describeCall(call, ' (lookup)'));
            return ids;
          } catch (err) {
            record(describeCall(call, ' (lookup, failed)'));
            throw err;
          }
        },
        // The registry aliases of these entities, read with the Home Assistant token
        // (registry.js). Recorded like every lookup; rejects when they cannot be read.
        async aliases(entityIds) {
          const call = { name: 'config/entity_registry/get_entries', args: {}, runId };
          try {
            const aliases = await readAliases({ url: coreWebSocketUrl(coreOrigin), token: haToken, entityIds, tls: tlsOptions });
            record(describeCall(call, ' (lookup)'));
            return aliases;
          } catch (err) {
            record(describeCall(call, ' (lookup, failed)'));
            throw err;
          }
        },
        async states() {
          const { status, json, tooLarge, why } = await coreRequest('GET', '/api/states', undefined, readStatesAnswer);
          if (status !== 200) throw new Error(`Home Assistant answered the states list with ${status}`);
          if (tooLarge) throw tooLargeError(why());
          if (json === null) throw new Error("Home Assistant's states list is not a list");
          return json;
        },
      };
    },
    // How the core carries out one confirmed action itself (execute.js): the
    // published tool for `basename`, called with `args`, and Home Assistant's own
    // answer read once — {ok: true}, or {ok: false, error} saying why. Each call
    // is recorded against the run like any other: `(failed)` when Home Assistant
    // answered with a failure, `(no answer)` when it did not answer at all.
    act(runId) {
      const ha = coreTools();
      return async function call(basename, args) {
        let name;
        try {
          name = await ha.publishedName(basename);
        } catch (err) {
          return { ok: false, error: err.message };
        }
        const recorded = { name, args, runId };
        let answered;
        try {
          answered = await ha.request('tools/call', { name, arguments: args });
        } catch (err) {
          record(describeCall(recorded, ' (no answer)'));
          return { ok: false, error: `Home Assistant did not answer: ${err.message}` };
        }
        // Too large says nothing about the action: it went out, its answer went unread.
        const error = answered.tooLarge ? answerTooLarge('tools/call') : actionError(answered);
        const mark = answered.tooLarge ? ' (answer too large)' : (error === null ? '' : ' (failed)');
        record(describeCall(recorded, mark));
        return error === null ? { ok: true } : { ok: false, error };
      };
    },
    // How a confirmed write watches the devices it acts on more than once
    // (execute.js): the states of these entities as Home Assistant changes them,
    // read with the Home Assistant token (state-stream.js). Recorded like every
    // lookup; rejects when the stream cannot be opened.
    watchStates(runId) {
      return async function watch(entityIds, { timeoutMs } = {}) {
        const call = { name: 'subscribe_entities', args: { entity_ids: entityIds }, runId };
        try {
          const stream = await openStream({
            url: coreWebSocketUrl(coreOrigin), token: haToken, entityIds, tls: tlsOptions, timeoutMs,
          });
          record(describeCall(call, ' (lookup)'));
          return stream;
        } catch (err) {
          record(describeCall(call, ' (lookup, failed)'));
          throw err;
        }
      };
    },
    // Whether Home Assistant accepts the token on the MCP path (see mcpAuth).
    mcpAuth: () => mcpAuth,
    // Whether a process that connected in the current state may be trusted (MCP_AUTH_USABLE).
    mcpUsable: () => mcpAuth === null || MCP_AUTH_USABLE[mcpAuth] === true,
    // The refusal this run's own requests met (upstreamRefusal), or null: what a
    // run is told when its token, or Home Assistant's certificate, was the reason
    // it could not read the house.
    refusal: (runId) => refusedRuns.get(runId) ?? null,
    probeAuth,
    close() {
      if (probeTimer) clearInterval(probeTimer);
      // Every run still open ends here, so its calls are settled before the
      // tokens go. The keys are copied because settling deletes as it goes.
      for (const runId of [...awaiting.keys()]) settleUnanswered(runId);
      for (const entry of runs.values()) if (entry.looks) entry.looks.stop.abort();
      runs.clear();
      sessions.clear();
      refusedRuns.clear();
      server.close();
      server.closeAllConnections();
      // Nothing outlives the relay: left open they would hold the process up. Home
      // Assistant cancels any tool still running on one of these, and says nothing.
      if (openUpstreams.size > 0) log(`relay closing: ${openUpstreams.size} requests to Home Assistant still open are closed, which cancels any tool still running on them`);
      for (const upstream of openUpstreams) upstream.destroy();
    },
  };
}

// The states `mcpAuth` can take once something has answered, and whether a
// process holding a connection made in that state may be trusted: 'ok' is the
// only one that says Home Assistant accepts the token. (null, before anything
// has answered, is not a state of the connection and is treated as usable.)
const MCP_AUTH_USABLE = Object.freeze({ ok: true, unauthorized: false, unreachable: false });

// What the answers to agents and the core's own answers hold of their budgets now, in
// bytes: the one statement of it, for anything that has to wait on it.
const answersHeld = () => ({ agents: agentAnswerHold.held(), own: ownAnswerHold.held() });

module.exports = { startCoreRelay, upstreamRefusal, refusedTokenHint, allowed, answersHeld, CAMERA_PATH_RE, MCP_PATH, MCP_AUTH_USABLE };
