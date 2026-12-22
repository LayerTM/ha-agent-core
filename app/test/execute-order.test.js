'use strict';

// Steps of one confirmed write that act on the same device, carried out through
// the real relay against a stand-in for Home Assistant that behaves like it: an
// intent tool answers after 0.2 s while the service call goes on in the
// background, and a device applies each command when it reaches it, which is
// not always in the order the commands were sent. The order a person asked for
// is the order the device ends up in only if a step waits for the effect of the
// step before it on the same device.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocketServer } = require('ws');

const { startCoreRelay } = require('../server/prompt/core-relay');
const { execute } = require('../server/prompt/execute');
const { openStateStream } = require('../server/prompt/state-stream');

const HA_TOKEN = 'ha-llat-execute-order-0123456789';
// How long Home Assistant's intent tool waits for the service call before it
// answers anyway (helpers/intent.py `service_timeout`).
const INTENT_ANSWER_MS = 200;
const DONE = { response_type: 'action_done', data: { targets: [], success: [], failed: [] } };

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// The bound a test sets when it shows a step is NOT held to it, and the time the
// whole write must take less than to show that: far apart, so a slow machine
// cannot make a step that was not held look held.
const BOUND_MS = 10000;
const WELL_BEFORE_BOUND_MS = BOUND_MS / 2;

/**
 * A house: `states` is what Home Assistant shows; `reachesDeviceAfterMs(intent,
 * id)` is how long a command takes to reach the device and be applied, or null
 * for a device that never applies it. `history` is what happened, in order:
 * `call <intent> <id>` when Home Assistant received a call, `apply <id> <state>`
 * when the device applied one.
 */
async function withHouse({ states, reachesDeviceAfterMs, wsToken = HA_TOKEN, dropStreamOnCall = false }, fn) {
  const history = [];
  const streams = [];
  let wsConnections = 0;
  let wsOpenedAfterCalls = null;
  const timers = new Set();
  const later = (ms, f) => { const t = setTimeout(() => { timers.delete(t); f(); }, ms); timers.add(t); };

  function emit(id, additions) {
    for (const s of streams) {
      if (s.ids.includes(id)) s.send({ id: s.subId, type: 'event', event: { c: { [id]: { '+': { ...additions, lu: Date.now() / 1000 } } } } });
    }
  }
  function apply(id, intent, args) {
    if (intent !== 'HassTurnOn' && intent !== 'HassTurnOff') {
      // An attribute changes, the state does not.
      const [[attribute, value]] = Object.entries(args).filter(([k]) => k !== 'name');
      history.push(`apply ${id} ${attribute} ${value}`);
      emit(id, { a: { [attribute]: value } });
      return;
    }
    const state = intent === 'HassTurnOn' ? 'on' : 'off';
    history.push(`apply ${id} ${state}`);
    if (states[id] === state) return; // Home Assistant fires no state_changed for an unchanged state
    states[id] = state;
    emit(id, { s: state });
  }

  const core = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const reply = (result) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
      };
      if (message.method === 'tools/list') {
        reply({ tools: [{ name: 'HassTurnOn' }, { name: 'HassTurnOff' }, { name: 'HassLightSet' }, { name: 'HassSetVolume' }] });
        return;
      }
      const { name, arguments: args } = message.params;
      history.push(`call ${name} ${args.name}`);
      const after = reachesDeviceAfterMs(name, args.name);
      if (after !== null) later(after, () => apply(args.name, name, args));
      if (dropStreamOnCall) for (const c of wss.clients) c.terminate();
      later(INTENT_ANSWER_MS, () => reply({ content: [{ type: 'text', text: JSON.stringify(DONE) }] }));
    });
  });
  const wss = new WebSocketServer({ server: core, path: '/api/websocket' });
  wss.on('connection', (ws) => {
    wsConnections += 1;
    if (wsOpenedAfterCalls === null) wsOpenedAfterCalls = history.filter((h) => h.startsWith('call ')).length;
    const send = (o) => ws.send(JSON.stringify(o));
    ws.on('message', (data) => {
      const m = JSON.parse(data.toString('utf8'));
      if (m.type === 'auth') {
        send({ type: m.access_token === wsToken ? 'auth_ok' : 'auth_invalid' });
      } else if (m.type === 'subscribe_entities') {
        streams.push({ ids: m.entity_ids, subId: m.id, send });
        send({ id: m.id, type: 'result', success: true, result: null });
        const initial = Object.fromEntries(m.entity_ids.filter((id) => id in states).map((id) => [id, { s: states[id], a: {}, c: 'ctx', lc: 0 }]));
        send({ id: m.id, type: 'event', event: { a: initial } });
      }
    });
    send({ type: 'auth_required' });
  });
  await new Promise((r) => { core.listen(0, '127.0.0.1', r); });
  const lines = [];
  const relay = await startCoreRelay({
    coreOrigin: `http://127.0.0.1:${core.address().port}`, haToken: HA_TOKEN, record: (line) => lines.push(line),
  });
  try {
    return await fn({
      act: relay.act('run-o1'), watch: relay.watchStates('run-o1'), history, states, lines, wsConnections: () => wsConnections,
      wsOpenedAfterCalls: () => wsOpenedAfterCalls,
    });
  } finally {
    for (const t of timers) clearTimeout(t);
    relay.close();
    for (const c of wss.clients) c.terminate();
    wss.close();
    core.closeAllConnections();
    core.close();
  }
}

