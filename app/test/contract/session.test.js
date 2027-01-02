'use strict';

// Warm sessions (session-pool.js) driven through the core's run(): the neutral
// agent in session mode plays one tape per turn, and the pool's hooks record
// what a real relay would be told.

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.CLAUDE_PROMPT_TIMEOUT_MS = '10000';

const { useAdapter } = require('../../server/adapter-contract');
const { createNeutralAdapter, okTape } = require('../fixtures/neutral-adapter');

const { adapter, state, branding } = createNeutralAdapter();
useAdapter(adapter, branding);

const core = require('../../server/prompt/run');
const { MCP_AUTH_USABLE } = require('../../server/prompt/core-relay');
const { createSessionPool } = require('../../server/prompt/session-pool');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'core-session-'));
after(() => {
  for (const p of pools || []) p.shutdown();
  fs.rmSync(TMP, { recursive: true, force: true });
});

let hooks;
let pools;
const logs = [];
function newPool(opts = {}) {
  const pool = createSessionPool({ hooks, log: (m) => logs.push(m), resetMs: 500, ...opts });
  pools.push(pool);
  return pool;
}

beforeEach(() => {
  for (const p of pools || []) p.shutdown();
  pools = [];
  logs.length = 0;
  state.stableArgs = true;
  state.turnTapes.length = 0;
  state.tapes.length = 0;
  state.sessionAgent = {};
  state.sessionLaunches.length = 0;
  let n = 0;
  hooks = {
    opened: [], openings: [], closed: [], binds: [], unbinds: [],
    async open(opening) {
      n += 1;
      this.openings.push(opening);
      const handle = { token: `session-${n}`, mcpConfigPath: path.join(TMP, `session-${n}.json`), dir: null };
      this.opened.push(handle);
      return handle;
    },
    async close(handle) { this.closed.push(handle.token); },
    bind(token, runToken) { this.binds.push([token, runToken]); return true; },
    unbind(token) { this.unbinds.push(token); },
    usable: () => hooks.mcpAuth === undefined || MCP_AUTH_USABLE[hooks.mcpAuth] === true,
  };
});

let runs = 0;
function read(pool, opts = {}) {
  runs += 1;
  const { caller = 'caller-1', ...rest } = opts;
  return core.run({
    bin: process.execPath, prompt: `hello ${runs}`, cwd: TMP,
    // Every run has its own configuration file, as the core gives it: the
    // session must still be shared.
    mcpConfigPath: path.join(TMP, `run-${runs}.json`),
    warm: pool ? { pool, caller, runToken: `run-${runs}` } : null,
    ...rest,
  });
}

async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return fn();
}
const ready = (pool) => until(() => pool.states().includes('ready'));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('with no pool no session is ever started', async () => {
  assert.equal((await read(null)).status, 'ok');
  assert.equal((await read(null)).status, 'ok');
  assert.equal(state.sessionLaunches.length, 0);
});

test('a read like the one before it is served warm, by one session, bound only for its turn', async () => {
  const pool = newPool();
  const first = await read(pool);
  assert.equal(first.status, 'ok');
  assert.equal(first.warm, undefined, 'the first read runs fresh');
  assert.equal(await ready(pool), true, 'it started a session for the next reads');
  for (let i = 0; i < 3; i += 1) {
    state.turnTapes.push([{ echo: 'stdin' }]);
    // eslint-disable-next-line no-await-in-loop
    const warm = await read(pool);
    assert.equal(warm.status, 'ok');
    assert.equal(warm.warm, true);
    assert.equal(warm.text, `hello ${runs}`, 'the turn got its own prompt');
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await ready(pool), true, 'reset and ready again');
  }
  assert.equal(state.sessionLaunches.length, 1, 'one session served them all');
  assert.equal(hooks.binds.length, 3);
  assert.deepEqual(hooks.binds.map(([, r]) => r), [`run-${runs - 2}`, `run-${runs - 1}`, `run-${runs}`]);
  assert.ok(hooks.unbinds.length >= 3, 'every turn was unbound at its end');
  assert.equal(state.sessionLaunches[0].mcpConfigPath, hooks.opened[0].mcpConfigPath, 'the session reads its own config');
});

