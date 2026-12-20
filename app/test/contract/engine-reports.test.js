'use strict';

// What an engine may or may not report — account limits, the cost of a run, the
// shape of its credentials — and what the HTTP contract says in each case.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.CLAUDE_PROMPT_RATE_BURST = '500';
process.env.CLAUDE_PROMPT_TIMEOUT_MS = '10000';

const contract = require('../../server/adapter-contract');
const { createNeutralAdapter, okOutcome } = require('../fixtures/neutral-adapter');

const { adapter, state, run, branding } = createNeutralAdapter();
contract.useAdapter(adapter, branding);

const { createPromptApp } = require('../../server/prompt/server');
const { buildRedactor } = require('../../server/prompt/security');

const TOKEN = 'reports-token-0123456789abcdef';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'core-reports-'));
const auditLines = [];
const fetchStub = async () => { throw new Error('the adapter decides what is fetched'); };

function makeApp(overrides = {}) {
  return createPromptApp({
    token: TOKEN,
    claudeBin: path.join(TMP, 'no-agent'),
    usageBin: path.join(TMP, 'no-usage'),
    haConfigured: false,
    model: '',
    workDir: TMP,
    addonVersion: 'reports',
    redact: (s) => s,
    audit: (line) => auditLines.push(line),
    apiKey: 'api-key-value',
    oauthToken: 'oauth-token-value',
    homeDir: '/home/test',
    limitsFetch: fetchStub,
    runAgent: run,
    ...overrides,
  });
}

let server;
let base;

