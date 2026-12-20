'use strict';

// look_at_camera (camera-tool.js, core-relay.js): the one tool the relay offers
// beside Home Assistant's own. What a bearer was issued with decides what it may
// look at, how often, and whether the tool exists for it at all.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { startCoreRelay } = require('../server/prompt/core-relay');
const { fetchSnapshot, readSnapshot } = require('../server/prompt/snapshot');
const { MAX_LOOKS, MAX_PICTURE_BYTES, addTool } = require('../server/prompt/camera-tool');
const { STREAM_CAP_BYTES } = require('../server/prompt/run');
const { installMagick, scaled } = require('./fixtures/magick');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
const DOOR = { entity_id: 'camera.door', name: 'Front "door"', area: 'Porch' };
const PRINTER = { entity_id: 'camera.printer', name: '3D-Drucker' };
const GIF = Buffer.from('GIF89a two frames');
const BROKEN = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'core-camera-tool-'));
const TMP = path.join(ROOT, 'work');
fs.mkdirSync(TMP);
installMagick(path.join(ROOT, 'bin'));
const HA_TOOLS = [
  { name: 'homeassistant__GetLiveContext', inputSchema: { type: 'object' } },
  { name: 'look_at_camera', description: 'a tool of the home that has the same name', inputSchema: { type: 'object' } },
];

let core;
let relay;
let shots; // camera entities Home Assistant was asked for
let mcp; // bodies that reached Home Assistant's MCP server
let camera; // how Home Assistant answers a camera read
let sse; // whether its MCP server answers as an event stream
let take; // how the relay gets a picture
const doors = []; // the door each picture was read through
const audited = [];
const logged = [];

before(async () => {
  core = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url.startsWith('/api/camera_proxy/')) {
        shots.push(req.url.slice('/api/camera_proxy/'.length));
        camera(res);
        return;
      }
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      mcp.push(message);
      const result = message.method === 'tools/list' ? { tools: HA_TOOLS } : { content: [{ type: 'text', text: 'ok' }] };
      const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
      res.writeHead(200, { 'content-type': sse ? 'text/event-stream' : 'application/json' });
      res.end(sse ? `event: message\ndata: ${body}\n\n` : body);
    });
  });
  await new Promise((r) => { core.listen(0, '127.0.0.1', () => r()); });
  relay = await startCoreRelay({
    coreOrigin: `http://127.0.0.1:${core.address().port}`,
    haToken: 'ha-token',
    record: (line) => audited.push(line),
    log: (line) => logged.push(line),
    takeSnapshot: (entity, door, signal) => { doors.push(door); return take(entity, door, signal); },
  });
});

after(() => {
  relay.close();
  core.close();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  shots = [];
  mcp = [];
  sse = false;
  take = (entity, door, signal) => readSnapshot(entity, door, TMP, signal);
  doors.length = 0;
  audited.length = 0;
  logged.length = 0;
  camera = (res) => { res.writeHead(200, { 'content-type': 'image/jpeg' }); res.end(JPEG); };
});

let rpcId = 0;
async function rpc(token, method, params, extra = {}) {
  rpcId += 1;
  const res = await fetch(`${relay.url}/api/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params, ...extra }),
  });
  const text = await res.text();
  const data = text.startsWith('event:') ? text.split('\n').find((l) => l.startsWith('data: ')).slice(6) : text;
  return { status: res.status, message: data ? JSON.parse(data) : null };
}
const look = (token, entity) => rpc(token, 'tools/call', { name: 'look_at_camera', arguments: { entity_id: entity } });
const tools = async (token) => (await rpc(token, 'tools/list', {})).message.result.tools;
const said = ({ message }) => {
  assert.deepEqual(message.result.content.map((c) => c.type), ['text'], JSON.stringify(message));
  return message.result.content[0].text;
};
const IMAGE = [{ type: 'image', data: scaled(JPEG).toString('base64'), mimeType: 'image/jpeg' }];
const open = (door) => fetch(`${door.url}/api/camera_proxy/camera.door`, { headers: { authorization: `Bearer ${door.token}` } });
const until = async (seen, ms = 10000) => {
  const deadline = Date.now() + ms;
  while (!seen()) {
    assert.ok(Date.now() < deadline, `never: ${seen}`);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => { setTimeout(r, 5); });
  }
};

let runs = 0;
const issue = (may) => { runs += 1; return relay.issue(`run-${runs}`, { basenames: ['GetLiveContext'], ...may }); };

for (const stream of [false, true]) {
  test(`the tool is listed beside Home Assistant's, with the cameras of this run (${stream ? 'event stream' : 'JSON'})`, async () => {
    sse = stream;
    const listed = await tools(issue({ lookAt: [DOOR, PRINTER] }));
    assert.deepEqual(listed.map((t) => t.name), ['homeassistant__GetLiveContext', 'look_at_camera']);
    const tool = listed[1];
    assert.deepEqual(tool.inputSchema.properties.entity_id.enum, ['camera.door', 'camera.printer']);
    assert.deepEqual(tool.inputSchema.required, ['entity_id']);
    for (const part of ['camera.door', '"Front \\"door\\""', '"Porch"', 'camera.printer', '"3D-Drucker"']) {
      assert.ok(tool.description.includes(part), `${part} in: ${tool.description}`);
    }
  });
}