test('a session is opened for the cameras of its reads, and serves no read with others', async () => {
  const door = [{ entity_id: 'camera.door', name: 'Door' }];
  const pool = newPool();
  await read(pool, { cameras: door });
  assert.equal(await ready(pool), true);
  assert.deepEqual(hooks.openings, [{ cameras: door }]);
  assert.equal((await read(pool, { cameras: door })).warm, true);
  assert.equal(await ready(pool), true);
  for (const cameras of [undefined, [{ entity_id: 'camera.yard', name: 'Yard' }], [{ ...door[0], name: 'Front door' }]]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await read(pool, { cameras })).warm, undefined, JSON.stringify(cameras));
  }
});

test('one warm session serves every area, and each turn is told its own and no other', async () => {
  const pool = newPool();
  await read(pool, { area: 'Kitchen' });
  assert.equal(await ready(pool), true);
  const turn = async (step, opts) => {
    state.turnTapes.push([{ echo: step }]);
    const outcome = await read(pool, opts);
    assert.equal(outcome.warm, true, JSON.stringify(opts));
    assert.equal(await ready(pool), true);
    return outcome.text;
  };
  const first = await turn('stdin', { area: 'Bedroom' });
  assert.match(first, /"Bedroom"/);
  assert.doesNotMatch(first, /Kitchen/);
  const second = await turn('stdin', { area: 'Porch' });
  assert.match(second, /"Porch"/);
  assert.doesNotMatch(second, /Kitchen|Bedroom/);
  assert.equal(await turn('memory', { area: 'Office' }), '', 'the session remembers no earlier area');
  assert.equal(await turn('stdin', {}), `hello ${runs}`, 'a turn without one is the prompt alone');
  assert.equal(state.sessionLaunches.length, 1, 'one session served them all');
});

test('a warm session runs in the home the adapter declared for it', async () => {
  state.launchHome = (runDir) => {
    const home = path.join(runDir, 'home');
    fs.mkdirSync(home, { recursive: true });
    return home;
  };
  try {
    const pool = newPool();
    await read(pool);
    assert.equal(await ready(pool), true);
    state.turnTapes.push([{ echo: 'env' }]);
    const warm = await read(pool);
    assert.equal(warm.warm, true);
    const home = JSON.parse(warm.text).HOME;
    assert.notEqual(home, process.env.HOME);
    assert.equal(path.basename(home), 'home');
  } finally {
    state.launchHome = undefined;
  }
});

test('a session whose launch is refused frees what launch allocated for it, and no session starts', async () => {
  state.launchHome = (runDir, spec) => (spec.session ? 'relative/home' : undefined);
  try {
    const pool = newPool();
    assert.equal((await read(pool)).status, 'ok');
    assert.equal(await until(() => state.sessionLaunches.length === 1), true, 'a session was attempted');
    const sessionSpec = state.sessionLaunches[0];
    assert.equal(await until(() => state.endRuns.some((e) => e.spec === sessionSpec)), true, 'its allocation was freed');
    assert.equal(state.runDirs.has(sessionSpec), false);
    assert.equal(pool.size(), 0);
  } finally {
    state.launchHome = undefined;
  }
});

test('nothing of one turn reaches the next — and the instrument can see it when it does', async () => {
  const pool = newPool();
  await read(pool);
  await ready(pool);
  state.turnTapes.push([{ echo: 'stdin' }], [{ echo: 'memory' }]);
  await read(pool, { prompt: 'The code word is ZEBRA-41.' });
  await ready(pool);
  const next = await read(pool, { prompt: 'Quote the code word.' });
  assert.equal(next.warm, true);
  assert.equal(next.text, '', 'the reset forgot the turn before');

  // Control: a session agent that confirms the reset but remembers. The same
  // two turns show the leak, so the assertion above measures something.
  pool.shutdown();
  state.sessionAgent = { forget: false };
  const control = newPool();
  await read(control);
  await ready(control);
  state.turnTapes.push([{ echo: 'stdin' }], [{ echo: 'memory' }]);
  await read(control, { prompt: 'The code word is ZEBRA-41.' });
  await ready(control);
  const leaked = await read(control, { prompt: 'Quote the code word.' });
  assert.match(leaked.text, /ZEBRA-41/);
});