before(async () => {
  server = await new Promise((resolve) => { const s = makeApp().listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

beforeEach(() => {
  state.limits = null;
  state.limitsAsked.length = 0;
  state.limitsRead.length = 0;
  auditLines.length = 0;
  delete adapter.descriptor.reportsCost;
});

async function get(route, url = base) {
  const res = await fetch(`${url}${route}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  return { status: res.status, body: await res.json() };
}

async function freshApp() {
  const s = await new Promise((resolve) => { const x = makeApp().listen(0, '127.0.0.1', () => resolve(x)); });
  return { url: `http://127.0.0.1:${s.address().port}`, close: () => s.close() };
}

const ENTRY = { kind: 'five_hour', percent: 42, severity: null, resets_at: '2026-09-17T10:00:00Z', model: null };

// --- account limits ---------------------------------------------------------------

test('without a credential there is nothing to report', async () => {
  const r = await get('/api/account_limits');
  assert.equal(r.status, 503);
  assert.deepEqual(state.limitsAsked, [{ apiKey: 'api-key-value', oauthToken: 'oauth-token-value', homeDir: '/home/test' }]);
});

test('a credential without limits reports its mode and an empty list', async () => {
  state.limits = { mode: 'api_key', key: 'k' };
  const r = await get('/api/account_limits');
  assert.equal(r.status, 200);
  assert.equal(r.body.mode, 'api_key');
  assert.deepEqual(r.body.limits, []);
  assert.match(r.body.fetched_at, /^\d{4}-\d{2}-\d{2}T/);
});

test('limits are read through the adapter with the injected fetch, and cached per credential', async () => {
  const app = await freshApp();
  try {
    state.limits = { mode: 'subscription', key: 'account-a', entries: [ENTRY] };
    const first = await get('/api/account_limits', app.url);
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.limits, [ENTRY]);
    assert.equal(first.body.mode, 'subscription');
    assert.equal(state.limitsRead.length, 1);
    assert.equal(state.limitsRead[0], fetchStub);
    await get('/api/account_limits', app.url);
    assert.equal(state.limitsRead.length, 1, 'served from the cache');
    state.limits = { mode: 'subscription', key: 'account-b', entries: [{ ...ENTRY, percent: 7 }] };
    const other = await get('/api/account_limits', app.url);
    assert.equal(other.body.limits[0].percent, 7, 'another credential is never served the first one\'s figures');
    assert.equal(state.limitsRead.length, 2);
  } finally {
    app.close();
  }
});

test('anything that is not a contract entry makes the report unavailable', async () => {
  const bad = [
    null, 'x', { ...ENTRY, kind: '' }, { ...ENTRY, percent: 42.5 }, { ...ENTRY, percent: 101 }, { ...ENTRY, percent: -1 },
    { ...ENTRY, severity: 3 }, { ...ENTRY, resets_at: 1 }, { ...ENTRY, model: {} },
  ];
  for (const [i, entry] of bad.entries()) {
    const app = await freshApp();
    try {
      state.limits = { mode: 'subscription', key: `bad-${i}`, entries: [ENTRY, entry] };
      assert.equal((await get('/api/account_limits', app.url)).status, 503, JSON.stringify(entry));
    } finally {
      app.close();
    }
  }
  const cases = [
    { mode: 'subscription', key: 'n', entries: null },
    { mode: 'subscription', key: 't', entries: () => { throw new Error('upstream down'); } },
    { mode: 'Sub scription', key: 'm', entries: [ENTRY] },
    { throws: true },
  ];
  for (const limits of cases) {
    const app = await freshApp();
    try {
      state.limits = limits;
      assert.equal((await get('/api/account_limits', app.url)).status, 503, JSON.stringify(limits));
    } finally {
      app.close();
    }
  }
});

// --- why the limits are unavailable ---------------------------------------------

// Runs `fn` against a fresh app and returns the account-limits lines it logged.
async function limitsLog(t, fn) {
  const lines = [];
  t.mock.method(console, 'error', (...args) => lines.push(args.join(' ')));
  const app = await freshApp();
  try {
    await fn(async (limits) => {
      state.limits = limits;
      return (await get('/api/account_limits', app.url)).status;
    });
  } finally {
    app.close();
  }
  return lines.filter((line) => line.includes('account limits'));
}

const failing = (message, key = 'k') => ({ mode: 'subscription', key, entries: () => { throw new Error(message); } });
const unavailable = (reason) => `[prompt] account limits unavailable: ${reason}`;

test('every way to an unavailable report says why in the log', async (t) => {
  const cases = [
    [null, 'no limits source'],
    [{ throws: true }, 'the limits source failed: neutral limits source failed'],
    [{ mode: 'Sub scription', key: 'm', entries: [ENTRY] }, 'the limits source gave an unknown mode'],
    [failing('HTTP 401'), 'read failed: HTTP 401'],
    [{ mode: 'subscription', key: 'n', entries: null }, 'read gave no list'],
  ];
  for (const [limits, reason] of cases) {
    const lines = await limitsLog(t, async (ask) => assert.equal(await ask(limits), 503));
    assert.deepEqual(lines, [unavailable(reason)]);
  }
});

test('a refused entry is logged by the rule it broke and its kind, never by its values', async (t) => {
  const secret = 'value-that-stays-out';
  const good = { ...ENTRY, severity: secret, resets_at: secret, model: secret };
  const cases = [
    [secret, 'an entry is not an object'],
    [{ ...good, kind: 7 }, 'an entry broke the kind rule'],
    [{ ...good, kind: `Not ${secret}` }, 'an entry broke the percent rule', { percent: 101 }],
    [{ ...good, percent: 4242 }, 'entry five_hour broke the percent rule'],
    [{ ...good, severity: 4242 }, 'entry five_hour broke the severity rule'],
    [{ ...good, resets_at: 4242 }, 'entry five_hour broke the resets_at rule'],
    [{ ...good, model: { secret } }, 'entry five_hour broke the model rule'],
  ];
  for (const [entry, reason, extra] of cases) {
    const bad = extra ? { ...entry, ...extra } : entry;
    const lines = await limitsLog(t, async (ask) => {
      assert.equal(await ask({ mode: 'subscription', key: 'k', entries: [ENTRY, bad] }), 503);
    });
    assert.deepEqual(lines, [unavailable(reason)]);
  }
});

test('a repeated reason is logged once, until it changes or a read succeeds', async (t) => {
  const lines = await limitsLog(t, async (ask) => {
    await ask(failing('HTTP 500'));
    await ask(failing('HTTP 500'));
    await ask(failing('HTTP 429'));
    await ask(failing('HTTP 500'));
    assert.equal(await ask({ mode: 'subscription', key: 'fine', entries: [ENTRY] }), 200);
    await ask(failing('HTTP 500'));
  });
  assert.deepEqual(lines, ['500', '429', '500', '500'].map((code) => unavailable(`read failed: HTTP ${code}`)));
});

test('what an error carries is not copied into the log', async (t) => {
  const key = 'credential-0123456789';
  const parse = () => JSON.parse('<html>body-that-stays-out</html>');
  const cases = [
    [{ mode: 'subscription', key, entries: parse }, 'read failed: the answer is not valid JSON'],
    [failing(`refused ${key}\nforged line`, key), 'read failed: refused *** forged line'],
    [failing('x'.repeat(500)), `read failed: ${'x'.repeat(200)}`],
  ];
  for (const [limits, reason] of cases) {
    const lines = await limitsLog(t, async (ask) => { await ask(limits); });
    assert.deepEqual(lines, [unavailable(reason)]);
  }
});

test('a key that fetch trims before quoting it is still masked', async (t) => {
  const key = 'FAKE-tok\nen-123\n';
  const entries = () => new Headers({ Authorization: `Bearer ${key}` });
  const lines = await limitsLog(t, async (ask) => { await ask({ mode: 'subscription', key, entries }); });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /read failed: .*\*\*\*/);
  assert.doesNotMatch(lines[0], /FAKE|tok|en-123/);
});

// --- cost -----------------------------------------------------------------------

test('an engine that does not report cost publishes no budget and audits the cost as unknown', async () => {
  const status = await get('/api/status');
  assert.equal('budget' in status.body, false);
  state.script.push(() => okOutcome({ costUsd: null, tokens: [{ model: 'm', input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }] }));
  const res = await fetch(`${base}/api/prompt`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'hi' }),
  });
  assert.equal(res.status, 200);
  assert.match(auditLines.at(-1), / tokens=m:1:2:0:0 cost=unknown$/);
});