const ON_THEN_OFF = (ids) => [
  { intent: 'HassTurnOn', targets: ids, data: {} },
  { intent: 'HassTurnOff', targets: ids, data: {} },
];

test('"on, then off" on one light ends off, though the device takes longer to apply on than off', async () => {
  // The order from #126: the "on" needs a retry before it reaches the light, the
  // "off" is applied at once. Sent 0.2 s apart, the light ends on.
  const reach = (intent) => (intent === 'HassTurnOn' ? 600 : 50);
  await withHouse({ states: { 'light.porch': 'off' }, reachesDeviceAfterMs: reach }, async ({ act, watch, history, states }) => {
    const actions = await execute(ON_THEN_OFF(['light.porch']), act, { observe: watch });
    assert.deepEqual(actions, [
      { intent: 'HassTurnOn', target: 'light.porch', ok: true },
      { intent: 'HassTurnOff', target: 'light.porch', ok: true },
    ]);
    await sleep(150); // the "off" reaches the light 50 ms after it was sent
    assert.deepEqual(history, [
      'call HassTurnOn light.porch',
      'apply light.porch on',
      'call HassTurnOff light.porch',
      'apply light.porch off',
    ]);
    assert.equal(states['light.porch'], 'off');
  });
});

test('several lights: each light\'s second step waits for that light, and all end off', async () => {
  const reach = (intent, id) => (intent === 'HassTurnOn' ? { 'light.a': 500, 'light.b': 300 }[id] : 30);
  await withHouse({ states: { 'light.a': 'off', 'light.b': 'off' }, reachesDeviceAfterMs: reach }, async ({ act, watch, history, states }) => {
    const actions = await execute(ON_THEN_OFF(['light.a', 'light.b']), act, { observe: watch });
    assert.deepEqual(actions.map((a) => a.ok), [true, true, true, true]);
    await sleep(120);
    for (const id of ['light.a', 'light.b']) {
      assert.ok(history.indexOf(`apply ${id} on`) < history.indexOf(`call HassTurnOff ${id}`), `${id}: off sent only after on was applied: ${history}`);
    }
    assert.deepEqual(states, { 'light.a': 'off', 'light.b': 'off' });
  });
});