test('a session that never completes its first reset is ended, and the next read runs fresh', async () => {
  state.sessionAgent = { honourClear: false };
  const pool = newPool({ resetMs: 200, startMs: 300 });
  await read(pool);
  assert.equal(await until(() => hooks.opened.length === 1), true);
  assert.equal(await until(() => pool.size() === 0 && hooks.closed.length === 1), true, 'killed and its bearer closed');
  assert.ok(logs.some((l) => /start did not complete/.test(l)), logs.join('\n'));
  const next = await read(pool);
  assert.equal(next.warm, undefined);
  assert.equal(hooks.binds.length, 0, 'no turn was ever written to it');
});

test('a session whose engine starts slower than a reset still warms', async () => {
  state.sessionAgent = { startDelayMs: 600 };
  const pool = newPool({ resetMs: 200, startMs: 3000 });
  await read(pool);
  assert.equal(await ready(pool), true, 'its first reset had the start budget');
  state.turnTapes.push([{ echo: 'stdin' }]);
  const warm = await read(pool);
  assert.equal(warm.warm, true);
  assert.equal(warm.text, `hello ${runs}`);
  assert.equal(hooks.opened.length, 1, 'one session, started once');
  assert.ok(!logs.some((l) => /did not complete/.test(l)), logs.join('\n'));
});

test('a read during a slow start runs fresh and starts no second session', async () => {
  state.sessionAgent = { startDelayMs: 1500 };
  const pool = newPool({ resetMs: 200, startMs: 5000 });
  await read(pool);
  assert.equal(await until(() => pool.states().includes('clearing')), true, 'the session is starting');
  const during = await read(pool);
  assert.equal(during.status, 'ok');
  assert.equal(during.warm, undefined, 'a starting session serves nothing');
  assert.deepEqual(pool.states(), ['clearing'], 'still the one session, still starting');
  assert.equal(hooks.opened.length, 1, 'no second session for the same read');
  assert.equal(hooks.binds.length, 0);
  assert.equal(await ready(pool), true);
});

test('only the first reset gets the start budget; a slow reset after a turn ends the session', async () => {
  state.sessionAgent = { clearDelayMs: 600 };
  const pool = newPool({ resetMs: 200, startMs: 3000 });
  await read(pool);
  assert.equal(await ready(pool), true, 'the first reset fitted the start budget');
  state.turnTapes.push([{ echo: 'stdin' }]);
  const warm = await read(pool);
  assert.equal(warm.warm, true);
  assert.equal(await until(() => pool.size() === 0 && hooks.closed.length === 1), true, 'the reset after the turn did not fit');
  assert.ok(logs.some((l) => /reset did not complete/.test(l)), logs.join('\n'));
  assert.ok(!logs.some((l) => /start did not complete/.test(l)), logs.join('\n'));
});

test('what a turn writes after its answer never reaches the next turn', async () => {
  const pool = newPool();
  await read(pool, { onText: () => {} });
  await ready(pool);
  state.turnTapes.push([
    { emit: { type: 'result', structured: { text: 'one', proposal: null, automation: null } } },
    { emit: { type: 'fragment-start' } },
    { emit: { type: 'fragment', json: '{"text":"LEAK-131' } },
  ], [
    { emit: { type: 'fragment-start' } },
    { emit: { type: 'fragment', json: '{"text":"two' } },
    { emit: { type: 'result', structured: { text: 'two', proposal: null, automation: null } } },
  ]);
  const one = await read(pool, { onText: () => {} });
  assert.equal(one.text, 'one');
  await ready(pool);
  const seen = [];
  const two = await read(pool, { onText: (t) => seen.push(t) });
  assert.equal(two.warm, true);
  assert.equal(two.text, 'two');
  assert.deepEqual(seen, ['two']);
});

