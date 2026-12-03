'use strict';

// How the core judges the certificate Home Assistant Core presents over TLS
// (core-trust.js), through each of the three places that open such a connection:
// the relay's forwarded requests, the relay's own requests and the registry read
// over wss. The servers here are real TLS servers on loopback, with certificates
// made for the run; none carries the name the core dials them by.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { WebSocketServer } = require('ws');

const { createCoreTrust, trustSettings, certificateNotice, CERT_REFUSED } = require('../server/prompt/core-trust');
const { startCoreRelay, upstreamRefusal } = require('../server/prompt/core-relay');

let dir;
const certs = {};

function openssl(args) {
  execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
}

function newKey(name) {
  openssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${name}.key`]);
}

const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');

function made(name, chainFile = `${name}.crt`) {
  const cert = read(chainFile);
  return {
    cert,
    key: read(`${name}.key`),
    // As Node and openssl print it: upper-case, colon-separated.
    fingerprint: new crypto.X509Certificate(cert).fingerprint256,
  };
}

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-trust-'));
  for (const name of ['ca', 'signed', 'self', 'other']) newKey(name);
  openssl(['req', '-x509', '-new', '-key', 'ca.key', '-subj', '/CN=Test CA', '-days', '2', '-out', 'ca.crt']);
  openssl(['req', '-new', '-key', 'signed.key', '-subj', '/CN=home.example.org', '-out', 'signed.csr']);
  openssl(['x509', '-req', '-in', 'signed.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-out', 'signed.crt']);
  for (const name of ['self', 'other']) {
    openssl(['req', '-x509', '-new', '-key', `${name}.key`, '-subj', '/CN=home.example.org', '-days', '2', '-out', `${name}.crt`]);
  }
  // Certificates that name the home, as a public authority would issue them:
  // `ca` stands for the authorities Node trusts.
  const sans = {
    leaf: 'DNS:home.example.org,IP:192.0.2.7',
    renewed: 'DNS:home.example.org,IP:192.0.2.7',
    wider: 'DNS:home.example.org,IP:192.0.2.7,DNS:other.example.org',
    narrower: 'DNS:home.example.org',
    bare: '',
  };
  for (const [name, san] of Object.entries(sans)) {
    newKey(name);
    openssl(['req', '-new', '-key', `${name}.key`, '-subj', '/CN=home.example.org', '-out', `${name}.csr`]);
    const ext = [];
    if (san) {
      fs.writeFileSync(path.join(dir, `${name}.ext`), `subjectAltName=${san}\n`);
      ext.push('-extfile', `${name}.ext`);
    }
    openssl(['x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', ...ext, '-out', `${name}.crt`]);
    certs[name] = made(name);
  }
  // The same names, signed by nobody anyone trusts.
  newKey('twin');
  openssl(['req', '-x509', '-new', '-key', 'twin.key', '-subj', '/CN=home.example.org', '-addext', `subjectAltName=${sans.leaf}`, '-days', '2', '-out', 'twin.crt']);
  certs.twin = made('twin');
  certs.ca = read('ca.crt');
  certs.signed = made('signed');
  certs.self = made('self');
  certs.other = made('other');
});

after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** A fresh directory standing for /ssl, holding the given files. */
function sslDir(files = {}) {
  const root = fs.mkdtempSync(path.join(dir, 'ssl-'));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}

/** A stand-in for Core, over TLS or not, answering HTTP and the WebSocket API. */
async function withCore(identity, run) {
  const seen = [];
  const answer = (req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(req.url === '/api/states' ? '[]' : '{"jsonrpc":"2.0","id":1,"result":{}}');
    });
  };
  const server = identity ? https.createServer({ cert: identity.cert, key: identity.key }, answer) : http.createServer(answer);
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    ws.on('message', (data) => {
      const m = JSON.parse(data.toString('utf8'));
      if (m.type === 'auth') { ws.send('{"type":"auth_ok"}'); return; }
      seen.push(m.type);
      ws.send(JSON.stringify({ id: m.id, type: 'result', success: true, result: { 'light.den': { aliases: ['Den'] } } }));
    });
    ws.send('{"type":"auth_required"}');
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  try {
    return await run(`${identity ? 'https' : 'http'}://127.0.0.1:${server.address().port}`, seen);
  } finally {
    for (const c of wss.clients) c.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  }
}

