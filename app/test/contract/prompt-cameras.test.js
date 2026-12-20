'use strict';

// `cameras` on POST /api/prompt, from the request to the picture: what is
// refused, what a run is handed, and (through the started prompt server, a
// stand-in Home Assistant and an agent process that speaks MCP) that the agent
// sees the picture of a camera that was sent and of no other.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

process.env.CLAUDE_PROMPT_RATE_BURST = '500';
process.env.CLAUDE_PROMPT_RETRY_BACKOFF_MS = '0';
process.env.CLAUDE_PROMPT_MIN_RETRY_BUDGET_MS = '1000';
process.env.CLAUDE_PROMPT_MAX_ATTEMPTS = '2';
process.env.CLAUDE_PROMPT_TIMEOUT_MS = '10000';

const { useAdapter } = require('../../server/adapter-contract');
const { createNeutralAdapter, errorOutcome, okOutcome } = require('../fixtures/neutral-adapter');
const { installMagick, scaled } = require('../fixtures/magick');
const { TEST_HOST, captureLog, assertListensOnTestHost } = require('../fixtures/bound-port');

const { adapter, state, run: scriptedRun, branding } = createNeutralAdapter();
useAdapter(adapter, branding);

const { createPromptApp } = require('../../server/prompt/server');
const { buildRedactor } = require('../../server/prompt/security');
const core = require('../../server/prompt/run');

const TOKEN = 'cameras-token-0123456789abcdef';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'core-cameras-'));
installMagick(path.join(TMP, 'bin'));
const DOOR = { entity_id: 'camera.door', name: 'Front door', area: 'Porch' };
const PRINTER = { entity_id: 'camera.printer', name: '3D-Drucker' };
const begun = [];
const auditLines = [];
const POOL = { neutral: 'pool' };

let server;
before(async () => {
  const app = createPromptApp({
    token: TOKEN,
    claudeBin: path.join(TMP, 'no-such-agent'),
    usageBin: path.join(TMP, 'no-such-usage'),
    haConfigured: true,
    model: 'chat-model',
    cameraModel: 'camera-model',
    workDir: TMP,
    addonVersion: 'contract',
    redact: buildRedactor([]),
    audit: (line) => auditLines.push(line),
    runAgent: scriptedRun,
    web: { search: true, fetch: false, domains: [] },
    beginRun: async (runId, may) => { begun.push(may); return { token: `bearer-${runId}`, mcpConfigPath: '/run/mcp.json', dir: null }; },
    actFor: () => async () => ({ ok: true }),
    sessionPool: POOL,
  });
  server = await new Promise((resolve) => { const s = app.listen(0, TEST_HOST, () => resolve(s)); });
});
after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});
beforeEach(() => {
  state.runs.length = 0;
  state.script.length = 0;
  begun.length = 0;
  auditLines.length = 0;
});