test('another caller, model or surface never shares a session', async () => {
  const pool = newPool({ cap: 4 });
  await read(pool);
  await ready(pool);
  const other = await read(pool, { caller: 'caller-2' });
  assert.equal(other.warm, undefined, 'another caller runs fresh');
  const model = await read(pool, { model: 'm2' });
  assert.equal(model.warm, undefined, 'another model runs fresh');
  const voice = await read(pool, { surface: 'voice' });
  assert.equal(voice.warm, undefined, 'another surface runs fresh');
  assert.equal(await until(() => state.sessionLaunches.length === 4), true, 'each started its own session');
});

test('a timeout, an abort or a renamed tool ends the session; the next read runs fresh', async () => {
  const cases = [
    ['timeout', [{ hang: true }], { timeoutMs: 1000 }, 'timeout'],
    ['abort', [{ hang: true }], 'abort', 'aborted'],
    ['mismatch', [{ emit: { type: 'init', mcpConnected: true, tools: ['ha.homeassistant__GetLiveContext'] } }, { sleep: 500 }],
      {}, 'tool-name-mismatch'],
    ['exit', [{ exit: 3 }], {}, 'no-result'],
  ];
  for (const [label, tape, opts, expect] of cases) {
    const pool = newPool();
    // eslint-disable-next-line no-await-in-loop
    await read(pool);
    // eslint-disable-next-line no-await-in-loop
    await ready(pool);
    const pidFile = path.join(TMP, `session-pid-${label}`);
    state.turnTapes.push([{ pid: pidFile }, ...tape]);
    let outcome;
    if (opts === 'abort') {
      const abort = new AbortController();
      const pending = read(pool, { signal: abort.signal });
      // eslint-disable-next-line no-await-in-loop
      await until(() => fs.existsSync(pidFile));
      abort.abort();
      // eslint-disable-next-line no-await-in-loop
      outcome = await pending;
    } else {
      // eslint-disable-next-line no-await-in-loop
      outcome = await read(pool, opts);
    }
    assert.equal(outcome.status === 'timeout' ? 'timeout' : outcome.reason, expect, label);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await until(() => !alive(pid)), true, `${label}: the session process is still running`);
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await until(() => pool.size() === 0), true, `${label}: still in the pool`);
    assert.ok(hooks.unbinds.length > 0, `${label}: never unbound`);
    // eslint-disable-next-line no-await-in-loop
    const next = await read(pool);
    assert.equal(next.warm, undefined, `${label}: the next read ran warm`);
    pool.shutdown();
  }
});

test('a session is recycled after its turns, when idle, past its context, and the pool has a cap', async () => {
  const turns = newPool({ maxTurns: 2 });
  await read(turns);
  await ready(turns);
  assert.equal((await read(turns)).warm, true);
  await ready(turns);
  assert.equal((await read(turns)).warm, true);
  assert.equal(await until(() => turns.size() === 0), true, 'ended after 2 turns');
  assert.ok(logs.some((l) => /served 2 turns/.test(l)));

  const idle = newPool({ idleMs: 150 });
  await read(idle);
  await ready(idle);
  assert.equal(await until(() => idle.size() === 0), true, 'ended when idle');

  const grow = newPool({ contextGrowth: 1000 });
  await read(grow);
  await ready(grow);
  state.turnTapes.push(
    [{ emit: { type: 'result', structured: { text: 'a', proposal: null, automation: null }, tokens: [{ model: 'm', input: 10, output: 1, cacheRead: 0, cacheWrite: 0 }] } }],
    [{ emit: { type: 'result', structured: { text: 'b', proposal: null, automation: null }, tokens: [{ model: 'm', input: 5000, output: 1, cacheRead: 0, cacheWrite: 0 }] } }],
  );
  await read(grow);
  await ready(grow);
  await read(grow);
  assert.equal(await until(() => grow.size() === 0), true, 'ended when its context kept growing');

  const capped = newPool({ cap: 1 });
  await read(capped, { caller: 'a' });
  await ready(capped);
  await read(capped, { caller: 'b' });
  assert.equal(await until(() => state.sessionLaunches.length >= 5 && capped.size() === 1), true);
  assert.ok(logs.some((l) => /pool is full/.test(l)), 'the idle session was evicted for the new one');
});

