'use strict';

// The states of a few entities as Home Assistant changes them: one
// `subscribe_entities` subscription over the WebSocket API, held open while a
// confirmed write runs (execute.js).
//
// The subscription answers with the entities' current states, then sends one
// event for every state_changed of them: a change of state, of an attribute,
// or of the last-updated time. A write of the same state and attributes fires
// no state_changed, and the event that does report it (state_reported) is open
// to administrators only, so an unchanged state is never seen here. Each
// entity's state carries a version that every event about it advances, so a
// caller can tell a change that came after a moment from one that came before.
//
// Opening rejects when the stream cannot be read: no token, the connection fails
// or stalls, the token or the command is refused. A stream that ends later says
// why (`failure`), and every wait on it ends.

const { WebSocket } = require('ws');
const { READ_TIMEOUT_MS, MAX_ANSWER_BYTES } = require('./ha-ws');

const SUBSCRIPTION_ID = 1;

/**
 * @typedef {object} StateStream
 * @property {(entityId: string) => {version: number, state: string|undefined}} get
 *   the entity's state now (undefined when Home Assistant shows none) and how
 *   many events about it have arrived since the stream opened
 * @property {(entityId: string, test: (now: {version: number, state: string|undefined}) => boolean, atMs: number) => Promise<boolean>} until
 *   resolves true as soon as `test` holds for the entity's state, false once
 *   Date.now() has reached `atMs` (ms since the epoch), never before it, or when
 *   the stream ends first
 * @property {() => string|null} failure why the stream ended, or null while it runs
 * @property {() => void} close
 */

/**
 * @param {{ url: string, token?: string, entityIds: string[], tls?: object, timeoutMs?: number, maxBytes?: number }} opts
 * @returns {Promise<StateStream>}
 */
function openStateStream({
  url, token, entityIds, tls = {}, timeoutMs = READ_TIMEOUT_MS, maxBytes = MAX_ANSWER_BYTES,
}) {
  return new Promise((resolve, reject) => {
    if (!token) { reject(new Error('no Home Assistant token to watch states with')); return; }
    const asked = new Set(entityIds);
    /** @type {Map<string, {version: number, state: string|undefined}>} */
    const states = new Map();
    /** @type {Set<() => void>} */
    const waiters = new Set();
    /** @type {string|null} */
    let failure = null;
    let open = false;
    const ws = new WebSocket(url, { maxPayload: maxBytes, handshakeTimeout: timeoutMs, ...tls });
    const openTimer = setTimeout(() => end(new Error('Home Assistant did not start the state stream in time')), timeoutMs);

    function end(err) {
      if (failure !== null) return;
      failure = err.message;
      clearTimeout(openTimer);
      ws.removeAllListeners();
      ws.on('error', () => {});
      ws.terminate();
      for (const wake of [...waiters]) wake();
      if (!open) reject(err);
    }

    const get = (id) => states.get(id) || { version: 0, state: undefined };
    function changed(id, state) {
      if (!asked.has(id)) return;
      states.set(id, { version: get(id).version + 1, state });
      for (const wake of [...waiters]) wake();
    }

    /** @type {StateStream} */
    const stream = {
      get,
      until(id, test, atMs) {
        return new Promise((done) => {
          let timer = null;
          const finish = (value) => {
            waiters.delete(check);
            if (timer !== null) clearTimeout(timer);
            done(value);
          };
          function check() {
            if (test(get(id))) finish(true);
            else if (failure !== null) finish(false);
          }
          // A timer can fire a little before Date.now() reaches the time it was
          // set for, so it is set again until that time has come: a caller that
          // compares the clock with atMs after the wait sees it passed.
          function expire() {
            const left = atMs - Date.now();
            if (left > 0) timer = setTimeout(expire, left);
            else finish(false);
          }
          waiters.add(check);
          check();
          if (waiters.has(check)) expire();
        });
      },
      failure: () => failure,
      close: () => end(new Error('the state stream was closed')),
    };

    // The cause's code goes with it, as in ha-ws.js: a refused certificate is told apart from a network failure.
    ws.on('error', (err) => {
      const { code } = /** @type {NodeJS.ErrnoException} */ (err);
      end(Object.assign(new Error(`the state stream could not be read: ${err.message}`, { cause: err }), code ? { code } : {}));
    });
    ws.on('close', () => end(new Error('Home Assistant closed the state stream')));
    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString('utf8')); } catch { end(new Error('Home Assistant sent a message that is not JSON')); return; }
      if (!msg || typeof msg !== 'object') { end(new Error('Home Assistant sent an unreadable message')); return; }
      if (msg.type === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth', access_token: token }));
      } else if (msg.type === 'auth_ok') {
        ws.send(JSON.stringify({ id: SUBSCRIPTION_ID, type: 'subscribe_entities', entity_ids: [...asked] }));
      } else if (msg.type === 'auth_invalid') {
        end(new Error('Home Assistant did not accept the Home Assistant token'));
      } else if (msg.type === 'result' && msg.id === SUBSCRIPTION_ID && msg.success !== true) {
        end(new Error(`Home Assistant refused the state stream${msg.error && msg.error.code ? ` (${msg.error.code})` : ''}`));
      } else if (msg.type === 'event' && msg.id === SUBSCRIPTION_ID && msg.event && typeof msg.event === 'object') {
        read(msg.event);
      }
    });

    // One event of the subscription (websocket_api/messages.py `_state_diff_event`):
    // `a` entities with their whole state, `c` changes as additions under `+`,
    // `r` entities that are gone. The first event is the current states.
    function read(event) {
      const { a: added, c: changes, r: removed } = event;
      if (!open) {
        if (added && typeof added === 'object') {
          for (const [id, s] of Object.entries(added)) {
            if (asked.has(id)) states.set(id, { version: 0, state: s && typeof s.s === 'string' ? s.s : undefined });
          }
        }
        open = true;
        clearTimeout(openTimer);
        resolve(stream);
        return;
      }
      if (added && typeof added === 'object') {
        for (const [id, s] of Object.entries(added)) changed(id, s && typeof s.s === 'string' ? s.s : undefined);
      }
      if (changes && typeof changes === 'object') {
        for (const [id, diff] of Object.entries(changes)) {
          const plus = diff && diff['+'];
          changed(id, plus && typeof plus.s === 'string' ? plus.s : get(id).state);
        }
      }
      if (Array.isArray(removed)) for (const id of removed) changed(id, undefined);
    }
  });
}

module.exports = { openStateStream };