let seq = 0;
function post(body, port = server.address().port, token = TOKEN, caller = undefined) {
  seq += 1;
  return fetch(`http://${TEST_HOST}:${port}/api/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', authorization: `Bearer ${token}`, 'x-claude-caller': caller || `cameras-${seq}` },
    body: JSON.stringify(body),
  });
}

test('cameras that are not a list the contract allows are refused before anything runs', async () => {
  const many = (n) => Array.from({ length: n }, (_, i) => ({ entity_id: `camera.c${i}`, name: `C ${i}` }));
  const bad = [
    null, {}, 'camera.door', [], many(33), ['camera.door'], [null], [[]],
    [{ name: 'no entity' }], [{ entity_id: 'light.door', name: 'x' }], [{ entity_id: 'camera.door/x', name: 'x' }],
    [{ entity_id: 'camera.door' }], [{ ...DOOR, name: '' }], [{ ...DOOR, name: ' ' }], [{ ...DOOR, name: 7 }],
    [{ ...DOOR, name: 'two\nlines' }], [{ ...DOOR, name: 'two\u2028lines' }], [{ ...DOOR, name: 'x'.repeat(81) }],
    [{ ...DOOR, area: null }], [{ ...DOOR, area: 'two\rlines' }], [{ ...DOOR, area: 'x'.repeat(81) }],
    [{ ...DOOR, url: 'http://x' }], [DOOR, { entity_id: 'camera.x' }],
  ];
  for (const cameras of bad) {
    const res = await post({ prompt: 'x', cameras });
    const answer = await res.json();
    assert.deepEqual([res.status, answer.code, answer.field], [400, 'invalid_field', 'cameras'], JSON.stringify(cameras));
  }
  const refused = [
    [{ prompt: 'x', cameras: [DOOR], image_entity: 'camera.door' }, 'invalid_field'],
    [{ prompt: 'x', cameras: [DOOR], edit_automation: { id: '1' } }, 'invalid_field'],
    [{ mode: 'write', intents: [{ intent: 'HassTurnOn', targets: ['light.a'], data: {} }], cameras: [DOOR] }, 'mode_mismatch'],
    [{ prompt: 'x', web: true, cameras: [DOOR] }, 'mode_mismatch'],
  ];
  for (const [body, code] of refused) {
    const res = await post(body);
    const answer = await res.json();
    assert.deepEqual([res.status, answer.code, answer.field], [400, code, 'cameras'], JSON.stringify(body));
  }
  assert.equal(state.runs.length, 0);
  assert.deepEqual(begun, []);
  for (const cameras of [many(32), [{ ...DOOR, name: '😀'.repeat(80), area: 'ї'.repeat(80) }]]) {
    assert.equal((await post({ prompt: 'x', cameras })).status, 200);
  }
});

test('a read with cameras hands them to the run and its bearer; the chat model answers, and nothing is fetched first', async () => {
  const res = await post({ prompt: 'wie sieht der Druck aus?', cameras: [DOOR, PRINTER] });
  assert.equal(res.status, 200);
  assert.deepEqual(begun, [{ basenames: ['GetLiveContext'], cameras: [], lookAt: [DOOR, PRINTER] }]);
  const [run] = state.runs;
  assert.deepEqual(run.cameras, [DOOR, PRINTER]);
  assert.equal(run.imagePath, null);
  assert.equal(run.model, 'chat-model');
  assert.equal(run.warm.pool, POOL, 'and a warm session may serve it');
  assert.match(auditLines.pop(), / cameras=2 /);
});

test('image_entity is unchanged: one camera for the bearer, the camera model only with a picture, no tool', async () => {
  const res = await post({ prompt: 'who is there?', image_entity: 'camera.door' });
  assert.equal(res.status, 200);
  assert.deepEqual(begun[0].cameras, ['camera.door']);
  assert.ok(!begun[0].lookAt || begun[0].lookAt.length === 0);
  assert.equal(state.runs[0].cameras, undefined);
  assert.equal(state.runs[0].warm, null);
});

test('a read with cameras that fails for a passing reason is retried', async () => {
  state.script.push(() => errorOutcome('no-result'), () => okOutcome());
  assert.equal((await post({ prompt: 'x', cameras: [DOOR] })).status, 200);
  assert.equal(state.runs.length, 2);
  assert.deepEqual(state.runs[1].cameras, [DOOR]);
});

test('a run is told of the tool and allowed it only with cameras, a relay and no web', () => {
  const mcpConfigPath = '/run/mcp.json';
  const plain = core.launchSpec({ mcpConfigPath });
  assert.deepEqual(plain.haAllowed, ['ha.GetLiveContext']);
  assert.doesNotMatch(plain.systemPrompt, /look_at_camera/);

  const seeing = core.launchSpec({ mcpConfigPath, cameras: [DOOR] });
  assert.deepEqual(seeing.haAllowed, ['ha.GetLiveContext', 'ha.look_at_camera']);
  assert.match(seeing.systemPrompt, /look_at_camera/);
  assert.equal(seeing.vision, false);
  assert.deepEqual(core.READ_HA_BASENAMES, ['GetLiveContext'], 'what a read may call in Home Assistant is not widened');

  for (const blind of [
    core.launchSpec({ cameras: [DOOR] }),
    core.launchSpec({ mcpConfigPath, cameras: [DOOR], web: { search: true, fetch: false, domains: [] } }),
  ]) {
    assert.deepEqual(blind.haAllowed, []);
    assert.doesNotMatch(blind.systemPrompt, /look_at_camera/);
  }
});

test('the tool is not learned as one of Home Assistant\'s, so the next read is launched as before', async () => {
  state.tapes.push([
    { emit: { type: 'init', mcpConnected: true, tools: ['ha.GetLiveContext', 'ha.HassTurnOn', 'ha.look_at_camera'] } },
    { emit: { type: 'result', structured: { text: 'ok', proposal: null, automation: null } } },
  ]);
  const outcome = await core.run({
    bin: process.execPath, prompt: 'x', cwd: TMP, mcpConfigPath: path.join(TMP, 'mcp.json'), cameras: [DOOR],
  });
  assert.equal(outcome.status, 'ok');
  assert.deepEqual(outcome.haTools, ['ha.GetLiveContext', 'ha.HassTurnOn']);
});

test('a look is no evidence about Home Assistant\'s MCP server, whichever way it went', async () => {
  const uses = (...calls) => [
    { emit: { type: 'init', mcpConnected: false, tools: [] } },
    ...calls.flatMap(([name, isError], i) => [
      { emit: { type: 'tool-use', id: `t${i}`, name } }, { emit: { type: 'tool-result', id: `t${i}`, isError } },
    ]),
    { emit: { type: 'result', structured: { text: 'ok', proposal: null, automation: null } } },
  ];
  const connected = async (...calls) => {
    state.tapes.push(uses(...calls));
    const outcome = await core.run({
      bin: process.execPath, prompt: 'x', cwd: TMP, mcpConfigPath: path.join(TMP, 'mcp.json'), cameras: [DOOR],
    });
    assert.equal(outcome.status, 'ok');
    return [outcome.mcpConnected, outcome.mcpFailed];
  };
  const none = await connected();
  assert.deepEqual(await connected(['ha.look_at_camera', false]), none);
  assert.deepEqual(await connected(['ha.look_at_camera', true]), none);
  assert.equal((await connected(['ha.GetLiveContext', true], ['ha.look_at_camera', false]))[0], false);
  assert.equal((await connected(['ha.GetLiveContext', false]))[0], true);
});

// --- the started server ---------------------------------------------------------

// An agent that speaks MCP as an engine does: it lists the tools, looks at each
// camera it was asked about, and answers with what it was shown.
const AGENT = `
  const conf = JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'));
  const warm = process.argv[2] === 'session';
  let id = 0;
  const rpc = async (method, params) => {
    id += 1;
    const res = await fetch(conf.url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + conf.bearer, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    return JSON.parse(await res.text());
  };
  const listTools = async () => (await rpc('tools/list', {})).result.tools.map((t) => t.name);
  // A session learns its tools once, when it starts and serves no run yet.
  const atStart = warm ? listTools() : null;
  const answer = async (question) => {
    const listed = await (atStart || listTools());
    const seen = [];
    for (const entity of question.match(/camera\\.[a-z]+/g) || []) {
      const { result, error } = await rpc('tools/call', { name: 'look_at_camera', arguments: { entity_id: entity } });
      seen.push(error ? 'error' : result.content[0].type + ':' + (result.content[0].data || ''));
    }
    console.log(JSON.stringify({ type: 'result', structured: { text: JSON.stringify({ listed, seen, warm }), proposal: null, automation: null } }));
  };
  // As a session: one line a turn, and a reset before each (neutral-adapter.js).
  let held = '';
  process.stdin.on('data', (d) => {
    held += d;
    for (let nl = held.indexOf('\\n'); warm && nl !== -1; nl = held.indexOf('\\n')) {
      const turn = JSON.parse(held.slice(0, nl));
      held = held.slice(nl + 1);
      if (turn.type === 'user') answer(turn.text);
      else atStart.then(() => console.log(JSON.stringify({ type: 'reset' }) + '\\n' + JSON.stringify({ type: 'result', numTurns: 0, structured: null })));
    }
  }).on('end', () => { if (!warm) answer(held); });
`;

test('through the started server an agent sees the camera that was sent, and not another', async () => {
  const data = path.join(TMP, 'data');
  const options = path.join(TMP, 'options.json');
  fs.mkdirSync(data, { recursive: true });
  const picture = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7, 0xff, 0xd9]);
  const shots = [];
  const home = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (req.url.startsWith('/api/camera_proxy/')) {
        shots.push(req.url.split('/').pop());
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end(picture);
        return;
      }
      const { id = null } = body ? JSON.parse(body) : {};
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [{ name: 'GetLiveContext' }] } }));
    });
  });
  await new Promise((r) => { home.listen(0, TEST_HOST, () => r()); });
  fs.writeFileSync(options, JSON.stringify({ prompt_api: true, api_token: TOKEN, ha_token: 'cameras-ha-token-0123456789', prompt_keep_warm: true }));
  Object.assign(process.env, {
    CLAUDE_PROMPT_PORT: '0',
    CLAUDE_PROMPT_HOST: TEST_HOST,
    CLAUDE_PROMPT_DEV: '1',
    CLAUDE_PROMPT_DATA: data,
    CLAUDE_PROMPT_OPTIONS: options,
    CLAUDE_PROMPT_BIN: process.execPath,
    CLAUDE_PROMPT_SETTINGS: 'no hook here',
    SUPERVISOR_TOKEN: 'cameras-supervisor-token',
    HOME: path.join(TMP, 'home'),
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).startsWith('http://supervisor/')
    ? new Response('{}', { status: 200 }) : realFetch(url, init));
  adapter.prompt.writeMcpConfig = async ({ dir, url, bearer }) => {
    if (!url || !bearer) return null;
    const file = path.join(dir, 'agent-mcp.json');
    fs.writeFileSync(file, JSON.stringify({ url, bearer }));
    return file;
  };
  adapter.runner.launch = (spec) => ({ args: ['-e', AGENT, spec.mcpConfigPath, ...(spec.session ? ['session'] : [])], env: {} });
  require('../../server/prompt/core-target').resolveCoreTarget = async () => (
    { origin: `http://${TEST_HOST}:${home.address().port}`, ssl: false, port: home.address().port, source: 'test' });

  const { result: shutdown, logged } = await captureLog(() => require('../../server/prompt').start());
  try {
    const port = assertListensOnTestHost(assert, logged.join('\n'), 'prompt server');
    const ask = async (body, caller) => {
      const res = await post(body, port, TOKEN, caller);
      const answer = await res.json();
      assert.equal(res.status, 200, JSON.stringify(answer));
      return JSON.parse(answer.text);
    };
    const seeing = await ask({ prompt: 'camera.door camera.garden', cameras: [DOOR] });
    assert.deepEqual(seeing.listed, ['GetLiveContext', 'look_at_camera']);
    assert.deepEqual(seeing.seen, [`image:${scaled(picture).toString('base64')}`, 'text:']);
    assert.deepEqual(shots, ['camera.door']);

    const blind = await ask({ prompt: 'camera.door' });
    assert.deepEqual(blind, { listed: ['GetLiveContext'], seen: ['error'], warm: false });
    assert.deepEqual(shots, ['camera.door']);
    // The session one read leaves behind serves a later one, with the same tool.
    let warm;
    for (let i = 0; i < 100 && !(warm && warm.warm); i += 1) {
      // eslint-disable-next-line no-await-in-loop
      warm = await ask({ prompt: 'camera.door', cameras: [DOOR] }, 'cameras-warm');
      // eslint-disable-next-line no-await-in-loop
      if (!warm.warm) await new Promise((r) => { setTimeout(r, 50); });
    }
    assert.deepEqual(warm, { listed: ['GetLiveContext', 'look_at_camera'], seen: [`image:${scaled(picture).toString('base64')}`], warm: true });
    assert.deepEqual(fs.readdirSync(path.join(data, 'claude-prompt', 'work')), [], 'no picture is left behind');
  } finally {
    globalThis.fetch = realFetch;
    if (typeof shutdown === 'function') await shutdown();
    home.closeAllConnections();
    home.close();
  }
});