test('a run that was given no cameras has no such tool, and Home Assistant\'s list reaches it as it came', async () => {
  for (const may of [{}, { cameras: ['camera.door'] }]) {
    const token = issue(may);
    assert.deepEqual(await tools(token), HA_TOOLS);
    const { message } = await look(token, 'camera.door');
    assert.equal(message.error.code, -32602);
  }
  assert.deepEqual(shots, []);
});

test('a listed camera answers with its picture, recorded as a camera read; nothing is left on disk', async () => {
  const token = issue({ lookAt: [DOOR] });
  const { status, message } = await look(token, 'camera.door');
  assert.equal(status, 200);
  assert.deepEqual(message.result.content, IMAGE);
  assert.deepEqual(shots, ['camera.door']);
  assert.deepEqual(audited, [`camera run=run-${runs}: camera.door`]);
  assert.deepEqual(mcp, [], 'the call is the relay\'s own and never reaches Home Assistant\'s MCP server');
  assert.deepEqual(fs.readdirSync(TMP), []);
});

test('a camera that was not sent is refused by the relay, and costs no look', async () => {
  const token = issue({ lookAt: [DOOR] });
  for (const entity of ['camera.printer', 'light.door', 'camera.door/../../states', '', undefined, 7, ['camera.door']]) {
    assert.match(said(await look(token, entity)), /not one of the cameras/, String(entity));
  }
  assert.deepEqual(shots, []);
  assert.deepEqual(audited, []);
  assert.equal(logged.filter((l) => /look_at_camera/.test(l)).length, 7, 'each refusal is logged');
  assert.deepEqual((await look(token, 'camera.door')).message.result.content, IMAGE);
});

test('the agent\'s bearer does not open the camera door itself, so the limit cannot be walked around', async () => {
  const token = issue({ lookAt: [DOOR] });
  const res = await fetch(`${relay.url}/api/camera_proxy/camera.door`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 404);
  assert.deepEqual(shots, []);
});

test('the fourth look is answered with the limit, also when all are asked at once, and failed ones count', async () => {
  assert.equal(MAX_LOOKS, 3);
  const token = issue({ lookAt: [DOOR, PRINTER] });
  camera = (res) => { res.writeHead(500); res.end(); };
  assert.match(said(await look(token, 'camera.printer')), /No picture/);
  assert.deepEqual(audited, [`camera run=run-${runs} (failed): camera.printer`]);
  camera = (res) => { res.writeHead(200); res.end(JPEG); };
  const answers = await Promise.all([1, 2, 3].map(() => look(token, 'camera.door')));
  assert.equal(answers.filter((a) => a.message.result.content[0].type === 'image').length, 2);
  const refused = answers.filter((a) => a.message.result.content[0].type === 'text');
  assert.equal(refused.length, 1);
  assert.match(said(refused[0]), /limit of 3/);
  assert.equal(shots.length, 3);
  assert.equal(logged.filter((l) => /look_at_camera.*limit/.test(l)).length, 1, 'the refused look is logged once');
  assert.equal((await look(issue({ lookAt: [DOOR] }), 'camera.door')).message.result.content[0].type, 'image', 'another run has its own');
});

