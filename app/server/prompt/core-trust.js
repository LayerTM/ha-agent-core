'use strict';

// Whether the certificate Home Assistant Core presents is the one this home
// means to present. Every TLS connection to Core takes its options from here,
// and the decision is made once, here, for all of them.
//
// The name in Core's certificate is the one users type from outside, while the
// core dials `homeassistant` over the add-on network (core-target.js), so the
// name the core dials is never checked. The certificate is BOUND to this home
// when:
//   A. a pin is set and it is the pinned certificate; with no pin, it is, byte
//      for byte, a certificate found under the ssl directory;
//   B. no pin is set, its chain leads to an authority Node trusts, and it names
//      exactly the names (DNS and IP) that a certificate under the ssl directory
//      names: the renewal Core has not loaded yet.
// A set pin is the only rule: the user named one certificate.
//
// Mode `warn` (the default) connects as before: to a bound certificate, to one
// whose chain leads to a trusted authority, and to the pinned certificate or one
// under the ssl directory. Any other is logged and reported, and the connection
// is still made. A certificate a trusted chain lets through but `enforce` would
// refuse is said so once in the log. Mode `enforce` connects to a bound
// certificate only. Any other is refused: the socket is destroyed inside the
// handshake's own event, before the request that waits on it writes a byte, and
// only then is the refusal logged and reported.
//
// A reported certificate is answered only when the user trusts that very one, by
// the pin or the ssl directory. While others are unanswered the report is raised
// again for the newest of them; after the last one it is withdrawn. No other
// connection touches it: an unaccepted certificate that was there for a moment
// is not to vanish from sight with the next normal one, or with another the user
// trusts.

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');

const SSL_DIR = '/ssl';
const PIN_OPTION = 'core_certificate_sha256';
const MODE_OPTION = 'core_certificate_check';
const MODES = new Set(['warn', 'enforce']);
// The code of the error a refused connection fails with.
const CERT_REFUSED = 'CORE_CERT_REFUSED';
const NOTICE_ID = 'agent_core_certificate';
const CERT_FILE_RE = /\.(pem|crt|cer)$/i;
const CERT_BLOCK_RE = /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g;
// Bounds on the search of the ssl directory, far past any real one.
const MAX_DEPTH = 3;
const MAX_ENTRIES = 500;
const MAX_FILE_BYTES = 256 * 1024;
// How many unaccepted certificates are remembered as already reported.
const MAX_REMEMBERED = 32;

/** The fingerprints a notice file records, none if it cannot be read. */
function recordedFingerprints(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').map(normalFingerprint).filter(Boolean).slice(-MAX_REMEMBERED);
  } catch {
    return [];
  }
}

/** Adds to a set that keeps only its newest `MAX_REMEMBERED` entries. */
function remember(set, value) {
  set.add(value);
  if (set.size > MAX_REMEMBERED) set.delete(set.values().next().value);
}

/** A SHA-256 fingerprint as 64 lower-case hex digits, or '' for anything else. */
function normalFingerprint(value) {
  const hex = String(value).replace(/[\s:]/g, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : '';
}

/** A normalised fingerprint as Node and openssl print it. */
function printedFingerprint(hex) {
  return hex.toUpperCase().match(/../g).join(':');
}

/**
 * One file's certificates: its PEM blocks, or, in a file without one, the single
 * DER certificate it is. Private keys are never read.
 */
function fileCertificates(file) {
  const found = [];
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return found;
    const bytes = fs.readFileSync(file);
    const blocks = bytes.toString('latin1').match(CERT_BLOCK_RE);
    for (const block of blocks || [bytes]) {
      try { found.push(new crypto.X509Certificate(block)); } catch { /* not a certificate */ }
    }
  } catch { /* unreadable: it vouches for nothing */ }
  return found;
}