test('an engine that reports cost publishes the budget and bills every run', async () => {
  adapter.descriptor.reportsCost = true;
  const app = createPromptApp({
    token: TOKEN, claudeBin: path.join(TMP, 'no-agent'), usageBin: path.join(TMP, 'no-usage'), haConfigured: false,
    model: '', workDir: TMP, addonVersion: 'reports', redact: (s) => s, audit: (l) => auditLines.push(l),
    dailyBudgetUsd: 5, runAgent: run,
  });
  const s = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  try {
    const url = `http://127.0.0.1:${s.address().port}`;
    state.script.push(() => okOutcome({ costUsd: 0.25 }));
    const res = await fetch(`${url}/api/prompt`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi' }),
    });
    assert.equal(res.status, 200);
    assert.match(auditLines.at(-1), / cost=\$0\.2500$/);
    assert.deepEqual((await get('/api/status', url)).body.budget, { limit: 5, spent: 0.25 });
  } finally {
    s.close();
  }
});

test('a spent budget answers a read with the notice that names the engine', async () => {
  adapter.descriptor.reportsCost = true;
  const app = createPromptApp({
    token: TOKEN, claudeBin: path.join(TMP, 'no-agent'), usageBin: path.join(TMP, 'no-usage'), haConfigured: false,
    model: '', workDir: TMP, addonVersion: 'reports', redact: (s) => s, audit: (l) => auditLines.push(l),
    dailyBudgetUsd: 0.2, runAgent: run, stateDir: path.join(TMP, 'spent-budget'),
  });
  const s = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  try {
    const url = `http://127.0.0.1:${s.address().port}`;
    const ask = () => fetch(`${url}/api/prompt`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi', language: 'de' }),
    });
    state.script.push(() => okOutcome({ costUsd: 0.25 }));
    assert.equal((await ask()).status, 200);
    const runs = state.runs.length;
    const res = await ask();
    assert.equal(res.status, 200);
    assert.match((await res.json()).text, /^Ich habe das heutige Neutral-Nutzungsbudget \(\$0\.2\) erreicht/);
    assert.equal(state.runs.length, runs, 'no run was started');
  } finally {
    s.close();
  }
});

// --- credentials ------------------------------------------------------------------

// Credential-shaped strings, assembled here so the file itself holds none.
const JWT_LIKE = ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIx', 'c2lnbmF0dXJl'].join('.');
const KEYS_LIKE = [
  ['sk', 'ant', 'api03', 'abcdefghijkl'].join('-'),
  ['sk', 'proj', 'abcdefghijklmnopqrstuvwx'].join('-'),
  ['sk', 'svcacct', 'abcdefghijklmnopqrstuvwx'].join('-'),
  ['sk', 'abcdefghijklmnopqrstuvwxyz0123'].join('-'),
];

test('every known credential shape is redacted for every engine, and the adapter can add more', () => {
  const core = buildRedactor([]);
  for (const key of KEYS_LIKE) assert.equal(core(`key ${key} end`), 'key [REDACTED] end', key);
  assert.equal(core(`token ${JWT_LIKE}`), 'token [REDACTED]');
  // An adapter's own shape is added, never needed for the known ones.
  assert.equal(core('neutral-key-ABCDEFGH1234'), 'neutral-key-ABCDEFGH1234');
  const withEngine = buildRedactor(['exact-secret-value'], adapter.prompt.secretPatterns);
  assert.equal(
    withEngine(`neutral-key-ABCDEFGH1234 and ${KEYS_LIKE[0]} and exact-secret-value`),
    '[REDACTED] and [REDACTED] and [REDACTED]',
  );
  // Short words that merely start like a key stay.
  assert.equal(core('ask-antelope sk-short'), 'ask-antelope sk-short');
});

test('the credential shapes must be global regular expressions', () => {
  const withPatterns = (secretPatterns) => ({ ...adapter, prompt: { ...adapter.prompt, secretPatterns } });
  assert.doesNotThrow(() => contract.validateAdapter(withPatterns([])));
  for (const bad of [[/x/], ['x'], /x/g, {}]) {
    assert.throws(() => contract.validateAdapter(withPatterns(bad)), /prompt\.secretPatterns/, String(bad));
  }
  const { secretPatterns, ...prompt } = adapter.prompt;
  assert.ok(secretPatterns);
  assert.doesNotThrow(() => contract.validateAdapter({ ...adapter, prompt }), 'the list is optional');
  assert.throws(() => contract.validateAdapter({ ...adapter, descriptor: { ...adapter.descriptor, reportsCost: 'yes' } }),
    /descriptor\.reportsCost must be a boolean/);
});