test('only a picture the converter wrote is handed on; what it could not read, or left too large, is none', async () => {
  const large = Buffer.concat([JPEG.subarray(0, 4), Buffer.alloc(MAX_PICTURE_BYTES), JPEG.subarray(-2)]);
  for (const bytes of [BROKEN, Buffer.from('<html>login</html>'), large]) {
    camera = (res) => { res.writeHead(200, { 'content-type': 'image/jpeg' }); res.end(bytes); };
    audited.length = 0;
    // eslint-disable-next-line no-await-in-loop
    assert.match(said(await look(issue({ lookAt: [DOOR] }), 'camera.door')), /No picture/);
    assert.deepEqual(audited, [`camera run=run-${runs} (no picture): camera.door`], 'and the record says so');
  }
  assert.deepEqual(fs.readdirSync(TMP), []);
});

test('the pictures of one run together stay well under what a run may print', () => {
  const printed = MAX_LOOKS * Math.ceil(MAX_PICTURE_BYTES / 3) * 4;
  assert.ok(printed <= STREAM_CAP_BYTES / 2 + 16, `${printed} of ${STREAM_CAP_BYTES}`);
});

test('an animated picture is one picture, and leaves no file behind on either path', async () => {
  camera = (res) => { res.writeHead(200, { 'content-type': 'image/gif' }); res.end(GIF); };
  const { message } = await look(issue({ lookAt: [DOOR] }), 'camera.door');
  assert.deepEqual(message.result.content, [{ type: 'image', data: scaled(GIF).toString('base64'), mimeType: 'image/jpeg' }]);
  assert.deepEqual(fs.readdirSync(TMP), []);

  const file = await fetchSnapshot('camera.door', { url: relay.url, token: issue({ cameras: ['camera.door'] }) }, TMP);
  assert.deepEqual(fs.readFileSync(file), scaled(GIF));
  assert.deepEqual(fs.readdirSync(TMP), [path.basename(file)]);
  fs.rmSync(file);
});

test('a camera named by the request still falls back to its own picture when that cannot be converted', async () => {
  camera = (res) => { res.writeHead(200, { 'content-type': 'image/jpeg' }); res.end(BROKEN); };
  const file = await fetchSnapshot('camera.door', { url: relay.url, token: issue({ cameras: ['camera.door'] }) }, TMP);
  assert.deepEqual(fs.readFileSync(file), BROKEN);
  assert.deepEqual(fs.readdirSync(TMP), [path.basename(file)]);
  fs.rmSync(file);
});

test('the bearer of a look is gone once the look is over, and at once when its run ends', async () => {
  const token = issue({ lookAt: [DOOR] });
  await look(token, 'camera.door');
  assert.equal((await open(doors[0])).status, 401, 'after the look');

  let release;
  take = () => new Promise((resolve) => { release = () => resolve(scaled(JPEG)); });
  const looking = look(token, 'camera.door');
  await until(() => release);
  shots = [];
  relay.revoke(token);
  assert.equal((await open(doors[1])).status, 401, 'while the picture is still being taken');
  assert.deepEqual(shots, []);
  release();
  await looking;
});

test('a look whose run has ended delivers nothing and stops asking, also when its session serves another run', async () => {
  const session = relay.issueSession({ basenames: ['GetLiveContext'], lookAt: [DOOR] });
  for (const bearer of ['run', 'session']) {
    let left = false;
    shots = [];
    camera = (res) => { res.on('close', () => { left = true; }); };
    const runA = issue({ lookAt: [DOOR] });
    const a = runs;
    if (bearer === 'session') relay.bindSession(session, runA);
    const looking = look(bearer === 'session' ? session : runA, 'camera.door');
    // eslint-disable-next-line no-await-in-loop
    await until(() => shots.length === 1);
    audited.length = 0;
    if (bearer === 'session') {
      relay.unbindSession(session);
      relay.bindSession(session, issue({ lookAt: [DOOR] }));
    }
    relay.revoke(runA);
    // Well before the 10 s a camera is given: it is the end of the run that stops it.
    // eslint-disable-next-line no-await-in-loop
    await until(() => left, 5000);
    // eslint-disable-next-line no-await-in-loop
    const answer = await looking;
    assert.equal(answer.status, 401, bearer);
    assert.equal(answer.message.result, undefined);
    assert.deepEqual(audited, [`camera run=run-${a} (not delivered): camera.door`]);
  }
  relay.revokeSession(session);
});