test('steps on different devices are not held, and no state stream is opened for them', async () => {
  const reach = () => 2000;
  await withHouse({ states: { 'light.a': 'off', 'switch.b': 'on' }, reachesDeviceAfterMs: reach }, async ({ act, watch, history, wsConnections, lines }) => {
    const actions = await execute([
      { intent: 'HassTurnOn', targets: ['light.a'], data: {} },
      { intent: 'HassTurnOff', targets: ['switch.b'], data: {} },
    ], act, { observe: watch });
    assert.deepEqual(actions.map((a) => a.ok), [true, true]);
    assert.deepEqual(history, ['call HassTurnOn light.a', 'call HassTurnOff switch.b'], 'both sent before either device applied anything');
    assert.equal(wsConnections(), 0);
    assert.deepEqual(lines, ['HassTurnOn run=run-o1: {"name":"light.a"}', 'HassTurnOff run=run-o1: {"name":"switch.b"}']);
  });
});

test('a step on another device in between is not held by the device that is waited for', async () => {
  const reach = (intent, id) => (id === 'light.a' && intent === 'HassTurnOn' ? 700 : 20);
  await withHouse({ states: { 'light.a': 'off', 'switch.b': 'off' }, reachesDeviceAfterMs: reach }, async ({ act, watch, history }) => {
    const actions = await execute([
      { intent: 'HassTurnOn', targets: ['light.a'], data: {} },
      { intent: 'HassTurnOn', targets: ['switch.b'], data: {} },
      { intent: 'HassTurnOff', targets: ['light.a'], data: {} },
    ], act, { observe: watch });
    assert.deepEqual(actions.map((a) => a.ok), [true, true, true]);
    assert.ok(history.indexOf('call HassTurnOn switch.b') < history.indexOf('apply light.a on'), `switch.b was not held: ${history}`);
    assert.ok(history.indexOf('apply light.a on') < history.indexOf('call HassTurnOff light.a'), `light.a off waited for on: ${history}`);
  });
});

test('an effect not seen within the bound is reported as not observed, and the next step still runs', async () => {
  const reach = (intent) => (intent === 'HassTurnOn' ? null : 20); // the light never takes the "on"
  await withHouse({ states: { 'light.porch': 'off' }, reachesDeviceAfterMs: reach }, async ({ act, watch, history }) => {
    const actions = await execute(ON_THEN_OFF(['light.porch']), act, { observe: watch, effectWaitMs: 400 });
    assert.equal(actions[0].ok, false);
    assert.equal(actions[0].error, 'not observed: Home Assistant accepted it, but light.porch did not show the change within 0.4 s');
    assert.deepEqual(actions[1], { intent: 'HassTurnOff', target: 'light.porch', ok: true });
    assert.deepEqual(history.filter((h) => h.startsWith('call ')), ['call HassTurnOn light.porch', 'call HassTurnOff light.porch']);
  });
});

test('the wait ends at the request deadline, not after it', async () => {
  const reach = (intent) => (intent === 'HassTurnOn' ? null : 20);
  await withHouse({ states: { 'light.porch': 'off' }, reachesDeviceAfterMs: reach }, async ({ act, watch }) => {
    const started = Date.now();
    // The deadline leaves the first step time to be sent even on a slow machine,
    // and comes long before the 10 s bound.
    const actions = await execute(ON_THEN_OFF(['light.porch']), act, { observe: watch, deadline: started + 1500 });
    assert.ok(Date.now() - started < WELL_BEFORE_BOUND_MS, 'the 10 s bound was cut by the deadline');
    assert.equal(actions[0].error, 'not observed: Home Assistant accepted it, but light.porch did not show the change before the request ran out of time');
    assert.deepEqual(actions[1], { intent: 'HassTurnOff', target: 'light.porch', ok: false, error: 'not attempted: the request ran out of time' });
  });
});