/** Whether `test` holds for a certificate under `root`; the search stops at the first. */
function anyUnder(root, test) {
  let left = MAX_ENTRIES;
  const search = (dir, depth) => {
    let names;
    try { names = fs.readdirSync(dir).sort(); } catch { return false; }
    for (const name of names) {
      if (left === 0) return false;
      left -= 1;
      const file = path.join(dir, name);
      let isDirectory;
      try { isDirectory = fs.statSync(file).isDirectory(); } catch { continue; }
      if (isDirectory) {
        if (depth < MAX_DEPTH && search(file, depth + 1)) return true;
      } else if (CERT_FILE_RE.test(name) && !/privkey/i.test(name) && fileCertificates(file).some(test)) {
        return true;
      }
    }
    return false;
  };
  return search(root, 0);
}

const SAN_ENTRY_RE = /([A-Za-z ]+):("(?:[^"\\]|\\.)*"|[^,]*)(?:, |$)/g;

/**
 * The DNS names and IP addresses a certificate's subject alternative names hold,
 * as one sorted string; '' for none, and for an authority's certificate.
 */
function namedHosts(isAuthority, subjectAltName) {
  if (isAuthority || !subjectAltName) return '';
  const names = new Set();
  for (const [, type, value] of subjectAltName.matchAll(SAN_ENTRY_RE)) {
    if (type === 'DNS') names.add(`DNS:${value.toLowerCase()}`);
    else if (type === 'IP Address') names.add(`IP:${value.toLowerCase()}`);
  }
  return [...names].sort().join(',');
}

/**
 * The Home Assistant notification for a certificate that was not accepted
 * (`warn`) or was refused (`enforce`).
 */
function certificateNotice(fingerprint, { refused = false } = {}) {
  return {
    notification_id: NOTICE_ID,
    title: refused ? "Home Assistant's certificate was refused" : "Home Assistant's certificate could not be verified",
    message: [
      refused
        ? 'The add-on refused to connect to Home Assistant over TLS: the certificate it was shown is not one this home'
          + ` trusts, and the add-on option \`${MODE_OPTION}\` is \`enforce\`. Nothing was sent, and the agent's Home`
          + ' Assistant tools fail until this is fixed.'
        : 'The add-on connected to Home Assistant over TLS and could not verify the certificate it was shown.'
          + ` It still connects, because the add-on option \`${MODE_OPTION}\` is \`warn\`; set to \`enforce\`, it would refuse.`,
      `SHA-256 fingerprint of the certificate shown: ${fingerprint}`,
      'First check that this is your certificate: run `openssl x509 -noout -fingerprint -sha256 -in fullchain.pem`'
      + ' on the certificate file Home Assistant uses. If the fingerprints match, either keep that file under `/ssl`'
      + ` or set the add-on option \`${PIN_OPTION}\` to the fingerprint, and restart the add-on.`
      + ` While \`${PIN_OPTION}\` is set, \`enforce\` accepts that certificate only.`
      + ' If they do not match, do not pin it: something else is answering as Home Assistant.',
      'This notification is removed once you have trusted every certificate it reported in one of those two ways; when'
      + ' you trust one and others remain, it shows another of them. You can also dismiss it yourself.',
    ].join('\n\n'),
  };
}

/**
 * The `mode` and `pin` of `createCoreTrust`, as the add-on options give them. An
 * absent option, or an empty one, is unset; any other value, text or not, is
 * passed on as text, so that one that is not a mode or a fingerprint is said so.
 */
function trustSettings(options) {
  const text = (value) => {
    if (value === undefined || value === null) return '';
    return typeof value === 'string' ? value.trim() : JSON.stringify(value);
  };
  return { mode: text(options[MODE_OPTION]), pin: text(options[PIN_OPTION]) };
}