test('a picture that is ready after its turn is over is not given to the turn that follows', async () => {
  const session = relay.issueSession({ basenames: ['GetLiveContext'], lookAt: [DOOR] });
  let release;
  take = () => new Promise((resolve) => { release = () => resolve(scaled(JPEG)); });
  const runA = issue({ lookAt: [DOOR] });
  relay.bindSession(session, runA);
  const looking = look(session, 'camera.door');
  await until(() => release);
  relay.unbindSession(session);
  relay.bindSession(session, issue({ lookAt: [DOOR] }));
  release();
  assert.equal((await looking).status, 401, 'run A has not been revoked yet');
  relay.revokeSession(session);
});

test('only the tool lists asked for get the tool, its first page only, and no page keeps a tool of the home by that name', async () => {
  const token = issue({ lookAt: [DOOR] });
  const names = async (params) => (await rpc(token, 'tools/list', params)).message.result.tools.map((t) => t.name);
  assert.deepEqual(await names({ cursor: null }), ['homeassistant__GetLiveContext', 'look_at_camera']);
  assert.deepEqual(await names({ cursor: 'page-2' }), ['homeassistant__GetLiveContext']);

  const answer = (id) => ({ jsonrpc: '2.0', id, result: { tools: [{ name: 'x' }] } });
  const given = JSON.parse(addTool(JSON.stringify([answer(1), answer('1'), answer(2)]), [{ id: 1, first: true }], { name: 'look_at_camera' }));
  assert.deepEqual(given, [{ ...answer(1), result: { tools: [{ name: 'x' }, { name: 'look_at_camera' }] } }, answer('1'), answer(2)]);
});

test('a call without an id, or sent in a batch, opens no camera', async () => {
  const token = issue({ lookAt: [DOOR] });
  const call = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'look_at_camera', arguments: { entity_id: 'camera.door' } } };
  for (const body of [call, { ...call, id: null }, [{ ...call, id: 1 }, { jsonrpc: '2.0', id: 2, method: 'ping' }]]) {
    const res = await fetch(`${relay.url}/api/mcp`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.doesNotMatch(await res.text(), /image/);
  }
  assert.deepEqual(shots, []);
  assert.deepEqual(mcp, []);
});

test('a warm session looks only through the run it is serving, and never between turns', async () => {
  const session = relay.issueSession({ basenames: ['GetLiveContext'], lookAt: [DOOR] });
  assert.ok((await tools(session)).some((t) => t.description && t.description.includes('camera.door')), 'it lists the tool when it starts');
  assert.equal((await look(session, 'camera.door')).status, 401, 'between turns');

  const runA = issue({ lookAt: [DOOR] });
  const runB = issue({ lookAt: [PRINTER] });
  const runC = issue({});
  relay.bindSession(session, runA);
  assert.equal((await look(session, 'camera.door')).message.result.content[0].type, 'image');
  relay.unbindSession(session);
  shots = [];

  relay.bindSession(session, runB);
  assert.match(said(await look(session, 'camera.door')), /not one of the cameras/, 'run A\'s camera is not lent on');
  relay.unbindSession(session);
  relay.bindSession(session, runC);
  assert.equal((await look(session, 'camera.door')).message.error.code, -32602, 'a run without cameras has no tool');
  relay.revoke(runC);
  assert.equal((await look(session, 'camera.door')).status, 401);
  assert.deepEqual(shots, []);
  relay.revokeSession(session);
});

test('a look Home Assistant refused for its token marks the run, like any other request of it', async () => {
  camera = (res) => { res.writeHead(401); res.end(); };
  const token = issue({ lookAt: [DOOR] });
  assert.match(said(await look(token, 'camera.door')), /No picture/);
  assert.deepEqual(relay.refusal(`run-${runs}`), { reason: 'ha-token-refused', status: 401 });
  relay.revoke(token);
});