test('shutdown ends every session', async () => {
  const pool = newPool();
  await read(pool);
  await ready(pool);
  pool.shutdown();
  assert.equal(pool.size(), 0);
  assert.equal(await until(() => hooks.closed.length === 1), true);
  // A pool that is shut down starts nothing.
  await read(pool);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(hooks.opened.length, 1);
});

test('the okTape fixture still answers a fresh read', async () => {
  state.tapes.push(okTape('fresh'));
  assert.equal((await read(null)).text, 'fresh');
});

// --- the engine check an add-on runs on every engine update ------------------------

test('the session check passes on an engine that resets, and fails on one that does not', async () => {
  const { main } = require('../../server/prompt/session-check');
  const quiet = console.log;
  const loud = console.error;
  const said = [];
  console.log = (m) => said.push(m);
  console.error = (m) => said.push(m);
  try {
    state.sessionAgent = {};
    assert.equal(await main(['--bin', process.execPath]), 0, said.join('\n'));
    state.sessionAgent = { honourClear: false };
    assert.equal(await main(['--bin', process.execPath], { deadlineMs: 1500 }), 1);
    assert.match(said.pop(), /reset 1 did not complete within the 1500 ms deadline/);

    // A reset answered after 3 s (a cold start) passes: no budget per reset.
    state.sessionAgent = { clearDelayMs: 3000 };
    assert.equal(await main(['--bin', process.execPath]), 0, said.join('\n'));

    // A command line the core refuses ends the check, and frees what launch allocated.
    state.sessionAgent = {};
    state.launchHome = 'relative/home';
    const ends = state.endRuns.length;
    assert.equal(await main(['--bin', process.execPath]), 1);
    assert.match(said.pop(), /runner\.launch home/);
    assert.equal(state.endRuns.length, ends + 1);
    assert.equal(state.endRuns[ends].existed, true);
  } finally {
    state.launchHome = undefined;
    console.log = quiet;
    console.error = loud;
  }
});

// --- the pool under concurrency, and a kill that never sees an exit ------------------

const { spawn: spawnChild } = require('node:child_process');
const { EventEmitter } = require('node:events');
function sessionLauncher(cfg) {
  const cmd = adapter.runner.launch({ session: true, mcpConfigPath: cfg }, { env: {} });
  return { child: spawnChild(process.execPath, cmd.args, { stdio: ['pipe', 'pipe', 'pipe'], detached: true }), release() {} };
}

test('concurrent spawns never take more than the cap, nor evict more than one session per slot', async () => {
  const pool = newPool({ cap: 2 });
  await pool.spawn('A', sessionLauncher);
  assert.equal(await ready(pool), true);
  await Promise.all([pool.spawn('B', sessionLauncher), pool.spawn('C', sessionLauncher)]);
  assert.ok(pool.size() <= 2, `size ${pool.size()} with a cap of 2`);
  assert.equal(await until(() => pool.states().filter((s) => s === 'ready').length === 2), true);
  assert.equal(logs.filter((l) => /pool is full/.test(l)).length, 1, 'one slot, one eviction');
});

test('a session that is killed releases its bearer even if its process never reports an exit', async () => {
  const pool = newPool({ idleMs: 100 });
  // A child whose output answers the reset but which never closes: no pid, so the
  // pool cannot signal it, and no `close` ever comes.
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    on() {},
    write(line) {
      if (JSON.parse(line).type === 'clear') {
        setImmediate(() => child.stdout.emit('data', Buffer.from('{"type":"reset"}\n{"type":"result","numTurns":0}\n')));
      }
    },
  };
  child.kill = () => {};
  await pool.spawn('stuck', () => ({ child, release() {} }));
  assert.equal(await until(() => pool.size() === 0), true, 'ended when idle');
  assert.equal(await until(() => hooks.closed.length === 1), true, 'its bearer was revoked without an exit');
});