// One request through each place that opens a connection to Core.
const SITES = {
  async 'a forwarded MCP request'(relay) {
    const bearer = relay.issue('run-1', { basenames: [], cameras: [] });
    const res = await fetch(`${relay.url}/api/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    });
    await res.text();
    assert.equal(res.status, 200);
  },
  async "the relay's own request"(relay) {
    assert.deepEqual(await relay.lookup('run-1').states(), []);
  },
  async 'the registry read over wss'(relay) {
    assert.deepEqual([...await relay.lookup('run-1').aliases(['light.den'])], [['light.den', ['Den']]]);
  },
};

/** Uses one site against a Core presenting `identity`; returns what was reported. */
async function useSite(site, identity, trustOptions) {
  const reported = [];
  const logged = [];
  await withCore(identity, async (origin, seen) => {
    const log = (line) => { logged.push(line); };
    const trust = createCoreTrust({ sslDir: sslDir(), log, notify: async (found) => { reported.push(found); }, ...trustOptions });
    const relay = await startCoreRelay({ coreOrigin: origin, haToken: 'token', trust, log });
    try {
      await SITES[site](relay);
      assert.equal(seen.length, 1, 'the request reached Core');
    } finally {
      relay.close();
    }
  });
  return { reported, warnings: logged.filter((line) => line.includes('certificate')) };
}

for (const site of Object.keys(SITES)) {
  test(`${site}: a chain to a trusted authority passes although the name cannot match`, async () => {
    const { reported, warnings } = await useSite(site, certs.signed, { ca: certs.ca });
    assert.deepEqual(reported, []);
    // Said once, as information: enforce would refuse it.
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^Home Assistant's certificate .* not bound to/);
    assert.match(warnings[0], /pin it with core_certificate_sha256 \(a pin has to be set again at every renewal\)/);
  });

  test(`${site}: a self-signed certificate found under the ssl directory passes`, async () => {
    const { reported } = await useSite(site, certs.self, { sslDir: sslDir({ 'fullchain.pem': certs.self.cert }) });
    assert.deepEqual(reported, []);
  });

  test(`${site}: an unknown certificate is reported with its fingerprint, and the connection still works`, async () => {
    const { reported, warnings } = await useSite(site, certs.self, { sslDir: sslDir({ 'fullchain.pem': certs.other.cert }) });
    assert.deepEqual(reported.map((r) => r.fingerprint), [certs.self.fingerprint]);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(certs.self.fingerprint), warnings[0]);
  });

  test(`${site}: the pinned certificate passes, in either spelling`, async () => {
    for (const pin of [certs.self.fingerprint, certs.self.fingerprint.replaceAll(':', '').toLowerCase()]) {
      const { reported } = await useSite(site, certs.self, { pin });
      assert.deepEqual(reported, []);
    }
  });

  test(`${site}: another certificate than the pinned one is reported`, async () => {
    const { reported } = await useSite(site, certs.self, { pin: certs.other.fingerprint });
    assert.deepEqual(reported.map((r) => r.fingerprint), [certs.self.fingerprint]);
  });

  test(`${site}: a plain http Core is not judged`, async () => {
    const { reported, warnings } = await useSite(site, null, {});
    assert.deepEqual(reported, []);
    assert.deepEqual(warnings, []);
  });
}

test('a chain to an authority nobody trusts is reported', async () => {
  const { reported } = await useSite("the relay's own request", certs.signed, {});
  assert.deepEqual(reported.map((r) => r.fingerprint), [certs.signed.fingerprint]);
});

test('a certificate is found anywhere in a bundle and in a subdirectory of the ssl directory', async () => {
  const root = sslDir({ 'proxy/live/chain.crt': `${certs.other.cert}\n${certs.self.cert}` });
  const { reported } = await useSite("the relay's own request", certs.self, { sslDir: root });
  assert.deepEqual(reported, []);
});

test('a missing ssl directory and unreadable certificate text report the certificate, not fail the request', async () => {
  const broken = sslDir({ 'bad.pem': '-----BEGIN CERTIFICATE-----\nnot one\n-----END CERTIFICATE-----\n' });
  for (const root of [path.join(dir, 'absent'), broken]) {
    const { reported } = await useSite("the relay's own request", certs.self, { sslDir: root });
    assert.equal(reported.length, 1);
  }
});

test('a certificate put under the ssl directory later is accepted without a restart', async () => {
  const root = sslDir();
  const reported = [];
  const trust = createCoreTrust({ sslDir: root, notify: async (found) => { reported.push(found); } });
  await withCore(certs.self, async (origin) => {
    fs.writeFileSync(path.join(root, 'fullchain.pem'), certs.self.cert);
    const relay = await startCoreRelay({ coreOrigin: origin, haToken: 'token', trust });
    try { await relay.lookup('run-1').states(); } finally { relay.close(); }
  });
  assert.deepEqual(reported, []);
});

test('one certificate is warned about once across connections; a notice that failed is raised again', async () => {
  const logged = [];
  let calls = 0;
  const trust = createCoreTrust({
    sslDir: sslDir(),
    log: (line) => { logged.push(line); },
    notify: async () => { calls += 1; if (calls === 1) throw new Error('Core is starting'); },
  });
  await withCore(certs.self, async (origin) => {
    const relay = await startCoreRelay({ coreOrigin: origin, haToken: 'token', trust });
    try {
      // The registry read opens a new connection every time.
      for (let i = 0; i < 3; i += 1) await SITES['the registry read over wss'](relay);
    } finally {
      relay.close();
    }
  });
  assert.equal(calls, 2);
  assert.equal(logged.filter((line) => line.includes(certs.self.fingerprint)).length, 1);
  assert.ok(logged.some((line) => line.includes('Core is starting')), logged.join('\n'));
});

/** A certificate's fingerprint as the notice file records it. */
const hex = (identity) => identity.fingerprint.replaceAll(':', '').toLowerCase();

/** Reads the registry (a new connection each time) through `trust` from a Core presenting `identity`. */
async function connect(trust, identity, times = 1) {
  await withCore(identity, async (origin) => {
    const relay = await startCoreRelay({ coreOrigin: origin, haToken: 'token', trust });
    try {
      for (let i = 0; i < times; i += 1) await SITES['the registry read over wss'](relay);
    } finally {
      relay.close();
    }
  });
}

/** A trust whose notice calls are recorded in order. */
function tracked(options, calls) {
  return createCoreTrust({
    sslDir: sslDir(),
    notify: async () => { calls.push('raise'); },
    withdraw: async () => { calls.push('dismiss'); },
    ...options,
  });
}

test('pinning the only reported certificate and restarting dismisses the notice, once', async () => {
  const noticeFile = path.join(sslDir(), 'notice');
  const calls = [];
  await connect(tracked({ noticeFile }, calls), certs.self);
  assert.deepEqual(calls, ['raise']);
  // The add-on restarts with the pin set.
  await connect(tracked({ noticeFile, pin: certs.self.fingerprint }, calls), certs.self, 3);
  assert.deepEqual(calls, ['raise', 'dismiss']);
  // And once more: nothing is left to dismiss.
  await connect(tracked({ noticeFile, pin: certs.self.fingerprint }, calls), certs.self);
  assert.deepEqual(calls, ['raise', 'dismiss']);
});

test('an unknown certificate seen once keeps its notice through the normal connections that follow', async () => {
  const noticeFile = path.join(sslDir(), 'notice');
  const calls = [];
  // The normal Core: a chain to a trusted authority.
  const trust = tracked({ noticeFile, ca: certs.ca }, calls);
  await connect(trust, certs.self);
  await connect(trust, certs.signed, 2);
  assert.deepEqual(calls, ['raise']);
  assert.equal(fs.readFileSync(noticeFile, 'utf8'), `${hex(certs.self)}\n`);
});

test('trusting another certificate than the reported one keeps the notice, also after a restart', async () => {
  const noticeFile = path.join(sslDir(), 'notice');
  const calls = [];
  await connect(tracked({ noticeFile }, calls), certs.self);
  await connect(tracked({ noticeFile, pin: certs.other.fingerprint }, calls), certs.other, 2);
  await connect(tracked({ noticeFile, sslDir: sslDir({ 'fullchain.pem': certs.other.cert }) }, calls), certs.other);
  assert.deepEqual(calls, ['raise']);
});

test('a chain to a trusted authority never dismisses, even for a certificate reported before', async () => {
  const noticeFile = path.join(sslDir(), 'notice');
  const calls = [];
  await connect(tracked({ noticeFile }, calls), certs.signed);
  await connect(tracked({ noticeFile, ca: certs.ca }, calls), certs.signed, 2);
  assert.deepEqual(calls, ['raise']);
});

/** A trust that records which certificate each notice is raised for. */
function shown(options, calls) {
  return createCoreTrust({
    sslDir: sslDir(),
    notify: async ({ fingerprint }) => { calls.push(fingerprint); },
    withdraw: async () => { calls.push('dismiss'); },
    ...options,
  });
}

test('trusting one of two reported certificates raises the notice for the other; trusting that one dismisses it', async () => {
  const noticeFile = path.join(sslDir(), 'notice');
  const calls = [];
  // A stranger answers once, then the user's own certificate, not yet trusted.
  const first = shown({ noticeFile }, calls);
  await connect(first, certs.other);
  await connect(first, certs.self);
  assert.deepEqual(calls, [certs.other.fingerprint, certs.self.fingerprint]);
  calls.length = 0;
  // The user pins their own and restarts.
  await connect(shown({ noticeFile, pin: certs.self.fingerprint }, calls), certs.self, 2);
  assert.deepEqual(calls, [certs.other.fingerprint]);
  assert.equal(fs.readFileSync(noticeFile, 'utf8'), `${hex(certs.other)}\n`);
  calls.length = 0;
  // After another restart the stranger's is still on record, until trusted too.
  await connect(shown({ noticeFile, pin: certs.other.fingerprint }, calls), certs.other, 2);
  assert.deepEqual(calls, ['dismiss']);
  assert.equal(fs.existsSync(noticeFile), false);
});

test('the notice raised again is for the certificate reported last', async () => {
  const noticeFile = path.join(sslDir(), 'notice');
  const root = sslDir();
  const calls = [];
  await connect(shown({ noticeFile }, calls), certs.signed);
  await connect(shown({ noticeFile }, calls), certs.other);
  // After a restart the first one is reported again, so it is the newest.
  const trust = shown({ noticeFile, sslDir: root }, calls);
  await connect(trust, certs.signed);
  await connect(trust, certs.self);
  calls.length = 0;
  fs.writeFileSync(path.join(root, 'fullchain.pem'), certs.self.cert);
  await connect(trust, certs.self);
  assert.deepEqual(calls, [certs.signed.fingerprint]);
});

test('a notice that could not be raised again for the others is retried', async () => {
  const noticeFile = path.join(sslDir(), 'notice');
  const root = sslDir();
  const calls = [];
  let failing = false;
  const trust = createCoreTrust({
    sslDir: root,
    noticeFile,
    notify: async ({ fingerprint }) => {
      if (failing) { failing = false; throw new Error('Core is restarting'); }
      calls.push(fingerprint);
    },
    withdraw: async () => { calls.push('dismiss'); },
  });
  await connect(trust, certs.other);
  await connect(trust, certs.self);
  calls.length = 0;
  failing = true;
  fs.writeFileSync(path.join(root, 'fullchain.pem'), certs.self.cert);
  await connect(trust, certs.self, 3);
  assert.deepEqual(calls, [certs.other.fingerprint]);
});

test('nothing is dismissed when nothing was warned about', async () => {
  const calls = [];
  await connect(tracked({ noticeFile: path.join(sslDir(), 'notice'), pin: certs.self.fingerprint }, calls), certs.self, 2);
  assert.deepEqual(calls, []);
});

test('the reported certificate put under the ssl directory dismisses the notice, and a later unknown one raises it again', async () => {
  const root = sslDir();
  const calls = [];
  const trust = tracked({ sslDir: root }, calls);
  await connect(trust, certs.self);
  fs.writeFileSync(path.join(root, 'fullchain.pem'), certs.self.cert);
  await connect(trust, certs.self, 2);
  fs.rmSync(path.join(root, 'fullchain.pem'));
  await connect(trust, certs.self);
  assert.deepEqual(calls, ['raise', 'dismiss', 'raise']);
});

test('a dismiss that failed is tried again at the next accepted connection', async () => {
  const root = sslDir();
  const logged = [];
  let dismissals = 0;
  const trust = createCoreTrust({
    sslDir: root,
    log: (line) => { logged.push(line); },
    withdraw: async () => { dismissals += 1; if (dismissals === 1) throw new Error('Core is restarting'); },
  });
  await connect(trust, certs.self);
  fs.writeFileSync(path.join(root, 'fullchain.pem'), certs.self.cert);
  await connect(trust, certs.self, 3);
  assert.equal(dismissals, 2);
  assert.ok(logged.some((line) => line.includes('Core is restarting')), logged.join('\n'));
});

test('a dismiss waits for the notice still being raised', async () => {
  const root = sslDir();
  const calls = [];
  let release;
  const held = new Promise((r) => { release = r; });
  const trust = createCoreTrust({
    sslDir: root,
    notify: async () => { await held; calls.push('raised'); },
    withdraw: async () => { calls.push('dismissed'); },
  });
  await connect(trust, certs.self);
  fs.writeFileSync(path.join(root, 'fullchain.pem'), certs.self.cert);
  await connect(trust, certs.self);
  assert.deepEqual(calls, []);
  release();
  await new Promise((r) => { setImmediate(r); });
  assert.deepEqual(calls, ['raised', 'dismissed']);
});

test('only the last 32 unknown certificates are remembered and recorded, the oldest forgotten first', () => {
  const logged = [];
  const noticeFile = path.join(sslDir(), 'notice');
  const trust = createCoreTrust({ sslDir: sslDir(), noticeFile, log: (line) => { logged.push(line); } });
  const show = (n) => trust.judge({
    authorized: false,
    authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT',
    getPeerCertificate: () => ({ fingerprint256: n.toString(16).padStart(64, '0') }),
  });
  for (let n = 0; n < 33; n += 1) show(n);
  const recorded = fs.readFileSync(noticeFile, 'utf8').trim().split('\n').map((line) => Number.parseInt(line, 16));
  assert.deepEqual(recorded, Array.from({ length: 32 }, (_, i) => i + 1));
  logged.length = 0;
  show(32);
  show(1);
  assert.deepEqual(logged, []);
  show(0);
  assert.equal(logged.length, 1);
});

test('a pin that is not a SHA-256 fingerprint is said so and pins nothing', async () => {
  const logged = [];
  createCoreTrust({ pin: 'AB:CD', log: (line) => { logged.push(line); } });
  assert.equal(logged.length, 1);
  assert.match(logged[0], /core_certificate_sha256/);
});

test('a relay that is given no trust still judges an https Core', async () => {
  const logged = [];
  await withCore(certs.self, async (origin) => {
    const relay = await startCoreRelay({ coreOrigin: origin, haToken: 'token', log: (line) => { logged.push(line); } });
    try { await relay.lookup('run-1').states(); } finally { relay.close(); }
  });
  assert.ok(logged.some((line) => line.includes(certs.self.fingerprint)), logged.join('\n'));
});

test('the notice has one id, names the fingerprint and says how to check it before pinning', () => {
  const notice = certificateNotice('AA:BB');
  assert.equal(notice.notification_id, 'agent_core_certificate');
  assert.ok(notice.message.includes('AA:BB'));
  assert.ok(notice.message.includes('core_certificate_sha256'));
  assert.ok(notice.message.includes('openssl x509'));
  assert.ok(notice.message.includes('dismiss it yourself'));
  assert.ok(notice.message.includes('every certificate'));
});

// ENFORCE: the certificate must belong to this home, or nothing is sent.
//   A. it is the pinned certificate; with no pin, a certificate under the ssl directory;
//   B. with no pin, its chain leads to an authority Node trusts AND it names
//      exactly what a certificate under the ssl directory names (a renewal);
//   C. anything else is refused, before a byte of the request leaves.

/** What an ENFORCE trust does with one certificate: 'accepted' or 'refused', and what it reported. */
async function enforced(identity, trustOptions) {
  const reported = [];
  const logged = [];
  let outcome;
  await withCore(identity, async (origin, seen) => {
    const log = (line) => { logged.push(line); };
    const trust = createCoreTrust({
      mode: 'enforce', sslDir: sslDir(), log, notify: async (found) => { reported.push(found); }, ...trustOptions,
    });
    const relay = await startCoreRelay({ coreOrigin: origin, haToken: 'token', trust, log });
    try {
      await relay.lookup('run-1').states();
      assert.equal(seen.length, 1);
      outcome = 'accepted';
    } catch (err) {
      assert.equal(err.code, CERT_REFUSED, err.stack);
      assert.equal(seen.length, 0);
      outcome = 'refused';
    } finally {
      relay.close();
    }
  });
  await new Promise((r) => { setImmediate(r); });
  return { outcome, reported, logged };
}

test('enforce A: the pinned certificate, or one under the ssl directory, is accepted', async () => {
  assert.equal((await enforced(certs.self, { pin: certs.self.fingerprint })).outcome, 'accepted');
  assert.equal((await enforced(certs.self, { sslDir: sslDir({ 'fullchain.pem': certs.self.cert }) })).outcome, 'accepted');
  assert.equal((await enforced(certs.leaf, { ca: certs.ca, sslDir: sslDir({ 'fullchain.pem': certs.leaf.cert }) })).outcome, 'accepted');
});

test('enforce B: a trusted chain naming exactly what the ssl directory names is accepted (a renewal not yet served)', async () => {
  const root = sslDir({ 'fullchain.pem': `${certs.renewed.cert}\n${certs.ca}` });
  assert.equal((await enforced(certs.leaf, { ca: certs.ca, sslDir: root })).outcome, 'accepted');
});

test('enforce C: a trusted chain alone is refused, and so are names that differ in any way', async () => {
  assert.equal((await enforced(certs.leaf, { ca: certs.ca })).outcome, 'refused');
  for (const held of [certs.wider, certs.narrower]) {
    assert.equal((await enforced(certs.leaf, { ca: certs.ca, sslDir: sslDir({ 'fullchain.pem': held.cert }) })).outcome, 'refused');
  }
  // Held certificate with more names, offered certificate with fewer: still not equal.
  assert.equal((await enforced(certs.narrower, { ca: certs.ca, sslDir: sslDir({ 'fullchain.pem': certs.leaf.cert }) })).outcome, 'refused');
});

test('enforce C: the same names without a trusted chain are refused', async () => {
  assert.equal((await enforced(certs.twin, { ca: certs.ca, sslDir: sslDir({ 'fullchain.pem': certs.leaf.cert }) })).outcome, 'refused');
});

test('enforce C: a certificate naming nothing is not bound by another that names nothing', async () => {
  const root = sslDir({ 'fullchain.pem': `${certs.signed.cert}\n${certs.ca}` });
  assert.equal((await enforced(certs.bare, { ca: certs.ca, sslDir: root })).outcome, 'refused');
});

test('enforce C: the pin is exclusive — a certificate under the ssl directory or a renewal does not pass beside another pin', async () => {
  const pin = certs.other.fingerprint;
  assert.equal((await enforced(certs.self, { pin, sslDir: sslDir({ 'fullchain.pem': certs.self.cert }) })).outcome, 'refused');
  assert.equal((await enforced(certs.leaf, { pin, ca: certs.ca, sslDir: sslDir({ 'fullchain.pem': certs.renewed.cert }) })).outcome, 'refused');
});

test('enforce: a refusal is logged as an ERROR once per certificate and reported as refused', async () => {
  const reported = [];
  const logged = [];
  const trust = createCoreTrust({
    mode: 'enforce', sslDir: sslDir(), log: (line) => { logged.push(line); }, notify: async (found) => { reported.push(found); },
  });
  await withCore(certs.self, async (origin) => {
    const relay = await startCoreRelay({ coreOrigin: origin, haToken: 'token', trust, log: () => {} });
    try {
      for (let i = 0; i < 2; i += 1) await assert.rejects(relay.lookup('run-1').states(), { code: CERT_REFUSED });
    } finally { relay.close(); }
  });
  await new Promise((r) => { setImmediate(r); });
  const errors = logged.filter((line) => line.startsWith('ERROR'));
  assert.equal(errors.length, 1, logged.join('\n'));
  assert.ok(errors[0].includes(certs.self.fingerprint), errors[0]);
  assert.deepEqual(reported, [{ fingerprint: certs.self.fingerprint, refused: true }]);
});

test('enforce: a certificate put under the ssl directory after a refusal is accepted without a restart and dismisses the notice', async () => {
  const root = sslDir();
  const calls = [];
  const trust = createCoreTrust({
    mode: 'enforce', sslDir: root, notify: async () => { calls.push('raise'); }, withdraw: async () => { calls.push('dismiss'); },
  });
  await withCore(certs.self, async (origin) => {
    const relay = await startCoreRelay({ coreOrigin: origin, haToken: 'token', trust });
    try {
      await assert.rejects(relay.lookup('run-1').states(), { code: CERT_REFUSED });
      fs.writeFileSync(path.join(root, 'fullchain.pem'), certs.self.cert);
      assert.deepEqual(await relay.lookup('run-1').states(), []);
    } finally { relay.close(); }
  });
  await new Promise((r) => { setImmediate(r); });
  assert.deepEqual(calls, ['raise', 'dismiss']);
});

test('warn: a certificate ENFORCE would refuse but a trusted chain lets through is said so once, without a notice', async () => {
  const cases = [
    [certs.leaf, { ca: certs.ca }, /not bound to/],
    [certs.leaf, { ca: certs.ca, pin: certs.other.fingerprint }, /not the pinned certificate/],
    [certs.self, { pin: certs.other.fingerprint, sslDir: sslDir({ 'fullchain.pem': certs.self.cert }) }, /not the pinned certificate/],
  ];
  for (const [identity, options, says] of cases) {
    const reported = [];
    const logged = [];
    const trust = createCoreTrust({ sslDir: sslDir(), log: (line) => { logged.push(line); }, notify: async (found) => { reported.push(found); }, ...options });
    await withCore(identity, async (origin) => {
      const relay = await startCoreRelay({ coreOrigin: origin, haToken: 'token', trust, log: () => {} });
      try {
        for (let i = 0; i < 2; i += 1) assert.deepEqual(await relay.lookup('run-1').states(), []);
      } finally { relay.close(); }
    });
    assert.deepEqual(reported, []);
    const lines = logged.filter((line) => line.includes(identity.fingerprint));
    assert.equal(lines.length, 1, logged.join('\n'));
    assert.match(lines[0], says);
    assert.match(lines[0], /core_certificate_check/);
    assert.doesNotMatch(lines[0], /^(WARNING|ERROR)/);
  }
  // Bound by a renewal: nothing to say.
  const logged = [];
  const trust = createCoreTrust({ ca: certs.ca, sslDir: sslDir({ 'fullchain.pem': certs.renewed.cert }), log: (line) => { logged.push(line); } });
  await withCore(certs.leaf, async (origin) => {
    const relay = await startCoreRelay({ coreOrigin: origin, haToken: 'token', trust, log: () => {} });
    try { await relay.lookup('run-1').states(); } finally { relay.close(); }
  });
  assert.deepEqual(logged, []);
});

test('an unknown mode is said so and enforced', async () => {
  const logged = [];
  const trust = createCoreTrust({ mode: 'off', sslDir: sslDir(), log: (line) => { logged.push(line); } });
  assert.match(logged[0], /^ERROR: core_certificate_check/);
  await withCore(certs.self, async (origin) => {
    const relay = await startCoreRelay({ coreOrigin: origin, haToken: 'token', trust });
    try { await assert.rejects(relay.lookup('run-1').states(), { code: CERT_REFUSED }); } finally { relay.close(); }
  });
});

test('a mode option that is not text is said so and enforced; an absent or empty one is warn', async () => {
  for (const value of [true, 1, {}, [], 'off']) {
    const logged = [];
    const trust = createCoreTrust({ ...trustSettings({ core_certificate_check: value }), sslDir: sslDir(), log: (line) => { logged.push(line); } });
    assert.match(logged[0] ?? '', /^ERROR: core_certificate_check/, `mode ${JSON.stringify(value)}`);
    await withCore(certs.self, async (origin) => {
      const relay = await startCoreRelay({ coreOrigin: origin, haToken: 'token', trust });
      try { await assert.rejects(relay.lookup('run-1').states(), { code: CERT_REFUSED }); } finally { relay.close(); }
    });
  }
  for (const options of [{}, { core_certificate_check: '' }, { core_certificate_check: ' ' }, { core_certificate_check: null }]) {
    const logged = [];
    createCoreTrust({ ...trustSettings(options), sslDir: sslDir(), log: (line) => { logged.push(line); } });
    assert.deepEqual(logged, [], JSON.stringify(options));
  }
  // A pin that is not text is not a fingerprint either.
  const logged = [];
  createCoreTrust({ ...trustSettings({ core_certificate_sha256: 1234 }), sslDir: sslDir(), log: (line) => { logged.push(line); } });
  assert.match(logged[0] ?? '', /^ERROR: core_certificate_sha256/);
});

test('a DER certificate in a .cer file under the ssl directory binds; another one does not', async () => {
  const der = (identity) => new crypto.X509Certificate(identity.cert).raw;
  for (const [held, bound] of [[certs.self, true], [certs.other, false]]) {
    const trust = createCoreTrust({ mode: 'enforce', sslDir: sslDir({ 'certs/home.cer': der(held) }) });
    await withCore(certs.self, async (origin) => {
      const relay = await startCoreRelay({ coreOrigin: origin, haToken: 'token', trust });
      try {
        if (bound) assert.deepEqual(await relay.lookup('run-1').states(), []);
        else await assert.rejects(relay.lookup('run-1').states(), { code: CERT_REFUSED });
      } finally { relay.close(); }
    });
  }
});

// Nothing of a refused request reaches the server: not its headers, not the
// token. The server counts the decrypted bytes it reads on each connection.

/** A TLS server that answers any HTTP request with `[]` and drops a WebSocket upgrade; it records what it read. */
async function withCountingCore(identity, run) {
  const connections = [];
  let connected;
  const firstConnection = new Promise((r) => { connected = r; });
  const server = tls.createServer({ cert: identity.cert, key: identity.key }, (socket) => {
    const entry = connections.at(-1);
    socket.on('error', () => {});
    socket.on('data', (data) => {
      entry.bytes += data.length;
      entry.text += data.toString('latin1');
      if (!entry.text.includes('\r\n\r\n') || entry.answered) return;
      entry.answered = true;
      if (/^upgrade: websocket/im.test(entry.text)) socket.destroy();
      else socket.end('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n[]');
    });
  });
  server.on('connection', (raw) => {
    const entry = { bytes: 0, text: '', answered: false, closed: new Promise((r) => { raw.once('close', r); }) };
    connections.push(entry);
    connected();
  });
  server.on('tlsClientError', () => {});
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  try {
    await run(`https://127.0.0.1:${server.address().port}`);
    // Every connection the request made has ended: what it carried has been read.
    await firstConnection;
    await Promise.all(connections.map((c) => c.closed));
    return connections;
  } finally {
    server.close();
  }
}

// The three places that send the Home Assistant token, and how each says it was refused.
const TOKEN_SITES = {
  async 'a forwarded MCP request'(relay) {
    const bearer = relay.issue('run-1', { basenames: [], cameras: [] });
    const res = await fetch(`${relay.url}/api/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    });
    const body = await res.text();
    return res.status === 502 && JSON.parse(body).error === 'core certificate refused' ? CERT_REFUSED : `${res.status} ${body}`;
  },
  async "the relay's own request"(relay) {
    try { await relay.lookup('run-1').states(); return 'sent'; } catch (err) { return err.code || err.message; }
  },
  async 'the registry read over wss'(relay) {
    try { await relay.lookup('run-1').aliases(['light.den']); return 'sent'; } catch (err) { return err.code || err.message; }
  },
};

/** One request through `site` against an unknown self-signed Core; what the caller got and what the server read. */
async function countedRequest(site, trust) {
  let got;
  const connections = await withCountingCore(certs.self, async (origin) => {
    const relay = await startCoreRelay({ coreOrigin: origin, haToken: 'token', trust });
    try { got = await TOKEN_SITES[site](relay); } finally { relay.close(); }
  });
  return { got, bytes: connections.reduce((n, c) => n + c.bytes, 0), text: connections.map((c) => c.text).join('') };
}

/** core-trust.js with the refusal deferred by one turn of the event loop: the broken form the counter must catch. */
function deferredDestroyTrust() {
  const source = fs.readFileSync(require.resolve('../server/prompt/core-trust'), 'utf8');
  const marker = 'socket.destroy(refusal());';
  assert.equal(source.split(marker).length, 2, 'the refusal is made at exactly one place');
  const file = path.join(fs.mkdtempSync(path.join(dir, 'deferred-')), 'core-trust.js');
  fs.writeFileSync(file, source.replace(marker, 'setImmediate(() => socket.destroy(refusal()));'));
  return require(file).createCoreTrust;
}

for (const site of Object.keys(TOKEN_SITES)) {
  test(`${site}: a refused certificate gets not one byte of the request, and the caller is told it was refused`, async () => {
    const { got, bytes } = await countedRequest(site, createCoreTrust({ mode: 'enforce', sslDir: sslDir() }));
    assert.equal(got, CERT_REFUSED);
    assert.equal(bytes, 0);
  });

  test(`${site}: calibration — warn sends the request, and a refusal deferred by one tick lets it out`, async () => {
    const warned = await countedRequest(site, createCoreTrust({ sslDir: sslDir() }));
    assert.ok(warned.bytes > 0, 'warn: the server read the request');
    const late = await countedRequest(site, deferredDestroyTrust()({ mode: 'enforce', sslDir: sslDir() }));
    assert.ok(late.bytes > 0, 'deferred: the server read the request');
    if (site !== 'the registry read over wss') {
      // Over the WebSocket the token goes in a later message; over HTTP it is a header.
      assert.match(warned.text, /authorization: Bearer token/i);
      assert.match(late.text, /authorization: Bearer token/i);
    }
  });
}

/** `trust` with the judge's read of each socket's certificate throwing: a judge that cannot judge. */
function unreadableCertificates(trust) {
  const { agent } = trust.options;
  const createConnection = agent.createConnection.bind(agent);
  agent.createConnection = (options, callback) => {
    const socket = createConnection(options, callback);
    const peerCertificate = socket.getPeerCertificate.bind(socket);
    // Node's own handshake code reads the detailed form; only the judge's plain read fails.
    socket.getPeerCertificate = (detailed) => {
      if (detailed) return peerCertificate(detailed);
      throw new Error('certificate unreadable');
    };
    return socket;
  };
  return trust;
}

for (const mode of ['warn', 'enforce']) {
  test(`${mode}: a judge that throws refuses the connection, sends nothing and says so; the process lives on`, async () => {
    for (const site of Object.keys(TOKEN_SITES)) {
      const logged = [];
      const trust = unreadableCertificates(createCoreTrust({ mode, sslDir: sslDir(), log: (line) => { logged.push(line); } }));
      const { got, bytes } = await countedRequest(site, trust);
      assert.equal(got, CERT_REFUSED, site);
      assert.equal(bytes, 0, site);
      assert.match(logged.join('\n'), /^ERROR: Home Assistant's certificate could not be judged \(certificate unreadable\)/m, site);
    }
  });
}

// What the read is ended under: the refusal each site met is named a refused
// certificate, the one a person has to fix. The forwarded request marks its run
// (the run is live); a lookup comes after the run, and its error says it.
const REFUSAL_OF = {
  async 'a forwarded MCP request'(relay) {
    await TOKEN_SITES['a forwarded MCP request'](relay);
    return relay.refusal('run-1');
  },
  async "the relay's own request"(relay) {
    try { await relay.lookup('run-1').states(); return null; } catch (error) { return upstreamRefusal({ error }); }
  },
  async 'the registry read over wss'(relay) {
    try { await relay.lookup('run-1').aliases(['light.den']); return null; } catch (error) { return upstreamRefusal({ error }); }
  },
};

for (const site of Object.keys(REFUSAL_OF)) {
  test(`${site}: a refused certificate is the refusal core-certificate-refused; a connected one is none`, async () => {
    for (const [mode, expected] of [['enforce', { reason: 'core-certificate-refused' }], ['warn', null]]) {
      let refusal;
      await withCountingCore(certs.self, async (origin) => {
        const relay = await startCoreRelay({ coreOrigin: origin, haToken: 'token', trust: createCoreTrust({ mode, sslDir: sslDir() }) });
        try { refusal = await REFUSAL_OF[site](relay); } finally { relay.close(); }
      });
      assert.deepEqual(refusal, expected, mode);
    }
  });
}

test('the refused notice says nothing was sent, names the mode, and that a set pin is the only rule', () => {
  const warned = certificateNotice('AA:BB');
  const refused = certificateNotice('AA:BB', { refused: true });
  assert.equal(refused.notification_id, warned.notification_id);
  assert.match(refused.title, /was refused/);
  assert.match(refused.message, /Nothing was sent/);
  assert.match(refused.message, /`core_certificate_check` is `enforce`/);
  assert.match(refused.message, /accepts that certificate only/);
  assert.ok(refused.message.includes('AA:BB'));
  for (const notice of [warned, refused]) assert.doesNotMatch(notice.message, /later version/);
});