/**
 * The trust applied to Core's certificate. `options` goes into every request
 * made to Core over TLS (`https.request`, `new WebSocket`).
 *
 * @param {object} [opts]
 * @param {string} [opts.mode]  `warn` (the default) or `enforce`, as the options
 *   give it; any other value is said so and enforced.
 * @param {string} [opts.pin]  The pinned SHA-256 fingerprint, as the options give it.
 * @param {string} [opts.sslDir]
 * @param {string} [opts.ca]  Authorities to trust instead of Node's own.
 * @param {(line: string) => void} [opts.log]
 * @param {(found: {fingerprint: string, refused: boolean}) => Promise<void>} [opts.notify]  Tells
 *   the user; one that rejects is tried again at the next connection.
 * @param {() => Promise<void>} [opts.withdraw]  Takes that notice back. If it, or
 *   raising the notice again for another certificate, rejects, it is tried again
 *   when the trusted certificate next connects.
 * @param {string} [opts.noticeFile]  Holds the reported fingerprints not yet
 *   trusted, one per line, the newest last, so that this holds across restarts.
 */
function createCoreTrust({
  mode = '', pin = '', sslDir = SSL_DIR, ca, log = () => {}, notify = async () => {}, withdraw = async () => {}, noticeFile = '',
} = {}) {
  const chosen = String(mode).trim().toLowerCase() || 'warn';
  if (!MODES.has(chosen)) log(`ERROR: ${MODE_OPTION} is neither warn nor enforce — enforcing`);
  const enforce = chosen !== 'warn';
  const pinned = normalFingerprint(pin);
  if (pin && !pinned) log(`ERROR: ${PIN_OPTION} is not a SHA-256 fingerprint (64 hex digits, colons optional) — it is ignored`);

  // Certificates already logged as unaccepted or refused, and as let through by a chain only.
  const warned = new Set();
  const noted = new Set();
  const told = new Set();

  // The reported certificates the user has not trusted, the newest last.
  const reported = new Set(noticeFile ? recordedFingerprints(noticeFile) : []);
  // The notice calls run one after another: a withdrawal never overtakes the
  // notice it takes back.
  let calls = Promise.resolve();

  function save() {
    if (!noticeFile) return;
    try {
      if (reported.size) fs.writeFileSync(noticeFile, [...reported].map((line) => `${line}\n`).join(''), { mode: 0o600 });
      else fs.rmSync(noticeFile, { force: true });
    } catch (err) {
      log(`the state of the certificate notice could not be saved: ${err.message}`);
    }
  }

  function raise(shown) {
    remember(told, shown);
    return notify({ fingerprint: shown, refused: enforce }).catch((err) => {
      told.delete(shown);
      throw err;
    });
  }

  /** The user trusts this certificate: whatever it was reported for is answered. */
  function trusted(fingerprint) {
    if (!reported.delete(fingerprint)) return;
    save();
    told.delete(printedFingerprint(fingerprint));
    const newest = [...reported].at(-1);
    if (!newest) told.clear();
    calls = calls.then(() => (newest ? raise(printedFingerprint(newest)) : withdraw())).catch((err) => {
      // Back as the oldest, so that its next connection does this again.
      const since = [...reported];
      reported.clear();
      for (const each of [fingerprint, ...since]) remember(reported, each);
      save();
      log(`the certificate notice could not be ${newest ? 'raised again' : 'dismissed'}: ${err.message}`);
    });
  }

  /** Rules A and B: whether the certificate `socket` was shown belongs to this home. */
  function bound(socket, peer, fingerprint) {
    if (!fingerprint) return false;
    if (pinned) return fingerprint === pinned;
    const hosts = socket.authorized ? namedHosts(peer.ca, peer.subjectaltname) : '';
    return anyUnder(sslDir, (held) => normalFingerprint(held.fingerprint256) === fingerprint
      || (hosts !== '' && namedHosts(held.ca, held.subjectAltName) === hosts));
  }

  /** Whatever is to be said about a certificate that was not accepted, or refused. */
  function report(shown, fingerprint, why) {
    if (!warned.has(shown)) {
      remember(warned, shown);
      log(enforce
        ? `ERROR: Home Assistant's certificate was refused (${why}); SHA-256 fingerprint ${shown}. Nothing was sent.`
          + ` Keep this certificate under ${sslDir} or pin it with ${PIN_OPTION}, after checking it is yours`
          + `${pinned ? `; while ${PIN_OPTION} is set, only the pinned certificate is accepted` : ''}`
        : `WARNING: Home Assistant's certificate could not be verified (${why}); SHA-256 fingerprint ${shown}.`
          + ` Connecting anyway, as ${MODE_OPTION} is warn.`
          + ` Keep this certificate under ${sslDir} or pin it with ${PIN_OPTION}, after checking it is yours`);
    }
    if (told.has(shown)) return;
    if (fingerprint) {
      // Moved to the end: the notice now shows this one.
      reported.delete(fingerprint);
      remember(reported, fingerprint);
      save();
    }
    // Marked now: the next connection may come before the call is made.
    remember(told, shown);
    calls = calls.then(() => raise(shown)).catch((err) => {
      log(`the certificate notice could not be raised: ${err.message}`);
    });
  }

  // The one place a connection is refused.
  function refuse(socket) {
    socket.destroy(refusal());
  }

  function refusal() {
    return Object.assign(new Error('core certificate refused'), { code: CERT_REFUSED });
  }

  // Runs in the socket's `secureConnect` event, before the request waiting on it
  // has written anything, and decides without waiting for anything: a refused
  // socket is destroyed before this returns, so no byte of the request, and
  // never the token, is sent. Everything else comes after. A judge that cannot
  // judge refuses, in either mode: the throw ends the connection, not the process.
  function judge(socket) {
    try {
      decide(socket);
    } catch (err) {
      refuse(socket);
      try {
        log(`ERROR: Home Assistant's certificate could not be judged (${err.message}); the connection was refused`);
      } catch { /* the refusal stands even if it cannot be logged */ }
    }
  }

  function decide(socket) {
    const peer = socket.getPeerCertificate() || {};
    const shown = peer.fingerprint256 || '';
    const fingerprint = normalFingerprint(shown);
    if (bound(socket, peer, fingerprint)) { trusted(fingerprint); return; }
    if (enforce) {
      refuse(socket);
      report(shown, fingerprint, socket.authorized ? (pinned ? 'not the pinned certificate' : `not bound to ${sslDir}`) : socket.authorizationError);
      return;
    }
    // Accepted by `warn` alone: a trusted chain, or, beside a pin naming another
    // certificate, a certificate under the ssl directory.
    const underSsl = !socket.authorized && fingerprint !== ''
      && anyUnder(sslDir, (held) => normalFingerprint(held.fingerprint256) === fingerprint);
    if (socket.authorized || underSsl) {
      if (underSsl) trusted(fingerprint);
      if (!noted.has(shown)) {
        remember(noted, shown);
        log(`Home Assistant's certificate (SHA-256 fingerprint ${shown}) is accepted because ${MODE_OPTION} is warn,`
          + ` but ${pinned ? `it is not the pinned certificate; with enforce, only the one ${PIN_OPTION} names is accepted`
            : `it is not bound to ${sslDir}; with enforce it would be refused. To bind it, keep its certificate file`
              + ` under ${sslDir} (its renewals are then accepted by the names they carry) or pin it with ${PIN_OPTION}`
              + ' (a pin has to be set again at every renewal)'}`);
      }
      return;
    }
    report(shown, fingerprint, socket.authorizationError);
  }

  class CoreAgent extends https.Agent {
    createConnection(options, callback) {
      // Node's own verdict on the chain is read after the handshake, by `judge`:
      // it must not end the connection, and the name is not part of it.
      const socket = /** @type {import('node:tls').TLSSocket} */ (super.createConnection({
        ...options, ...(ca ? { ca } : {}), rejectUnauthorized: false, checkServerIdentity: () => undefined,
      }, callback));
      socket.once('secureConnect', () => judge(socket));
      return socket;
    }
  }
  // As the default agent connects, except that no TLS session is resumed: every
  // new connection shows its certificate and is judged.
  const agent = new CoreAgent({ keepAlive: true, scheduling: 'lifo', timeout: 5000, maxCachedSessions: 0 });

  return { options: { agent }, judge };
}

module.exports = { createCoreTrust, trustSettings, certificateNotice, NOTICE_ID, CERT_REFUSED };