// `runner.userText(text)`: the engine-safe form of a turn's text. A question
// that starts with the engine's own command marker must reach the engine as
// whatever the adapter makes of it — on the fresh path's stdin and on a warm
// session's turn alike — and, with no such member, exactly as composed.
test('a read reaches the engine as runner.userText makes it, fresh and warm; absent, unchanged', async () => {
  const seen = [];
  adapter.runner.userText = (text) => { seen.push(text); return `[safe]${text}`; };
  try {
    state.tapes.push([{ echo: 'stdin' }]);
    const fresh = await read(null, { prompt: '/model x' });
    assert.equal(fresh.status, 'ok');
    assert.equal(fresh.text, '[safe]/model x', 'the fresh engine read the safe form');

    const pool = newPool();
    await read(pool);
    assert.equal(await ready(pool), true);
    state.turnTapes.push([{ echo: 'stdin' }]);
    const warm = await read(pool, { prompt: '/model x' });
    assert.equal(warm.warm, true);
    assert.equal(warm.text, '[safe]/model x', 'the warm session was given the safe form');
    assert.deepEqual(seen.filter((t) => t === '/model x').length, 2, 'it was given the composed text, once per read');
  } finally {
    delete adapter.runner.userText;
  }

  state.tapes.push([{ echo: 'stdin' }]);
  const plain = await read(null, { prompt: '/model x' });
  assert.equal(plain.text, '/model x', 'with no member the text is the composed text');
});

test('a text form that fails ends the read before any agent runs or any session is taken', async () => {
  const pool = newPool();
  await read(pool);
  assert.equal(await ready(pool), true);
  const binds = hooks.binds.length;
  for (const form of [() => 42, () => { throw new Error('no form'); }]) {
    adapter.runner.userText = form;
    try {
      // eslint-disable-next-line no-await-in-loop
      const outcome = await read(pool, { prompt: '/model x' });
      assert.equal(outcome.status, 'error');
      assert.equal(outcome.reason, 'spawn-failed');
    } finally {
      delete adapter.runner.userText;
    }
  }
  assert.equal(hooks.binds.length, binds, 'no session was bound to it');
  assert.deepEqual(pool.states(), ['ready'], 'the session is still there for the next read');
});

// Whether Home Assistant accepts the connection is a fact of the relay, not of
// a turn: a session started before the token was refused answers from a process
// whose tools never connected, and its turn makes no request that could show it.
// Every state the relay declares is tried; each that is not usable must make a
// warm read behave as a fresh one.
for (const [auth, usable] of Object.entries(MCP_AUTH_USABLE)) {
  test(`with Home Assistant's connection ${auth}, ${usable ? 'a warm session serves' : 'no warm session serves or is kept'}`, async () => {
    const pool = newPool();
    await read(pool);
    assert.equal(await ready(pool), true);
    hooks.mcpAuth = auth;
    state.turnTapes.push([{ echo: 'stdin' }]);
    const next = await read(pool);
    if (usable) {
      assert.equal(next.warm, true);
      assert.equal(await ready(pool), true, 'and keeps it');
      return;
    }
    assert.equal(next.warm, undefined, 'the read runs fresh, so it is judged as a fresh read is');
    assert.equal(hooks.binds.length, 0, 'no turn was lent to the old session');
    assert.equal(await until(() => hooks.closed.includes(hooks.opened[0].token)), true, 'the old session is closed');
    // The fresh read found Home Assistant still not accepting: no new session is
    // started for it either.
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(pool.size(), 0);
    assert.equal(state.sessionLaunches.length, 1);
    // When the connection works again the next fresh read starts one.
    hooks.mcpAuth = 'ok';
    await read(pool);
    assert.equal(await ready(pool), true);
  });
}

test('a session whose connection stopped being accepted during its turn is ended with the turn', async () => {
  const pool = newPool();
  await read(pool);
  await ready(pool);
  state.turnTapes.push([{ echo: 'stdin' }]);
  const turn = read(pool);
  hooks.mcpAuth = 'unauthorized';
  assert.equal((await turn).warm, true);
  assert.equal(await until(() => hooks.closed.includes(hooks.opened[0].token)), true);
  assert.equal(pool.size(), 0);
});