test('a step that sets the state its device already shows is not held for an event that cannot come', async () => {
  const reach = () => 20;
  await withHouse({ states: { 'light.porch': 'on' }, reachesDeviceAfterMs: reach }, async ({ act, watch }) => {
    const started = Date.now();
    const actions = await execute(ON_THEN_OFF(['light.porch']), act, { observe: watch, effectWaitMs: BOUND_MS });
    assert.deepEqual(actions.map((a) => a.ok), [true, true]);
    assert.ok(Date.now() - started < WELL_BEFORE_BOUND_MS, 'not held to the bound');
  });
});

test('a state stream Home Assistant refuses leaves the earlier step not observed, and the next step still runs', async () => {
  const reach = () => 20;
  await withHouse({ states: { 'light.porch': 'off' }, reachesDeviceAfterMs: reach, wsToken: 'another-token' }, async ({ act, watch, lines }) => {
    const actions = await execute(ON_THEN_OFF(['light.porch']), act, { observe: watch });
    assert.deepEqual(actions[0], {
      intent: 'HassTurnOn', target: 'light.porch', ok: false,
      error: "not observed: Home Assistant accepted it, but its state could not be watched: Home Assistant did not accept the Home Assistant token",
    });
    assert.deepEqual(actions[1], { intent: 'HassTurnOff', target: 'light.porch', ok: true });
    assert.equal(lines[0], 'subscribe_entities run=run-o1 (lookup, failed): {"entity_ids":["light.porch"]}');
  });
});

test('a step Home Assistant refused is not waited for', async () => {
  // Refused: the device will not change, so there is nothing to wait for.
  await withHouse({ states: { 'light.porch': 'off' }, reachesDeviceAfterMs: () => null }, async ({ act, watch }) => {
    const refusing = async (intent, args) => (intent === 'HassTurnOn' ? { ok: false, error: 'refused' } : act(intent, args));
    const started = Date.now();
    const actions = await execute(ON_THEN_OFF(['light.porch']), refusing, { observe: watch, effectWaitMs: BOUND_MS });
    assert.deepEqual(actions, [
      { intent: 'HassTurnOn', target: 'light.porch', ok: false, error: 'refused' },
      { intent: 'HassTurnOff', target: 'light.porch', ok: true },
    ]);
    assert.ok(Date.now() - started < WELL_BEFORE_BOUND_MS);
  });
});

test('an intent whose resulting state is not known is neither held nor failed, though its device does not change', async () => {
  // "Turn on the TV and set the volume to 20" with the TV already on: the turn-on
  // changes nothing, so Home Assistant fires no state event for it.
  const reach = () => 20;
  await withHouse({ states: { 'media_player.tv': 'on' }, reachesDeviceAfterMs: reach }, async ({ act, watch, history, wsConnections }) => {
    const started = Date.now();
    const actions = await execute([
      { intent: 'HassTurnOn', targets: ['media_player.tv'], data: {} },
      { intent: 'HassSetVolume', targets: ['media_player.tv'], data: { volume_level: 20 } },
    ], act, { observe: watch, effectWaitMs: BOUND_MS });
    assert.deepEqual(actions, [
      { intent: 'HassTurnOn', target: 'media_player.tv', ok: true },
      { intent: 'HassSetVolume', target: 'media_player.tv', ok: true },
    ]);
    assert.ok(Date.now() - started < WELL_BEFORE_BOUND_MS, 'not held to the bound');
    assert.deepEqual(history.filter((h) => h.startsWith('call ')), ['call HassTurnOn media_player.tv', 'call HassSetVolume media_player.tv']);
    assert.equal(wsConnections(), 0, 'nothing is watched for a step that is not held');
  });
});

test('a step whose effect is not known is not held before a step whose effect is', async () => {
  // The brightness lands long after the write has answered, even on a slow machine.
  const reach = (intent) => (intent === 'HassLightSet' ? WELL_BEFORE_BOUND_MS : 20);
  await withHouse({ states: { 'light.desk': 'on' }, reachesDeviceAfterMs: reach }, async ({ act, watch, history }) => {
    const actions = await execute([
      { intent: 'HassLightSet', targets: ['light.desk'], data: { brightness: 40 } },
      { intent: 'HassTurnOff', targets: ['light.desk'], data: {} },
    ], act, { observe: watch, effectWaitMs: BOUND_MS });
    assert.deepEqual(actions.map((a) => a.ok), [true, true]);
    assert.deepEqual(history, ['call HassLightSet light.desk', 'call HassTurnOff light.desk', 'apply light.desk off']);
  });
});

