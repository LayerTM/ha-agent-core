'use strict';

// A confirmed write, carried out by the core itself. The confirmed intents
// already name the tool, the entity and the data, so nothing is left to
// interpret and no agent runs: every intent on every target is one call of the
// Home Assistant tool of that name, with the entity id as `name` (Home
// Assistant matches an exact entity id there), in order, every one attempted
// whatever the one before it answered. What is reported for each action is Home
// Assistant's own answer to it (core-relay.js `act`).
//
// Home Assistant's answer is not the action's effect. An intent tool waits for
// its service call for 0.2 s and then answers, while the call goes on in the
// background (helpers/intent.py `_run_then_background`), so two calls on one
// device can reach it in either order. An action on a device that a later
// action of the same write acts on again is therefore held to its effect: the
// later action is sent once Home Assistant shows the earlier one's effect on
// that device, or once EFFECT_WAIT_MS has passed since it was sent, whichever
// is first. An effect not seen in that time is reported, on the earlier
// action, as not observed and never as done, and the later action still runs:
// the earlier call is already in Home Assistant, so stopping would cancel
// nothing and would only drop the step the person asked for last. Actions on
// devices no later action touches are neither held nor watched.

const { oneLine, wholeCharEnd } = require('./security');

// One action's error as the answer carries it: one line, bounded, because it is
// Home Assistant's text.
const ERROR_MAX_CHARS = 300;

// How long after an action is sent its effect may take to show before the next
// action on the same device goes anyway. A ceiling, not a cost: the wait ends
// at the first state event that shows the effect. Home Assistant puts no limit
// of its own on the call that runs on in the background; this one keeps the
// four holds a write of five steps can need inside the default request budget
// (run.js TIMEOUT_MS), and the request deadline cuts it shorter when it must.
const EFFECT_WAIT_MS = 10000;

// The states an intent leaves its target in, where Home Assistant says which
// they are (components/intent OnOffIntentHandler): HassTurnOn and HassTurnOff
// open and close a cover or a valve, lock and unlock a lock, and turn the
// domains whose state is on/off on and off. A state in motion counts: it shows
// the device took the command. Any other intent or domain: null, and its effect
// is any change of the target's state after it was sent.
const ON_OFF_DOMAINS = new Set(['light', 'switch', 'fan', 'input_boolean', 'siren', 'humidifier', 'automation', 'remote']);
function expectedStates(intent, entityId) {
  if (intent !== 'HassTurnOn' && intent !== 'HassTurnOff') return null;
  const on = intent === 'HassTurnOn';
  const domain = entityId.slice(0, entityId.indexOf('.'));
  if (domain === 'cover' || domain === 'valve') return on ? ['open', 'opening'] : ['closed', 'closing'];
  if (domain === 'lock') return on ? ['locked', 'locking'] : ['unlocked', 'unlocking'];
  if (ON_OFF_DOMAINS.has(domain)) return [on ? 'on' : 'off'];
  return null;
}

const bounded = (text) => {
  const line = oneLine(String(text));
  return line.slice(0, wholeCharEnd(line, ERROR_MAX_CHARS));
};

/**
 * @param {Array<{intent: string, targets: string[], data: object}>} intents
 *   validated by security.js `validateIntents`: every target an entity id
 * @param {(basename: string, args: object) => Promise<{ok: boolean, error?: string}>} call
 * @param {{
 *   deadline?: number,
 *   observe?: ((entityIds: string[], opts?: {timeoutMs?: number}) => Promise<import('./state-stream').StateStream>) | null,
 *   effectWaitMs?: number,
 * }} [opts] `deadline`: the time (ms since the epoch) after which no further
 *   call is started; an action not started is a failure. `observe`: opens the
 *   state stream of the given entities (core-relay.js `watchStates`); without
 *   it an action that would be held is reported as not observed.
 * @returns {Promise<Array<{intent: string, target: string, ok: boolean, error?: string}>>}
 */
async function execute(intents, call, { deadline = Infinity, observe = null, effectWaitMs = EFFECT_WAIT_MS } = {}) {
  const steps = intents.flatMap(({ intent, targets, data }) => targets.map((target) => ({ intent, target, data })));
  // How many actions are still to come on each target: an action is held to
  // its effect only while one is.
  const toCome = new Map();
  for (const { target } of steps) toCome.set(target, (toCome.get(target) || 0) + 1);
  const watched = [...toCome].filter(([, n]) => n > 1).map(([target]) => target);

  let stream = null;
  let unwatchable = null;
  if (watched.length > 0) {
    if (!observe) {
      unwatchable = "nothing here reads Home Assistant's states";
    } else {
      try {
        stream = await observe(watched, { timeoutMs: Math.max(1, Math.min(EFFECT_WAIT_MS, deadline - Date.now())) });
      } catch (err) {
        unwatchable = err && err.message ? err.message : String(err);
      }
    }
  }

  // The earlier action on each target that the next one on it waits for.
  /** @type {Map<string, {action: {ok: boolean, error?: string}, sentAt: number, before: {version: number, state: string|undefined}, expected: string[]|null}>} */
  const held = new Map();
  const notObserved = (action, why) => Object.assign(action, {
    ok: false, error: bounded(`not observed: Home Assistant accepted it, but ${why}`),
  });

  async function waitForEffect(target) {
    const earlier = held.get(target);
    held.delete(target);
    if (!stream) { notObserved(earlier.action, `its state could not be watched: ${unwatchable}`); return; }
    const { before, expected, sentAt } = earlier;
    // A state the target already showed when the action went out fires no
    // event: nothing would ever be seen, so the effect is what it shows.
    if (expected && expected.includes(before.state)) return;
    const effectBy = sentAt + effectWaitMs;
    const seen = await stream.until(target, (now) => now.version > before.version
      && (expected ? expected.includes(now.state) : now.state !== undefined), Math.min(effectBy, deadline));
    if (seen) return;
    const ended = stream.failure();
    if (ended !== null) notObserved(earlier.action, `its state could not be watched: ${ended}`);
    else if (deadline < effectBy) notObserved(earlier.action, `${target} did not show the change before the request ran out of time`);
    else notObserved(earlier.action, `${target} did not show the change within ${effectWaitMs / 1000} s`);
  }

  const actions = [];
  try {
    for (const { intent, target, data } of steps) {
      toCome.set(target, toCome.get(target) - 1);
      // eslint-disable-next-line no-await-in-loop -- the earlier action on this device goes first
      if (held.has(target)) await waitForEffect(target);
      let outcome;
      const before = stream ? stream.get(target) : { version: 0, state: undefined };
      const sentAt = Date.now();
      if (sentAt >= deadline) {
        outcome = { ok: false, error: 'not attempted: the request ran out of time' };
      } else {
        try {
          // eslint-disable-next-line no-await-in-loop -- one action at a time, in order
          outcome = await call(intent, { ...data, name: target });
        } catch (err) {
          outcome = { ok: false, error: err && err.message ? err.message : String(err) };
        }
      }
      const action = outcome.ok === true
        ? { intent, target, ok: true }
        : { intent, target, ok: false, error: bounded(outcome.error || 'failed') };
      actions.push(action);
      // Refused or not sent: the device will not change, so nothing waits for it.
      if (action.ok && toCome.get(target) > 0) {
        held.set(target, { action, sentAt, before, expected: expectedStates(intent, target) });
      }
    }
  } finally {
    if (stream) stream.close();
  }
  return actions;
}

module.exports = { execute, EFFECT_WAIT_MS };