test('the state stream is opened at the first step that is held, not before the first step', async () => {
  const reach = () => 20;
  await withHouse({ states: { 'switch.b': 'off', 'light.a': 'off' }, reachesDeviceAfterMs: reach }, async ({ act, watch, wsOpenedAfterCalls }) => {
    const actions = await execute([
      { intent: 'HassTurnOn', targets: ['switch.b'], data: {} },
      { intent: 'HassSetVolume', targets: ['light.a'], data: { volume_level: 1 } },
      ...ON_THEN_OFF(['light.a']),
    ], act, { observe: watch });
    assert.deepEqual(actions.map((a) => a.ok), [true, true, true, true]);
    assert.equal(wsOpenedAfterCalls(), 2, 'opened after the two steps that are not held, before the held one');
  });
});

test('a wait bounded by a time ends no earlier than that time, though a timer fires early', async () => {
  // A timer can fire a millisecond before Date.now() reaches the time it was set
  // for; a step that waited for the request deadline would then start before it.
  await withHouse({ states: { 'light.a': 'off' }, reachesDeviceAfterMs: () => null }, async ({ watch }) => {
    const stream = await watch(['light.a']);
    const realSetTimeout = global.setTimeout;
    global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, Math.max(0, ms - 3), ...rest);
    try {
      for (let i = 0; i < 5; i += 1) {
        const atMs = Date.now() + 20;
        // eslint-disable-next-line no-await-in-loop -- one bounded wait at a time
        const seen = await stream.until('light.a', () => false, atMs);
        const now = Date.now();
        assert.equal(seen, false);
        assert.ok(now >= atMs, `ended ${atMs - now} ms before its time`);
      }
    } finally {
      global.setTimeout = realSetTimeout;
      stream.close();
    }
  });
});

test('a state stream that cannot connect keeps the cause\'s code', async () => {
  // The test owns what it connects to: a listener that stays open and hangs up on every connection,
  // so no freed port is ever used and another listener cannot take it.
  const hangup = http.createServer();
  hangup.on('connection', (socket) => { socket.destroy(); });
  await new Promise((r) => { hangup.listen(0, '127.0.0.1', r); });
  try {
    const { port } = hangup.address();
    await assert.rejects(
      openStateStream({ url: `ws://127.0.0.1:${port}/api/websocket`, token: HA_TOKEN, entityIds: ['light.a'] }),
      { code: 'ECONNRESET' },
    );
  } finally {
    await new Promise((r) => { hangup.close(r); });
  }
});

test('a state stream that ends during the wait says so on the earlier step, and the next step still runs', async () => {
  const reach = (intent) => (intent === 'HassTurnOn' ? 600 : 20);
  await withHouse({ states: { 'light.porch': 'off' }, reachesDeviceAfterMs: reach, dropStreamOnCall: true }, async ({ act, watch }) => {
    const started = Date.now();
    const actions = await execute(ON_THEN_OFF(['light.porch']), act, { observe: watch, effectWaitMs: BOUND_MS });
    assert.deepEqual(actions[0], {
      intent: 'HassTurnOn', target: 'light.porch', ok: false,
      error: 'not observed: Home Assistant accepted it, but its state could not be watched: Home Assistant closed the state stream',
    });
    assert.deepEqual(actions[1], { intent: 'HassTurnOff', target: 'light.porch', ok: true });
    assert.ok(Date.now() - started < WELL_BEFORE_BOUND_MS, 'the wait ended with the stream, not at the bound');
  });
});
