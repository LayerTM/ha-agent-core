'use strict';

// HTTP layer of the prompt server. Middleware order is the security design
// (research §3): IP guard → bearer auth → body caps/schema → rate limit →
// concurrency semaphore → run Claude → output cap + redaction → audit.

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const {
  ipAllowed, tokenMatches, sanitizePrompt, sanitizeId,
  validateIntents, validateMemory, validateArea, factText, MEMORY_MAX_BYTES, redactDeep, sha12, streamableEnd,
} = require('./security');
const { adapter, branding, REFUSED_CREDENTIALS } = require('../adapter-contract');
const {
  langOf, DEGRADE_TEXT, budgetNotice, refusalNotice, targetNotice,
} = require('./notices');
const { upstreamRefusal } = require('./core-relay');
const { resolveAnswer, entityIdsIn } = require('./targets');
const { createHistoryStore } = require('./history');
const { webGrant } = require('./web');

const { run, TIMEOUT_MS, safeLangTag, READ_HA_BASENAMES } = require('./run');
const { execute } = require('./execute');
const { CAMERA_ENTITY_RE, validateCameras } = require('./camera-tool');
const { fetchSnapshot, resizeSnapshot } = require('./snapshot');

const MAX_PROMPT_BYTES = 8 * 1024;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_CONCURRENT_RUNS = 2;
// The body fields POST /api/prompt accepts. /api/status publishes this same set
// as `request_fields`, so a client sends a field only where it is accepted.
// Every error answer of this server: its status, a stable code clients can map,
// and the message it has always carried. A message given where it is sent (it
// names the field) replaces the fixed one.
/** @type {Record<string, [number, string]>} */
const ERRORS = {
  forbidden: [403, 'forbidden'],
  unauthorized: [401, 'unauthorized'],
  not_found: [404, 'not found'],
  invalid_json: [400, 'invalid JSON body'],
  unreadable_body: [400, 'request body could not be read'],
  body_too_large: [413, 'body too large'],
  invalid_body: [400, 'body must be a JSON object'],
  unknown_field: [400, 'unknown field'],
  invalid_field: [400, 'invalid field'],
  mode_mismatch: [400, 'field not valid in this mode'],
  invalid_intents: [400, 'invalid intents'],
  prompt_too_large: [413, `prompt too large (max ${MAX_PROMPT_BYTES / 1024} KB)`],
  memory_too_large: [400, `memory too large (max ${MEMORY_MAX_BYTES / 1024} KB of fact text)`],
  confirmation_required: [403, 'sensitive action requires explicit confirmation'],
  rate_limited: [429, 'rate limited'],
  write_unavailable: [503, 'write mode unavailable: no HA MCP configured (set an HA token in the add-on options)'],
  // A read asked for the web. Two causes, two fixes: the add-on's options turn
  // the web off, or the engine has no web tool this configuration can use.
  web_disabled: [403, 'web reads are turned off in the add-on options'],
  web_unsupported: [501, 'this engine offers no web tool for this configuration'],
  // A DIFFERENT cause with a different fix, so a different code: the record of
  // what is done to a home cannot be written, so nothing is allowed to act.
  // The errno is published beside it (`audit_error`) — EROFS and EACCES are the
  // user's to fix, ENOSPC is a disk, and `write_unavailable`'s message would
  // have sent all three to the add-on options to look for an HA token.
  audit_unavailable: [503, 'write mode unavailable: the audit log cannot be written, so an action could not be recorded'],
  // A confirmed write in which Home Assistant did not carry out every action.
  // Not a success with a flag: a client that does not read `actions` must show
  // an error, never "done". `actions` says which ones failed and why.
  action_failed: [502, 'Home Assistant did not carry out every action'],
  busy: [503, 'busy'],
  usage_unavailable: [503, 'usage unavailable'],
  limits_unavailable: [503, 'account limits unavailable'],
  timeout: [504, 'timeout'],
  internal: [500, 'internal error'],
};

/**
 * `{ error, code, ...extra }` with the code's status. `extra.message` replaces
 * the fixed message; the rest (field, limit_bytes, domains) is published as is.
 * @param {import('express').Response} res
 * @param {string} code a key of ERRORS
 * @param {{ message?: string, [key: string]: unknown }} [extra]
 */
function sendError(res, code, { message, ...extra } = {}) {
  const [status, fixed] = ERRORS[code];
  return res.status(status).json({ error: message ?? fixed, code, ...extra });
}

const PROTECT_SECRETS_LEVELS = new Set(['kernel', 'cli-only', 'off']);

const BODY_KEYS = new Set([
  'prompt', 'mode', 'conversation_id', 'intents', 'confirmation', 'image_entity', 'stream', 'language',
  'surface', 'edit_automation', 'memory', 'web', 'cameras', 'area',
]);

// A version published on /api/status is a plain token, whatever the agent printed.
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;

// When streaming, at least this many trailing chars of the redacted text stay back
// (see streamableEnd in security.js for the rest of the hold-back rule). The
// terminal `done` line always carries the fully-redacted authoritative text.
const STREAM_SAFETY_WINDOW = 96;

// What the last delta of a streamed answer carries. Deltas only grow and a client
// builds the answer from them: when the core's own words took the model's place (a
// device that was not found), the model's text first goes out whole (the hold-back
// can stop it mid-word), then the notice on a paragraph of its own. Otherwise the
// rest of the text.
function lastDelta(text, emittedLen, replaced, modelText) {
  if (replaced && emittedLen > 0) return `${modelText.slice(emittedLen)}\n\n${text}`;
  return text.slice(emittedLen);
}

// Boundary backstop for unconfirmed (`confirmation:"auto"`) writes. The
// integration does the fine-grained, metadata-aware risk classification (it has
// the HA registry: device_class, entity_category, integration). This coarse
// domain denylist is defense-in-depth AT THE SECURITY BOUNDARY: these domains
// are inherently high-consequence, so an auto write is NEVER allowed to touch
// them no matter what the caller or the model claimed. Confirmed writes are
// unaffected. From an entity id only the domain (prefix before ".") is knowable
// here, so this is intentionally coarse — the real gate is upstream.
const CRITICAL_NEVER_AUTO = new Set([
  'lock', 'cover', 'alarm_control_panel', 'valve', 'water_heater',
  'lawn_mower', 'update', 'siren', 'garage_door',
]);

// Resilience: a chat read that dies to a transient API/generation failure is
// the single worst UX (the whole answer just vanishes). These reasons are
// transient — the identical prompt commonly succeeds on a second run — so a read
// is retried once before we give up, and even then it DEGRADES to a friendly 200
// message instead of a bare 500 so the conversation never simply dies. (A write
// runs no agent, so none of this applies to it.)
// `tool-name-mismatch` is raised at init — BEFORE any tool has run — and the
// outcome carries the tool names HA really publishes, so the retry runs with a
// corrected allowlist rather than repeating the same doomed call. For that same
// reason a camera read is retried too — the snapshot is still on disk and the
// model never saw it — while any other failure of a camera read is not repeated.
const RETRYABLE_REASONS = new Set(['no-result', 'model-error', 'tool-name-mismatch']);
// Total attempts per read (1 = no retry). Bounded to keep worst-case latency sane.
const MAX_ATTEMPTS = Math.min(3, Math.max(1, Number(process.env.CLAUDE_PROMPT_MAX_ATTEMPTS) || 2));
// Backoff between attempts; small, since each attempt already carries its own
// wall-clock cost. Tunable (and driven low by the test suite).
const RETRY_BACKOFF_MS = Math.min(5000, Math.max(0, Number(process.env.CLAUDE_PROMPT_RETRY_BACKOFF_MS) || 300));
// A retry only fires if at least this much of the one-request budget remains — so
// the TOTAL wall-clock across attempts stays within a single TIMEOUT_MS (the retry
// gets the REMAINING budget, not a fresh one) and a nearly-spent read degrades now
// instead of running a pointless second time. Tunable (low in tests).
const MIN_RETRY_BUDGET_MS = Math.min(TIMEOUT_MS, Math.max(1000, Number(process.env.CLAUDE_PROMPT_MIN_RETRY_BUDGET_MS) || 15000));
const delay = (ms) => new Promise((r) => { setTimeout(r, ms); });

const USAGE_TIMEOUT_MS = 30000;
const USAGE_READER_TIMEOUT_MS = 20000;

// Rolling summary of recent chat READ runs, surfaced on /api/status so the
// integration can show a soft health signal ("chat degraded N of the last M").
// In-memory ring (last `cap`); a failure carries only a reason TOKEN from the
// runner's reason enum — NEVER prompt content. `recovered` counts reads that a
// retry rescued (a transient blip the user never saw).
function createChatHealth(cap = 50, persist = null, now = Date.now) {
  // Optionally seed from a durable store so the rolling window survives an
  // add-on restart. A malformed/absent store reads as an empty history.
  //
  // `ts` is preserved rather than rebuilt: the window is trimmed by COUNT, so on
  // an install where Assist is used a few times a day the last 50 runs span
  // weeks, and a single transient failure would otherwise sit in the published
  // summary indefinitely with nothing to say how old it is. An entry written by
  // an older build has no `ts`; that reads as null — unknown, and therefore old.
  //
  // A persisted entry is trusted only as far as it can be read. Anything that is
  // not an object is not a run and is dropped, never coerced: coercion turns a
  // junk element into a FABRICATED failure with an unknown time, which is exactly
  // the shape the consumer treats most conservatively — it would hold the sensor
  // red until 50 real chats pushed it out. And a `ts` is a positive whole count
  // of milliseconds or it is unknown, so the published field means what its name
  // says rather than relying on every consumer to sanitise it.
  const savedTs = (r) => (Number.isFinite(r.ts) && r.ts > 0 ? Math.floor(r.ts) : null);
  const saved = persist && persist.load ? persist.load() : null;
  const seed = (Array.isArray(saved) ? saved : []).filter((r) => r !== null && typeof r === 'object');
  const runs = (cap > 0 ? seed.slice(-cap) : []).map((r) => ({
    ts: savedTs(r),
    ok: Boolean(r.ok),
    reason: r.ok ? null : (r.reason || 'unknown'),
    recovered: Boolean(r.recovered),
  }));
  const flush = () => { if (persist && persist.save) persist.save(runs); };
  // Trailing runs that share `ok`. Counted from the newest end, so it answers
  // "what has happened SINCE" — the one thing the counts cannot express, because
  // they are order-blind: 1 failure of 3 is the same rate whether the failure was
  // the oldest run or the newest, and those are opposite situations.
  const trailing = (want) => {
    let n = 0;
    for (let i = runs.length - 1; i >= 0 && runs[i].ok === want; i -= 1) n += 1;
    return n;
  };
  return {
    record(ok, reason, recovered) {
      runs.push({
        ts: now(),
        ok: Boolean(ok),
        reason: ok ? null : (reason || 'unknown'),
        recovered: Boolean(recovered),
      });
      while (runs.length > Math.max(cap, 0)) runs.shift();
      flush();
    },
    // Counts say HOW OFTEN, the trailing runs say WHAT SINCE, and the timestamps
    // say HOW LONG AGO. This publishes all three and grades none of them: what
    // counts as healthy is the consumer's call, and it cannot make that call
    // without them. Every `*_ts` is epoch millis, or null when unknown — an empty
    // window, or entries written before `ts` existed.
    snapshot() {
      const degraded = runs.filter((r) => !r.ok);
      const stamps = runs.filter((r) => r.ts != null).map((r) => r.ts);
      const lastFailure = degraded.length ? degraded[degraded.length - 1] : null;
      return {
        recent: runs.length,
        degraded: degraded.length,
        recovered: runs.filter((r) => r.recovered).length,
        // Successes since the last failure, and failures since the last success.
        // The first proves a recovery by evidence rather than by elapsed time;
        // the second makes a fresh outage visible immediately instead of waiting
        // for it to dilute the window enough to move the rate.
        consecutive_ok: trailing(true),
        consecutive_failed: trailing(false),
        last_reason: lastFailure ? lastFailure.reason : null,
        // When the most recent failure happened — the one `last_reason` names.
        // Read from the same object, so the two can never name different runs.
        last_failure_ts: lastFailure ? lastFailure.ts : null,
        // The span the window actually covers, as min/max over the entries that
        // HAVE a time. Deliberately not the first and last positions: `Date.now()`
        // is a wall clock, so an NTP step backwards or a corrected RTC puts
        // neighbouring entries out of order, and a positional read would then
        // publish a span that ends before it starts. `window_to_ts` is the time of
        // the newest ENTRY, never the time this snapshot was taken.
        window_from_ts: stamps.length ? Math.min(...stamps) : null,
        window_to_ts: stamps.length ? Math.max(...stamps) : null,
        // How many of `recent` those two bounds were computed from. Without it a
        // span is unreadable: measured on a live install, 39 runs of which ONE
        // carried a time published from == to, and that reads as a window frozen
        // on a date months of chats never moved — when it was one dated sample
        // among 38 written before entries carried a time at all. The bounds and
        // the number of samples behind them are one fact, so they are published
        // together: `window_dated < recent` says the span covers part of the
        // window, and `window_dated <= 1` says it is a point, not a span.
        window_dated: stamps.length,
      };
    },
  };
}

// Token bucket. Refill is computed lazily on take().
class Bucket {
  constructor(capacity, refillPerSec) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.tokens = capacity;
    this.stamp = Date.now();
  }

  take() {
    const now = Date.now();
    this.tokens = Math.min(
      this.capacity,
      this.tokens + ((now - this.stamp) / 1000) * this.refillPerSec,
    );
    this.stamp = now;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    return Math.ceil((1 - this.tokens) / this.refillPerSec);
  }
}

// Hard ceiling on distinct per-caller buckets. X-Claude-Caller is
// client-controlled, so without a cap a flood of unique caller ids would grow
// the Map without bound and OOM the (shared) process. Well above any real
// caller count; when exceeded we evict the least-recently-used entries.
const MAX_CALLERS = 4096;

function createRateLimiter() {
  // Rate limits guard against a runaway automation; the concurrency semaphore
  // (MAX_CONCURRENT_RUNS) is the hard DoS control. Keep these loose enough for
  // interactive Assist use: global ~30/min (burst 20), per-caller ~12/min
  // (burst 6). A caller over its own budget is rejected before the global
  // bucket is touched, so it cannot starve other callers. The global burst is
  // env-tunable (CLAUDE_PROMPT_RATE_BURST) for busy installs and deterministic
  // tests; the default preserves the production behavior.
  const globalBurst = Math.max(1, Number(process.env.CLAUDE_PROMPT_RATE_BURST) || 20);
  const globalBucket = new Bucket(globalBurst, 0.5);
  const perCaller = new Map(); // caller -> {bucket, lastUsed} (insertion ~ LRU)

  setInterval(() => {
    const cutoff = Date.now() - 3600 * 1000;
    for (const [key, entry] of perCaller) {
      if (entry.lastUsed < cutoff) perCaller.delete(key);
    }
  }, 10 * 60 * 1000).unref();

  return (caller) => {
    let entry = perCaller.get(caller);
    if (entry) {
      // Refresh LRU position: delete + re-set moves it to the newest slot.
      perCaller.delete(caller);
    } else {
      // Evict the oldest entries (Map preserves insertion order) until there
      // is room. Bounds memory regardless of how many unique callers appear.
      while (perCaller.size >= MAX_CALLERS) {
        const oldest = perCaller.keys().next().value;
        if (oldest === undefined) break;
        perCaller.delete(oldest);
      }
      entry = { bucket: new Bucket(3, 0.1), lastUsed: 0 }; // burst 3, ~6/min
    }
    entry.lastUsed = Date.now();
    perCaller.set(caller, entry);
    const waitCaller = entry.bucket.take();
    if (waitCaller > 0) return waitCaller;
    const waitGlobal = globalBucket.take();
    if (waitGlobal > 0) return waitGlobal;
    return 0;
  };
}

// Optional per-day spend cap (USD) for the chat, so a runaway automation or heavy
// use cannot silently drain the plan. limitUsd <= 0 disables it. The window is a
// calendar day (UTC); spend resets on day change and on add-on restart (a restart
// is a privileged action, so this is a guardrail, not a hard billing gate).
function createBudget(limitUsd, now = () => new Date(), persist = null) {
  let day = '';
  let spent = 0;
  // Optionally restore today's spend from a durable store so a restart mid-day
  // doesn't silently reset the cap. A stale day is handled by roll() below.
  const saved = persist && persist.load ? persist.load() : null;
  if (saved && typeof saved.spent === 'number') {
    day = typeof saved.day === 'string' ? saved.day : '';
    spent = saved.spent;
  }
  const flush = () => { if (persist && persist.save) persist.save({ day, spent }); };
  const roll = () => {
    const d = now().toISOString().slice(0, 10);
    if (d !== day) { day = d; spent = 0; flush(); }
  };
  return {
    enabled: limitUsd > 0,
    limit: limitUsd,
    exceeded() {
      if (!(limitUsd > 0)) return false;
      roll();
      return spent >= limitUsd;
    },
    add(cost) {
      if (!(limitUsd > 0) || !(cost > 0)) return;
      roll();
      spent += cost;
      flush();
    },
    spent() { roll(); return spent; },
  };
}

// Is the engine still signed in? Published on /api/status as
// `{ state: 'ok' | 'expired' | 'unknown', since }`, so a client can say "sign in
// again" without spending a model call to learn it. Two kinds of evidence, and
// the NEWER one wins:
// - a run: one the engine refused for its sign-in ('auth-expired') says expired,
//   one that answered says ok. Every other ending says nothing about the sign-in
//   and leaves the state as it was. Durable across restarts when a store is
//   given, or an update would hide an expiry until the next request. Two runs in
//   flight are recorded in the order they finish, so the last to finish wins.
// - the local credential: the adapter may know, from timestamps alone, the
//   moment after which its credential cannot be used without a sign-in
//   (`credentialsExpiry`). Once that moment has passed it is expired SINCE then,
//   unless a run answered after it, which proves the credential was renewed or
//   is not the one in use. That is why the LAST answer is kept apart from
//   `since`: an answer while already ok does not move `since`, but it does
//   outdate an expiry that passed in between.
// `since` is when the published state became true (ISO-8601), or null.
// `credential` is present only while a run's refusal is the evidence and that
// refusal named the credential (`durable` | `login`); the last refusal names it,
// and it does not move `since`. Absent means unknown.
const AUTH_STATES = new Set(['ok', 'expired']);
// An epoch-millis time; anything earlier than 2001-09-09 (1e12 ms) is a time in
// seconds or nonsense, and either way not something to call a sign-in dead by.
const epochMs = (v) => (Number.isFinite(v) && v >= 1e12 ? v : null);
function createAuthState(persist = null, now = Date.now) {
  const saved = persist && persist.load ? persist.load() : null;
  let state = 'unknown';
  let since = null;
  let answeredAt = null;
  let credential = null;
  if (saved && AUTH_STATES.has(saved.state) && Number.isFinite(saved.since) && saved.since > 0) {
    ({ state, since } = saved);
    if (Number.isFinite(saved.answeredAt) && saved.answeredAt > 0) ({ answeredAt } = saved);
    if (state === 'expired' && REFUSED_CREDENTIALS.has(saved.credential)) ({ credential } = saved);
  }
  return {
    // From one run's outcome: true = answered, false = the sign-in was refused,
    // with the credential the refusal named, if it named one.
    record(answered, refused = null) {
      const at = now();
      const next = answered ? 'ok' : 'expired';
      const named = !answered && REFUSED_CREDENTIALS.has(refused) ? refused : null;
      if (answered) answeredAt = at;
      if (next !== state) {
        state = next;
        since = at;
      } else if (!answered && named === credential) {
        return; // still refused, the same way: nothing new to keep
      }
      credential = named;
      if (persist && persist.save) persist.save({ state, since, answeredAt, ...(credential ? { credential } : {}) });
    },
    // `credentialExpiry`: epoch millis, or null when the adapter cannot tell.
    snapshot(credentialExpiry = null) {
      const at = epochMs(credentialExpiry);
      const answeredSince = answeredAt !== null && at !== null && answeredAt > at;
      if (at !== null && at <= now() && state !== 'expired' && !answeredSince) {
        return { state: 'expired', since: new Date(at).toISOString() };
      }
      return {
        state,
        since: since === null ? null : new Date(since).toISOString(),
        ...(credential ? { credential } : {}),
      };
    },
  };
}

// Durable, best-effort JSON state under the add-on's /data (survives restarts).
// load() is synchronous (called once, at startup); save() stays fire-and-forget,
// because a write failure must never break the chat.
//
// Writes are SERIALISED and ATOMIC. Those are two independent defects, and each
// one alone leaves the other:
//
//   Serialised — save() is called on every mutation, so two writes can be in
//   flight at once, and with a bare writeFile the winner is whichever FINISHES
//   last, not whichever started last. Measured on the previous code: at two and
//   three concurrent flushes the file was left OLDER than memory in 15 % and
//   47 % of trials, so a restart silently dropped the newest runs. Renaming
//   without ordering does not fix this — two renames race exactly the same way.
//
//   Atomic — writeFile truncates before it writes, so a process killed partway
//   through (which is every add-on update) leaves a half-document that JSON.parse
//   rejects, and the whole history then reads back as "nothing here". Ordering
//   without renaming does not fix this either; only a complete file appearing in
//   one step does.
//
// The payload is stringified at CALL time, so what eventually lands is the state
// as of the save() that queued it, applied in that order.
function fileStore(file) {
  // Reporting must never be able to affect a write. It is the only step in the
  // chain that calls out of this module, and if it threw, the terminal handler
  // would turn a SUCCESSFUL write into a reported failure — and, worse, leave the
  // chain rejected, which is fatal for a promise nothing awaits.
  const report = (msg) => { try { console.error(msg); } catch { /* never */ } };

  // The temp name is per INSTANCE, not per path. Two stores over one file would
  // otherwise share it while their chains stayed independent, and the writes
  // trample each other again — measured, 4 unreadable results in 200 concurrent
  // rounds. Nothing here builds two stores on one path; not relying on that
  // costs one random suffix.
  //
  // The suffix costs one thing back, so it is paid for here: a fixed name was
  // self-cleaning, because the next write simply overwrote whatever a killed
  // process had left. A random one never collides, so an orphan would survive
  // forever — and a process killed between the write and the rename is the exact
  // event this whole store exists to survive. Sweeping siblings at CONSTRUCTION
  // keeps both properties: this runs before this instance has written anything,
  // and the add-on builds its stores once, at startup.
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.tmp-`;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue;
      // Guarded per ENTRY, not around the loop: one thing that cannot be removed
      // — a directory wearing the prefix, say — would otherwise abort the sweep
      // and leave every real orphan behind it in place, silently. Never
      // `recursive`, so this can only ever unlink a single file.
      try { fs.rmSync(path.join(dir, name), { force: true }); } catch { /* skip it */ }
    }
  } catch { /* no directory yet, or unreadable — the writes below will say so */ }
  const tmp = `${file}.tmp-${crypto.randomBytes(6).toString('hex')}`;

  let chain = Promise.resolve();
  let failing = false;
  return {
    load() {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        // "No file yet" and "the file is damaged" both have to return null, but
        // they are not the same event and must not look the same in the log: the
        // first is a fresh install, the second is history that just disappeared.
        if (!err || err.code !== 'ENOENT') {
          report(`[prompt] state file unreadable, starting empty: ${file} — ${err && err.message ? err.message : err}`);
        }
        return null;
      }
    },
    save(obj) {
      const body = JSON.stringify(obj);
      chain = chain
        .then(() => fsp.writeFile(tmp, body, { mode: 0o600 }))
        .then(() => fsp.rename(tmp, file))
        .then(() => {
          if (failing) {
            failing = false;
            report(`[prompt] state file is writable again: ${file}`);
          }
        })
        .catch(async (err) => {
          // Fire-and-forget stays fire-and-forget — a write failure must never
          // break the chat — but it must not be INVISIBLE. A read-only /data or
          // a full disk otherwise leaves an add-on that looks perfectly healthy
          // until a restart quietly rolls the reliability window and the day's
          // recorded spend back to whatever was last written. That is the same
          // silent loss the load() message above exists for, noticed a day
          // earlier. Logged on the healthy->failing EDGE only, so a persistent
          // failure reports once instead of on every chat.
          if (!failing) {
            failing = true;
            report(`[prompt] state file write FAILED, this state will not survive a restart: ${file} — ${err && err.message ? err.message : err}`);
          }
          await fsp.unlink(tmp).catch(() => {}); // a rename that failed leaves it behind
        })
        // The chain must NEVER end rejected. In production nothing awaits save(),
        // and an unhandled rejection ends the process — so a store whose whole
        // purpose is to survive a bad day must not be able to cause one.
        .catch(() => {});
      return chain;
    },
  };
}

// The model for one read. Every per-type option is optional and falls back to
// the chat model, so an install that sets none of them runs exactly as before.
// A voice turn keeps the voice model first (it existed before the others and
// voice latency is the reason it exists); then a camera question; everything
// else uses the chat model. A confirmed write runs no model at all.
function resolveChatModel({ surface, vision, models }) {
  const { model = '', voiceModel = '', cameraModel = '' } = models || {};
  if (surface === 'voice' && voiceModel) return voiceModel;
  if (vision && cameraModel) return cameraModel;
  return model;
}

// The failed outcome of a read that met a refusal only a person can fix
// (core-relay.js upstreamRefusal): whatever the model wrote is a guess.
function refusedOutcome(refusal, ran) {
  return {
    status: 'error', reason: refusal.reason, refusal,
    message: refusal.reason === 'ha-token-refused'
      ? `Home Assistant refused the token (${refusal.status})` : "the add-on refused Home Assistant's certificate",
    numTurns: ran.numTurns, toolsUsed: ran.toolsUsed,
  };
}

// What a chat request spent, as the audit line states it: the tokens of every
// attempt per model, then the cost of every attempt. These two fields are the
// one record of chat spend — ha-usage reads chat tokens and cost from them only.
// Format: ` tokens=<model>:<in>:<out>:<cache read>:<cache write>[,…] cost=$<usd>`.
function addRunTokens(total, tokens) {
  for (const t of Array.isArray(tokens) ? tokens : []) {
    const key = sanitizeId(t.model, 64) || 'unknown';
    const acc = total.get(key) || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    acc.input += t.input; acc.output += t.output; acc.cacheRead += t.cacheRead; acc.cacheWrite += t.cacheWrite;
    total.set(key, acc);
  }
}

// `costUsd` is null when the engine does not report cost: the line says so
// rather than claim $0.
function spendFields(tokens, costUsd) {
  const list = [...tokens].map(([m, t]) => `${m}:${t.input}:${t.output}:${t.cacheRead}:${t.cacheWrite}`).join(',');
  return `${list ? ` tokens=${list}` : ''} cost=${costUsd === null ? 'unknown' : `$${costUsd.toFixed(4)}`}`;
}

// Whether the engine reports what a run cost. Without it there is no spend to
// count, so no budget is published or enforced.
function reportsCost() {
  return adapter().descriptor.reportsCost === true;
}

function createPromptApp({
  token, claudeBin, claudeSettings = '', usageBin, haConfigured,
  // One run's bearer and MCP configuration: made when the run takes its slot,
  // destroyed when it gives it back. Neither outlives the run that owns it.
  beginRun = async (_runId, _may) => ({ token: '', mcpConfigPath: null, dir: null }), endRun = async (_run) => {},
  // How the core asks Home Assistant which entity a named device is, for one run
  // (the relay's `lookup`); null without Home Assistant, and then nothing named
  // can become a proposal.
  lookupFor = null,
  // How the core carries out a confirmed action in Home Assistant, for one run
  // (the relay's `act`); null without Home Assistant, and then nothing is written.
  actFor = null,
  // How a confirmed write watches the devices it acts on more than once, for
  // one run (the relay's `watchStates`); null without Home Assistant.
  watchFor = null,
  // Whether Home Assistant accepts the add-on's token on the MCP path (the
  // relay's `mcpAuth`): 'ok', 'unauthorized', 'unreachable', or null when
  // nothing has answered yet.
  haMcpAuth = () => null,
  // Asks Home Assistant now whether it accepts the token (the relay's own probe)
  // and resolves to the same answer as `haMcpAuth`. A warm session's turn makes no
  // request that could show a change, so a read is offered to one only after this.
  probeHa = async () => null,
  // The refusal a run's own requests met (core-relay.js upstreamRefusal: the
  // token, or Home Assistant's certificate), or null; asked while the run's
  // bearer is still live, i.e. before endRun.
  refusal = (_runId) => null,
  model, voiceModel = '', cameraModel = '',
  dailyBudgetUsd = 0,
  coreRelayUrl = '',
  // The add-on's web options, checked by web.js (checkWebOptions): whether a
  // read may ask for the web, and the sites a web read may open pages on.
  web = { allowed: false, domains: [] },
  // Credentials as the add-on already holds them, for /api/account_limits only:
  // they decide WHICH auth mode the account is in, and the OAuth one is the only
  // token the account-limits endpoint upstream accepts. Injected rather than read
  // from the environment inside, so the endpoint is testable without a login.
  apiKey = '', oauthToken = '', homeDir = '', limitsFetch = fetch,
  workDir, addonVersion, core = { version: '', commit: '' }, redact, audit, stateDir = null, dataDir = null, proactiveAlerts = false,
  // Whether the audit log is being written, read at the moment a request is
  // about to act. The default says yes, for the HTTP tests that do not care;
  // the start passes the sink's own state.
  auditState = () => ({ recording: true, code: null }),
  // The function that runs one agent call: the core's own, unless a test of the
  // HTTP layer replaces it to script outcomes.
  runAgent = run,
  // Warm sessions (session-pool.js), or null when `prompt_keep_warm` is off.
  sessionPool = null,
}) {
  // Whether Home Assistant is configured is a fact the caller states; there is no
  // default, because deriving it from the config path is exactly the coupling that
  // was removed. A caller who omits it would get `undefined` — falsy, so writes
  // would be refused with no Home Assistant and no word about why. Fail loudly
  // instead, as the start's own gates do.
  if (typeof haConfigured !== 'boolean') {
    throw new TypeError('createPromptApp: haConfigured must be true or false — whether there is a relay to Home Assistant');
  }
  const app = express();
  app.disable('x-powered-by');

  let activeRuns = 0;
  // Bounded per-conversation chat history for the read path (memory). Keyed by
  // the client-supplied conversation_id, so it is hard-capped inside history.js.
  const conversations = createHistoryStore();
  // Optional daily spend cap for the chat. Durable across restarts when a
  // stateDir is provided, so a mid-day restart doesn't reset the cap.
  const budget = createBudget(
    dailyBudgetUsd, undefined,
    stateDir ? fileStore(path.join(stateDir, 'budget.json')) : null,
  );
  // Whether the most recent read actually CONNECTED to the HA MCP server (vs.
  // merely being configured). null until the first read. Surfaced in /api/status
  // so the integration's health check can tell "configured but not connecting"
  // (e.g. the Model Context Protocol Server integration is missing) apart from
  // "connected". Distinct from ha_mcp, which only says a config file exists.
  let lastMcpConnected = null;
  // The `ha` MCP tool names the last run actually saw. Home Assistant renames
  // them across releases and namespaces them under `MergedAPI`, so the allowlist
  // is built from THIS rather than from a pinned string (see runner.js). Empty
  // until the first run reports in — the runner falls back to the bare names then.
  let haToolCatalog = null;
  // Rolling chat-health window; durable across restarts when a stateDir is
  // provided so the health sensor's history isn't wiped on every update.
  const chatHealth = createChatHealth(
    50, stateDir ? fileStore(path.join(stateDir, 'chat-health.json')) : null,
  );
  const authState = createAuthState(stateDir ? fileStore(path.join(stateDir, 'auth-state.json')) : null);
  // When the engine's local credential stops being usable, if the adapter can
  // tell without a call. A throw or a non-number is "cannot tell", never expired.
  const credentialExpiry = (prompt, home) => {
    if (typeof prompt.credentialsExpiry !== 'function') return null;
    try {
      const at = prompt.credentialsExpiry({ env: process.env, home });
      return Number.isFinite(at) ? at : null;
    } catch {
      return null;
    }
  };

  // Cached agent `--version`, parsed by the adapter (refreshed lazily, at most
  // every 5 minutes). A single in-flight refresh is shared by all concurrent
  // callers, so a burst of /api/status requests forks at most ONE agent process.
  let versionCache = { value: null, stamp: 0 };
  let versionInFlight = null;
  function engineVersion() {
    if (Date.now() - versionCache.stamp < 5 * 60 * 1000) {
      return Promise.resolve(versionCache.value);
    }
    if (versionInFlight) return versionInFlight;
    versionInFlight = new Promise((resolve) => {
      execFile(claudeBin, ['--version'], {
        timeout: 15000,
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      }, (err, stdout) => {
        let parsed = null;
        // The adapter's parser runs in this callback, where a throw would end the
        // process; a parser that fails means no version.
        try {
          if (!err) parsed = adapter().descriptor.parseVersion(String(stdout).trim());
        } catch {
          parsed = null;
        }
        const value = typeof parsed === 'string' && VERSION_RE.test(parsed) ? parsed : null;
        versionCache = { value, stamp: Date.now() };
        versionInFlight = null;
        resolve(value);
      });
    });
    return versionInFlight;
  }

  // Cached usage report from `ha-usage --json`. Parsing the CLI transcripts is
  // heavy, so cache for a few minutes and share one in-flight run across callers
  // (the coordinator sensor should poll no more than every few minutes).
  // ha-usage gets USAGE_TIMEOUT_MS in all; the engine's reader inside it gets
  // USAGE_READER_TIMEOUT_MS of that, so a slow reader leaves time for the rest of
  // the report instead of taking it down with it.
  let usageCache = { value: null, stamp: 0 };
  let usageInFlight = null;
  function usageReport() {
    if (usageCache.value && Date.now() - usageCache.stamp < 3 * 60 * 1000) {
      return Promise.resolve(usageCache.value);
    }
    if (usageInFlight) return usageInFlight;
    usageInFlight = new Promise((resolve) => {
      execFile(usageBin, ['--json'], {
        timeout: USAGE_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          CC_USAGE_READER_TIMEOUT_MS: String(USAGE_READER_TIMEOUT_MS),
        },
      }, (err, stdout) => {
        usageInFlight = null;
        if (err) { resolve(null); return; }
        try {
          const parsed = JSON.parse(String(stdout));
          usageCache = { value: parsed, stamp: Date.now() };
          resolve(parsed);
        } catch {
          resolve(null);
        }
      });
    });
    return usageInFlight;
  }

  // Account-wide rate-limit utilisation for /api/account_limits — the whole
  // account (every machine, every session), not this add-on's own spend.
  //
  // The adapter says which credential the account uses and how to read its
  // limits (prompt.limitsSource), read at call time so a login after the add-on
  // started is picked up without a restart. A credential without limits (an API
  // key is billed per request) reports its MODE next to an empty list, so a
  // consumer creates no entities at all instead of a row of unavailable ones.
  // Where a credential is sent is the adapter's (fixed there, deliberately not
  // overridable). Tests inject `limitsFetch`.
  const LIMITS_TTL_MS = 5 * 60 * 1000;
  // Both are keyed on WHICH credential asked, so figures fetched for one account
  // are never served to the next one after a re-login.
  let limitsCache = { value: null, stamp: 0, key: '' };
  let limitsInFlight = null; // { key, promise } while a call is out

  const LIMIT_MODE_RE = /^[a-z][a-z0-9_]{0,31}$/;

  // The one place that says why the report is unavailable. The endpoint is
  // polled, so a reason is logged once, until it changes or a report succeeds.
  // A reason names what failed, never what an answer or an entry held.
  let limitsReason = '';
  function limitsUnavailable(reason) {
    if (reason !== limitsReason) console.error(`[prompt] account limits unavailable: ${reason}`);
    limitsReason = reason;
    return null;
  }
  // The reason an adapter's error gives: one short line without the credential.
  // A parser's message quotes the text it could not parse, so it is replaced.
  function errorReason(err, key) {
    if (err instanceof SyntaxError) return 'the answer is not valid JSON';
    let message = String((err && err.message) || 'no message');
    // fetch trims a header value before it quotes it; the trimmed key is part of both forms.
    const secret = typeof key === 'string' ? key.trim() : '';
    if (secret.length >= 8) message = message.split(secret).join('***');
    return String(redact(message)).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').slice(0, 200);
  }
  function limitsReport(value) {
    limitsReason = '';
    return value;
  }

  // The name of the contract rule an entry breaks, or '' when it keeps them all.
  function brokenLimitRule(item) {
    const optional = (v) => v === null || typeof v === 'string';
    if (typeof item.kind !== 'string' || !item.kind) return 'kind';
    if (!Number.isInteger(item.percent) || item.percent < 0 || item.percent > 100) return 'percent';
    return ['severity', 'resets_at', 'model'].find((name) => !optional(item[name])) || '';
  }

  // One entry of the contract, or the refusal that says why it is not one. The
  // kind is named only when it has the shape of an identifier.
  function limitEntry(item) {
    if (!item || typeof item !== 'object') return { refused: 'an entry is not an object' };
    const rule = brokenLimitRule(item);
    if (rule) {
      const named = rule !== 'kind' && LIMIT_MODE_RE.test(item.kind);
      return { refused: `${named ? `entry ${item.kind}` : 'an entry'} broke the ${rule} rule` };
    }
    const { kind, percent, severity, resets_at: resetsAt, model: modelName } = item;
    return { entry: { kind, percent, severity, resets_at: resetsAt, model: modelName } };
  }

  // Resolves to the report, or null when there is nothing honest to say.
  function accountLimits() {
    let source;
    try {
      source = adapter().prompt.limitsSource({ apiKey, oauthToken, homeDir });
    } catch (err) {
      return Promise.resolve(limitsUnavailable(`the limits source failed: ${errorReason(err)}`));
    }
    if (!source) return Promise.resolve(limitsUnavailable('no limits source'));
    if (typeof source.mode !== 'string' || !LIMIT_MODE_RE.test(source.mode)) {
      return Promise.resolve(limitsUnavailable('the limits source gave an unknown mode'));
    }
    if (typeof source.read !== 'function') {
      return Promise.resolve(limitsReport({ mode: source.mode, fetched_at: new Date().toISOString(), limits: [] }));
    }
    // A short hash of the credential, never the credential itself — it only has
    // to tell one from another.
    const credentialKey = crypto.createHash('sha256').update(`${source.mode}\0${String(source.key)}`).digest('hex').slice(0, 12);
    if (limitsCache.value && limitsCache.key === credentialKey
        && Date.now() - limitsCache.stamp < LIMITS_TTL_MS) {
      return Promise.resolve(limitsReport(limitsCache.value));
    }
    if (limitsInFlight && limitsInFlight.key === credentialKey) return limitsInFlight.promise;
    const promise = (async () => {
      try {
        const entries = await source.read(limitsFetch);
        if (!Array.isArray(entries)) return limitsUnavailable('read gave no list');
        const checked = entries.map(limitEntry);
        const bad = checked.find((c) => c.refused);
        if (bad) return limitsUnavailable(bad.refused);
        const value = { mode: source.mode, fetched_at: new Date().toISOString(), limits: checked.map((c) => c.entry) };
        limitsCache = { value, stamp: Date.now(), key: credentialKey };
        return limitsReport(value);
      } catch (err) {
        return limitsUnavailable(`read failed: ${errorReason(err, source.key)}`);
      } finally {
        if (limitsInFlight && limitsInFlight.key === credentialKey) limitsInFlight = null;
      }
    })();
    limitsInFlight = { key: credentialKey, promise };
    return promise;
  }

  // Current proactive-alerts set for /api/status. The deterministic alerts loop
  // (cc-alerts, a SEPARATE service) persists the active anomalies to
  // <dataDir>/alerts-state.json — note the /data root, not the prompt server's own
  // claude-prompt subdir. Read fresh each call (tiny file). These lines carry the
  // user's OWN home entity names/values (their home data, NOT chat/model content),
  // surfaced so the integration can offer an "active home alerts" sensor; hence no
  // redaction. Absent/unreadable/malformed → null (e.g. proactive alerts never ran).
  // NOTE the two `active`s are different shapes across the file boundary: the state
  // file's `.active` is the array of anomaly KEYS (cc-alerts' dedup memory); the
  // response's `alerts.active` below is a COUNT, computed from `.items` so it can
  // never disagree with the item list.
  function alertsSnapshot() {
    if (!dataDir) return null;
    try {
      const s = JSON.parse(fs.readFileSync(path.join(dataDir, 'alerts-state.json'), 'utf8'));
      // Old-format file (pre-1.39.0: {active:[keys]} with no `items`) → "no data
      // yet" (null → sensor unavailable), NOT a false "0 active alerts". This only
      // shows for the ~2 min after a 1.39.0 upgrade until cc-alerts' first cycle
      // rewrites the file with items. A genuine new-format empty set is `items:[]`.
      if (!Array.isArray(s.items)) return null;
      const { items } = s;
      return {
        active: items.length,
        critical: items.reduce((n, i) => n + (i && i.critical === true ? 1 : 0), 0),
        items,
      };
    } catch { return null; }
  }

  // 1. IP guard — the internal Supervisor network plus loopback only.
  app.use((req, res, next) => {
    if (!ipAllowed(req.socket.remoteAddress)) {
      audit(`prompt[deny] reason=403 ip=${sanitizeId(String(req.socket.remoteAddress), 48)}`);
      return sendError(res, 'forbidden');
    }
    next();
  });

  // 2. Bearer auth — constant-time compare, before any body parsing.
  app.use((req, res, next) => {
    const header = req.get('authorization') || '';
    const presented = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!tokenMatches(presented, token)) {
      audit(`prompt[deny] reason=401 ip=${sanitizeId(String(req.socket.remoteAddress), 48)} path=${sanitizeId(req.path, 32)}`);
      return sendError(res, 'unauthorized');
    }
    next();
  });

  app.get('/api/status', async (req, res) => {
    const version = await engineVersion();
    const home = process.env.HOME || '/data/home';
    const { descriptor, prompt } = adapter();
    const authConfigured = Boolean(prompt.authConfigured({ env: process.env, home }));
    // Read ONCE, so the two keys below can never name different states.
    const record = auditState();
    res.json({
      ready: Boolean(version) && authConfigured,
      // The add-on's own version; the agent's is engine_version.
      version: addonVersion,
      // The core release this add-on runs, as its archive states it ('' when the
      // console runs from a tree that was not packed).
      core_version: core.version,
      core_commit: core.commit,
      engine: descriptor.engine,
      engine_version: version || '',
      // The same value under the key clients from before engine_version read.
      ...(descriptor.versionAlias ? { [descriptor.versionAlias]: version || '' } : {}),
      request_fields: [...BODY_KEYS],
      // The size limits POST /api/prompt enforces, from the same constants.
      prompt_max_bytes: MAX_PROMPT_BYTES,
      memory_max_bytes: MEMORY_MAX_BYTES,
      body_max_bytes: MAX_BODY_BYTES,
      model: model || '',
      ha_mcp: haConfigured,
      ha_mcp_connected: haConfigured ? lastMcpConnected : false,
      // Whether Home Assistant accepts the add-on's token on the MCP path, known
      // from the start rather than from the first chat; null without Home
      // Assistant or before the first answer.
      ha_mcp_auth: haConfigured ? haMcpAuth() : null,
      // How far the add-on's secrets guard reaches, as the start of this service
      // found it; null for an add-on without one.
      protect_secrets_level: PROTECT_SECRETS_LEVELS.has(process.env.PROTECT_SECRETS_LEVEL)
        ? process.env.PROTECT_SECRETS_LEVEL : null,
      // Is what a run does to the home still being recorded? Published rather
      // than inferred: while this is false a write is refused, and the errno
      // says whose problem it is (EROFS/EACCES a configuration, ENOSPC a disk).
      audit_recording: record.recording,
      audit_error: record.code,
      chat_health: chatHealth.snapshot(),
      // Whether the engine is still signed in (see createAuthState).
      auth: authState.snapshot(credentialExpiry(prompt, home)),
      // The add-on's wall-clock ceiling per request (a TIME) — lets the client pair
      // its own REQUEST_TIMEOUT dynamically. Distinct from the daily-$ budget below.
      prompt_timeout_ms: TIMEOUT_MS,
      // What a read with `web: true` would be granted, or null when it would be
      // refused — so a client offers the web only where it is there.
      web: (() => {
        const decided = webGrant(web);
        return 'grant' in decided ? { search: decided.grant.search, fetch: decided.grant.fetch } : null;
      })(),
      // Daily chat spend cap for a budget sensor (limit 0 = unlimited); absent
      // when the engine does not report what a request costs.
      ...(reportsCost() ? { budget: { limit: budget.limit, spent: Number(budget.spent().toFixed(4)) } } : {}),
      // Current proactive-alerts set — the user's own home entity names/values, so
      // the integration can offer an active-alerts sensor. The option decides
      // whether there is a set at all: off → null, whatever alerts-state.json still
      // holds from an earlier enabled period. On → alertsSnapshot() above (null until
      // the loop's first cycle).
      alerts: proactiveAlerts ? alertsSnapshot() : null,
    });
  });

  // Token usage + prompt-API cost, for the integration's usage sensor.
  app.get('/api/usage', async (req, res) => {
    const report = await usageReport();
    if (!report) return sendError(res, 'usage_unavailable');
    // Usage is numbers + model names, but redact defensively for consistency.
    res.json(redactDeep(report, redact));
  });

  // Account-wide limit utilisation, for the integration's limit sensors. This is
  // the ACCOUNT (every machine, every session); /api/usage above is this add-on.
  app.get('/api/account_limits', async (req, res) => {
    const report = await accountLimits();
    if (!report) return sendError(res, 'limits_unavailable');
    res.json(redactDeep(report, redact));
  });

  const rateLimit = createRateLimiter();

  app.post(
    '/api/prompt',
    express.json({ limit: MAX_BODY_BYTES, strict: true }),
    async (req, res) => {
      const caller = sanitizeId(req.get('x-claude-caller'), 64) || 'anonymous';
      const body = req.body;

      // 3. Input schema + caps.
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return sendError(res, 'invalid_body');
      }
      for (const key of Object.keys(body)) {
        if (!BODY_KEYS.has(key)) {
          const field = sanitizeId(key, 32);
          return sendError(res, 'unknown_field', { message: `unknown field: ${field}`, field });
        }
      }
      const mode = body.mode === undefined ? 'read' : body.mode;
      if (mode !== 'read' && mode !== 'write') {
        return sendError(res, 'invalid_field', { message: 'mode must be "read" or "write"', field: 'mode' });
      }
      // In read mode the prompt IS the request. In write mode it is optional and
      // audit-only — execution is driven solely by the validated intents and the
      // prompt is NEVER shown to the model (no untrusted input on the write path).
      if (mode === 'read') {
        if (typeof body.prompt !== 'string' || body.prompt.trim().length === 0) {
          return sendError(res, 'invalid_field', { message: 'prompt must be a non-empty string', field: 'prompt' });
        }
      } else if (body.prompt !== undefined && typeof body.prompt !== 'string') {
        return sendError(res, 'invalid_field', { message: 'prompt must be a string', field: 'prompt' });
      }
      if (typeof body.prompt === 'string' && Buffer.byteLength(body.prompt, 'utf8') > MAX_PROMPT_BYTES) {
        audit(`prompt[deny] reason=413 caller=${caller}`);
        return sendError(res, 'prompt_too_large', { limit_bytes: MAX_PROMPT_BYTES });
      }
      if (body.conversation_id !== undefined && typeof body.conversation_id !== 'string') {
        return sendError(res, 'invalid_field', { message: 'conversation_id must be a string', field: 'conversation_id' });
      }
      const conversationId = sanitizeId(body.conversation_id, 128);
      // Optional language hint for the server-authored notices (degrade / budget);
      // normalized to a supported code with an English fallback.
      if (body.language !== undefined && typeof body.language !== 'string') {
        return sendError(res, 'invalid_field', { message: 'language must be a string', field: 'language' });
      }
      const language = langOf(body.language);

      // Optional surface hint: "voice" makes the model keep the reply short and
      // TTS-friendly (spoken aloud). Absent → today's behavior (text-length).
      if (body.surface !== undefined && body.surface !== 'voice' && body.surface !== 'text') {
        return sendError(res, 'invalid_field', { message: 'surface must be "voice" or "text"', field: 'surface' });
      }

      // Optional existing-automation config: when present, the model MODIFIES this
      // automation (applies the requested change to the config below) instead of
      // drafting a brand-new one, returning the full updated config in the same
      // `automation` field. Must be a plain JSON object (the automation's current
      // config) — an array/string/null is malformed. Absent → today's behavior.
      if (body.edit_automation !== undefined
          && (typeof body.edit_automation !== 'object'
              || body.edit_automation === null
              || Array.isArray(body.edit_automation))) {
        return sendError(res, 'invalid_field', { message: 'edit_automation must be a JSON object', field: 'edit_automation' });
      }

      // Facts the user chose to keep (read only): rendered into the run input
      // as untrusted data and never stored or logged here. A write replays the
      // confirmed intents and nothing else, so it never carries them.
      let memory;
      if (body.memory !== undefined) {
        if (mode !== 'read') {
          return sendError(res, 'mode_mismatch', { message: 'memory is only valid with mode "read"', field: 'memory' });
        }
        const checked = validateMemory(body.memory);
        if (checked.tooLarge) {
          return sendError(res, 'memory_too_large', { field: 'memory', limit_bytes: MEMORY_MAX_BYTES });
        }
        if (!checked.ok) {
          return sendError(res, 'invalid_field', { message: checked.error, field: 'memory' });
        }
        ({ memory } = checked);
      }

      // The area the request was spoken from (read only): data for this run's
      // input, for a request that names no room. Never stored, never logged.
      let area;
      if (body.area !== undefined) {
        if (mode !== 'read') {
          return sendError(res, 'mode_mismatch', { message: 'area is only valid with mode "read"', field: 'area' });
        }
        const checked = validateArea(body.area);
        if (!checked.ok) return sendError(res, 'invalid_field', { message: checked.error, field: 'area' });
        ({ area } = checked);
      }

      // Camera vision: an optional camera entity to snapshot and let Claude SEE.
      // Read-only, strict entity format; the integration must only pass cameras
      // the user has exposed to Assist (that is the outer boundary).
      let imageEntity = null;
      if (body.image_entity !== undefined) {
        if (mode !== 'read') {
          return sendError(res, 'mode_mismatch', { message: 'image_entity is only valid with mode "read"', field: 'image_entity' });
        }
        if (typeof body.image_entity !== 'string' || !CAMERA_ENTITY_RE.test(body.image_entity)) {
          return sendError(res, 'invalid_field', { message: 'image_entity must be a camera.<id> entity', field: 'image_entity' });
        }
        imageEntity = body.image_entity;
      }

      // The cameras this read may look at when the model decides to
      // (camera-tool.js): a ceiling the caller sets, like image_entity's one camera.
      let cameras;
      if (body.cameras !== undefined) {
        if (mode !== 'read') {
          return sendError(res, 'mode_mismatch', { message: 'cameras is only valid with mode "read"', field: 'cameras' });
        }
        if (imageEntity) {
          return sendError(res, 'invalid_field', { message: 'cameras and image_entity cannot be sent together', field: 'cameras' });
        }
        if (body.edit_automation !== undefined) {
          return sendError(res, 'invalid_field', { message: 'cameras and edit_automation cannot be sent together', field: 'cameras' });
        }
        const checked = validateCameras(body.cameras);
        if (!checked.ok) return sendError(res, 'invalid_field', { message: checked.error, field: 'cameras' });
        ({ cameras } = checked);
      }

      // A read that may use the web (see web.js): answer-only and house-blind,
      // so it carries nothing of the home and is never a write.
      if (body.web !== undefined && typeof body.web !== 'boolean') {
        return sendError(res, 'invalid_field', { message: 'web must be a boolean', field: 'web' });
      }
      let grant = null;
      if (body.web === true) {
        if (mode !== 'read') {
          return sendError(res, 'mode_mismatch', { message: 'web is only valid with mode "read"', field: 'web' });
        }
        for (const field of ['memory', 'area', 'edit_automation', 'image_entity', 'cameras']) {
          if (body[field] !== undefined) {
            return sendError(res, 'mode_mismatch', { message: `${field} is not valid with web`, field });
          }
        }
        const decided = webGrant(web);
        if ('refusal' in decided) {
          audit(`prompt[deny] reason=${decided.refusal.replace('_', '-')} caller=${caller}`);
          return sendError(res, decided.refusal, { field: 'web' });
        }
        ({ grant } = decided);
      }

      // Optional SSE streaming of the answer text (read only).
      if (body.stream !== undefined && typeof body.stream !== 'boolean') {
        return sendError(res, 'invalid_field', { message: 'stream must be a boolean', field: 'stream' });
      }
      if (body.stream === true && mode !== 'read') {
        return sendError(res, 'mode_mismatch', { message: 'stream is only valid with mode "read"', field: 'stream' });
      }
      const streaming = body.stream === true;

      // Unconfirmed (auto) vs user-confirmed writes. Default "confirmed"
      // preserves the pre-1.8 contract: absent === the integration already got
      // the user's explicit yes. "auto" is the opt-in low-risk fast path.
      const confirmation = body.confirmation === undefined ? 'confirmed' : body.confirmation;
      if (confirmation !== 'auto' && confirmation !== 'confirmed') {
        return sendError(res, 'invalid_field', { message: 'confirmation must be "auto" or "confirmed"', field: 'confirmation' });
      }
      if (mode !== 'write' && body.confirmation !== undefined) {
        return sendError(res, 'mode_mismatch', { message: 'confirmation is only valid with mode "write"', field: 'confirmation' });
      }

      let intents = null;
      if (mode === 'write') {
        const checked = validateIntents(body.intents);
        if (!checked.ok) {
          audit(`prompt[deny] reason=400 caller=${caller} detail=${sanitizeId(checked.error, 64)}`);
          return sendError(res, 'invalid_intents', { message: checked.error, field: 'intents' });
        }
        intents = checked.intents;
        if (!haConfigured || !actFor) {
          audit(`prompt[deny] reason=503-no-mcp caller=${caller}`);
          return sendError(res, 'write_unavailable');
        }
        // The record is the promise: a write is an action on someone's home, and
        // the documentation says every such action is in the log. A line is
        // written when Home Assistant answers, so a failed write cannot be
        // un-failed — the effect already happened. What is still in hand is the
        // NEXT one, and it is refused until a write succeeds. A read keeps
        // working: it does not act, so the home still answers.
        const record = auditState();
        if (!record.recording) {
          audit(`prompt[deny] reason=503-no-audit caller=${caller} audit=${sanitizeId(String(record.code), 32)}`);
          return sendError(res, 'audit_unavailable', { audit_error: record.code || 'UNKNOWN' });
        }
        // Boundary backstop: an auto (unconfirmed) write may never touch an
        // inherently critical domain, regardless of caller/model intent.
        if (confirmation === 'auto') {
          const blocked = [...new Set(
            intents.flatMap((i) => i.targets)
              .map((t) => t.split('.')[0])
              .filter((d) => CRITICAL_NEVER_AUTO.has(d)),
          )];
          if (blocked.length) {
            audit(`prompt[deny] reason=auto-critical caller=${caller} domains=${blocked.join('+')}`);
            return sendError(res, 'confirmation_required', { domains: blocked });
          }
        }
      } else if (body.intents !== undefined) {
        return sendError(res, 'mode_mismatch', { message: 'intents is only valid with mode "write"', field: 'intents' });
      }

      const prompt = typeof body.prompt === 'string' ? sanitizePrompt(body.prompt) : '';

      // 4. Rate limit (per caller, then global).
      const retryAfter = rateLimit(caller);
      if (retryAfter > 0) {
        audit(`prompt[deny] reason=429 caller=${caller}`);
        res.set('Retry-After', String(retryAfter));
        return sendError(res, 'rate_limited');
      }

      // 4b. Daily chat spend cap. Enforced on the read path — it is the
      // expensive, conversation-driving call, and blocking it also halts any
      // follow-on auto-write. Returns a plain 200 so the chat surfaces a friendly
      // message (no error) and no Claude process is spawned (so no further spend).
      if (mode === 'read' && budget.exceeded()) {
        audit(`prompt[deny] reason=budget caller=${caller} spent=$${budget.spent().toFixed(4)}/${budget.limit}`);
        return res.status(200).json({
          text: budgetNotice(language, budget.limit, branding().agentName),
          proposal: null,
          tools_used: [],
          truncated: false,
        });
      }

      // 5. Concurrency semaphore.
      if (activeRuns >= MAX_CONCURRENT_RUNS) {
        audit(`prompt[deny] reason=503-busy caller=${caller}`);
        return sendError(res, 'busy');
      }
      activeRuns += 1;

      const started = Date.now();
      const abort = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) abort.abort();
      });

      // The run's own name, and the bearer the relay will know it by. Everything
      // this request sends to Home Assistant — the agent's tool calls and the
      // camera read below — carries it, so a record of either names its run even
      // while another run is in flight.
      const runId = crypto.randomBytes(6).toString('hex');

      // 6w. A confirmed write: the core carries out every action itself and
      //     answers with what Home Assistant answered to each (execute.js). No
      //     agent runs, so nothing re-types a target, a write costs nothing, and
      //     no retry can repeat an action. 200 only when every action was carried
      //     out; otherwise 502 `action_failed` with the same `actions`.
      if (mode === 'write') {
        let actions;
        try {
          actions = await execute(intents, actFor(runId), {
            deadline: started + TIMEOUT_MS, observe: watchFor ? watchFor(runId) : null,
          });
        } finally {
          activeRuns -= 1;
        }
        actions = actions.map((a) => (a.ok ? a : { ...a, error: redact(a.error) }));
        const allOk = actions.every((a) => a.ok);
        audit(`prompt[write] run=${runId} caller=${caller}${conversationId ? ` conv=${conversationId}` : ''}`
          + ` lang=${language} surface=${body.surface || '-'} status=${allOk ? 200 : ERRORS.action_failed[0]}`
          + ` dur=${((Date.now() - started) / 1000).toFixed(1)}s actions=${actions.map((a) => (
            `${a.intent}(${a.target}):${a.ok ? 'ok' : 'failed'}`)).join(',')}`);
        if (!allOk) return sendError(res, 'action_failed', { actions });
        return res.json({
          text: '', proposal: null, tools_used: [...new Set(actions.map((a) => a.intent))], truncated: false, actions,
        });
      }

      let runHandle = null;
      let imagePath = null;
      try {
        // What this read may do: live context (the same list the run itself
        // allowlists, so the two cannot disagree), and the only cameras it may
        // read are the one this request named or the ones it listed, if any. A web-granted read may
        // do nothing in Home Assistant, so no bearer is minted for it at all.
        runHandle = grant ? null : await beginRun(runId, {
          basenames: READ_HA_BASENAMES,
          cameras: imageEntity ? [imageEntity] : [],
          ...(cameras ? { lookAt: cameras } : {}),
        });
        // Fetch the requested camera snapshot (if any) before running Claude; a
        // failed fetch simply yields no image and the model answers without vision.
        imagePath = imageEntity
          ? await fetchSnapshot(imageEntity, { url: coreRelayUrl, token: runHandle.token }, workDir)
          : null;
      } catch (err) {
        activeRuns -= 1;
        await endRun(runHandle);
        if (imagePath) fsp.rm(imagePath, { force: true }).catch(() => {});
        audit(`prompt[deny] reason=503-no-run caller=${caller}`);
        console.error(`[prompt] run ${runId} could not be prepared: ${redact(err.message || String(err))}`);
        return sendError(res, 'busy');
      }

      // For streaming, open an NDJSON response now and emit REDACTED text deltas
      // as the answer generates — one JSON object per line, which the companion
      // integration consumes with a plain aiohttp line reader. A safety window
      // holds back the trailing chars so a secret split across fragments is
      // redacted before any of it ships; the terminal `done` line is
      // authoritative. If no deltas arrive (older CLI / no streamable text), the
      // client simply gets the final `done` line — no breakage.
      let emittedLen = 0;
      let onText;
      if (streaming) {
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson',
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no',
        });
        onText = (fullText) => {
          // Once this run met a refusal (its token, or Home Assistant's
          // certificate), whatever the model goes on to write is a guess:
          // nothing more of it ships.
          if (refusal(runId) !== null) return;
          const redacted = redact(fullText);
          // What may go out is the stream's hold-back rule (security.js), which
          // also keeps every character whole.
          const safeLen = streamableEnd(redacted, STREAM_SAFETY_WINDOW, redact);
          if (safeLen > emittedLen) {
            const chunk = redacted.slice(emittedLen, safeLen);
            emittedLen = safeLen;
            try { res.write(`${JSON.stringify({ type: 'delta', text: chunk })}\n`); } catch { /* client gone */ }
          }
        };
      }

      let outcome;
      let attempts = 0;
      let servedWarm = false;
      // Why each retry was needed, in order, for the audit below. A run that only
      // succeeded on the second attempt looked identical to a clean one before —
      // which is how a whole class of silent failures stayed invisible (#58) —
      // and a failure that was retried named only how its LAST attempt ended.
      const retriedFrom = [];
      let spent = 0; // real API cost of EVERY attempt (billed even on a failed/degraded read)
      const spentTokens = new Map(); // tokens of every attempt, per model
      // Resolved ONCE here so the run and the audit can't disagree about which
      // model actually served the turn (empty → Claude default).
      const resolvedModel = resolveChatModel({
        surface: body.surface, vision: Boolean(imagePath),
        models: { model, voiceModel, cameraModel },
      });
      try {
        // 6. Run the agent (stateless, scrubbed, deny-by-default). A read whose run
        //    fails to a TRANSIENT reason is retried (the identical prompt commonly
        //    succeeds), EXCEPT a camera-vision read (its snapshot is single-use) or
        //    a stream that already shipped deltas (they cannot be un-sent). One
        //    logical request holds the one concurrency slot across its attempts.
        for (;;) {
          attempts += 1;
          const warmRead = Boolean(sessionPool) && attempts === 1 && !imageEntity && !grant && body.edit_automation === undefined;
          // The cached answer is as old as the last request to Home Assistant. A
          // refused token is never asked about again here (each refusal counts as
          // a failed login there); a fresh read finds out by itself.
          if (warmRead && haConfigured && haMcpAuth() !== 'unauthorized') {
            try { await probeHa(); } catch { /* the pool then judges by the last answer */ }
          }
          // eslint-disable-next-line no-await-in-loop
          outcome = await runAgent({
            bin: claudeBin,
            settings: claudeSettings,
            prompt,
            mcpConfigPath: runHandle ? runHandle.mcpConfigPath : undefined,
            // A voice turn uses the (optional) faster voice model — spoken replies
            // are short, so lower latency beats raw capability. Falls back to the
            // normal model when unset.
            model: resolvedModel,
            cwd: workDir,
            signal: abort.signal,
            history: conversationId && !grant
              ? conversations.recent(conversationId) : undefined,
            imagePath,
            onText,
            // Raw HA language tag → the model answers in the user's own language
            // (the runner validates it as a well-formed tag before use). Distinct
            // from `language` above (the en/uk/pl-normalized code for notices).
            language: body.language,
            // "voice" → append a spoken-aloud brevity directive (read only).
            surface: body.surface,
            // Existing automation config → the model MODIFIES it (read only): the
            // runner embeds it and returns the full updated config in `automation`.
            editAutomation: body.edit_automation,
            // Remembered facts → rendered as data; the answer may suggest a change.
            memory,
            // Where the request was spoken from → data for this turn alone.
            area,
            // Cameras the model may look at, through the relay's own tool.
            cameras,
            // Live `ha` tool names, so a run allowlists what HA actually publishes.
            haTools: haToolCatalog,
            // The web this read was granted; the run is then house-blind.
            web: grant,
            // First attempt gets the full ceiling; a retry gets only what's LEFT of
            // the one-request budget, so TOTAL wall-clock across attempts never
            // exceeds TIMEOUT_MS (the client can pair its timeout to that one bound).
            timeoutMs: attempts === 1 ? undefined : Math.max(0, TIMEOUT_MS - (Date.now() - started)),
            // A warm session serves a plain read only: never one with a snapshot
            // of its own (a per-run file), a web-granted read, an automation edit,
            // or a retry.
            warm: warmRead
              ? { pool: sessionPool, caller, runToken: runHandle ? runHandle.token : '' } : null,
          });
          if (outcome.warm) servedWarm = true;
          spent += Number(outcome.costUsd) || 0;
          addRunTokens(spentTokens, outcome.tokens);
          // Learn the published tool names from EVERY attempt (success or not) —
          // this is what makes the next run track an HA rename on its own.
          if (Array.isArray(outcome.haTools) && outcome.haTools.length > 0) {
            haToolCatalog = outcome.haTools;
          }
          // This run met a refusal (Home Assistant refused its token, or the
          // add-on refused Home Assistant's certificate): whatever the model wrote
          // about it is a guess, and only a person can change the answer — so the
          // run ends here under its own reason, and is never retried. Its cost
          // stays billed above.
          const refused = refusal(runId);
          if (refused !== null) {
            outcome = refusedOutcome(refused, outcome);
            break;
          }
          const retryable = outcome.status === 'error'
            && (!imagePath || outcome.reason === 'tool-name-mismatch')
            && !(streaming && emittedLen > 0)
            && RETRYABLE_REASONS.has(outcome.reason)
            && attempts < MAX_ATTEMPTS
            && !res.writableEnded // client still connected
            && (TIMEOUT_MS - (Date.now() - started)) > MIN_RETRY_BUDGET_MS; // budget left to be worth it
          if (!retryable) break;
          retriedFrom.push(outcome.reason);
          // eslint-disable-next-line no-await-in-loop
          await delay(RETRY_BACKOFF_MS);
        }
      } finally {
        activeRuns -= 1;
        // The bearer and the configuration file die with the run, whatever ended
        // it — an answer, a timeout, an abort or a kill.
        await endRun(runHandle);
        // Always delete the snapshot — it lived only for this one call.
        if (imagePath) fsp.rm(imagePath, { force: true }).catch(() => {});
      }
      // Bill EVERY attempt's real cost against the daily cap — including a failed or
      // degraded read (the tokens were spent regardless of the final outcome).
      if (reportsCost()) budget.add(spent);

      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      // The prompt is audited by its length and hash, never its text.
      const detail = `len=${Buffer.byteLength(prompt, 'utf8')} sha=${sha12(prompt)}`;
      const base = `run=${runId} caller=${caller}${conversationId ? ` conv=${conversationId}` : ''}`
        + `${imageEntity ? ` img=${imageEntity}${imagePath ? '' : '(fetch-failed)'}` : ''}${cameras ? ` cameras=${cameras.length}` : ''}`
        + ` lang=${language} langdir=${safeLangTag(body.language) || '-'}`
        + ` surface=${body.surface || '-'} model=${sanitizeId(resolvedModel, 64) || 'default'}`
        + `${body.edit_automation !== undefined ? ' edit=1' : ''}${memory ? ` memory=${memory.length}` : ''}${area ? ' area=1' : ''}`
        + `${grant ? ' web=1' : ''}${servedWarm ? ' warm=1' : ''} ${detail}`;

      // A streaming READ must NEVER terminate with `{type:"error"}` — the
      // integration's NDJSON reader treats that as fatal and the chat hard-fails,
      // which would defeat graceful degradation on the primary path. So every
      // streaming-read failure (a transient error surviving retry, OR a timeout)
      // ends with a friendly `done` carrying the degrade body. The NDJSON headers
      // are already sent, so there is no HTTP status to set. (Writes never stream.)
      const streamDone = (payload) => {
        try { res.write(`${JSON.stringify({ type: 'done', ...payload })}\n`); } catch { /* client gone */ }
        try { res.end(); } catch { /* client gone */ }
      };
      // `reason` is the failed run's reason token, the one chat_health records,
      // so a client can tell a sign-in to renew from a passing failure.
      const degradedBody = (reason) => ({
        text: outcome.refusal ? refusalNotice(language, outcome.refusal) : DEGRADE_TEXT[language],
        proposal: null, tools_used: [], truncated: false, degraded: true, reason,
        // Which credential the engine refused, when the adapter named it.
        ...(reason === 'auth-expired' && REFUSED_CREDENTIALS.has(outcome.credential)
          ? { credential: outcome.credential } : {}),
        // Deltas already went out: they were an incomplete answer, and `text`
        // is to be shown after them.
        ...(emittedLen > 0 ? { partial: true } : {}),
      });
      if (outcome.status === 'ok') authState.record(true);
      else if (outcome.reason === 'auth-expired') authState.record(false, outcome.credential);
      // How the earlier attempts of a request that still failed ended.
      const retried = retriedFrom.length ? ` retried=${retriedFrom.join('+')}` : '';
      if (outcome.status === 'timeout') {
        audit(`prompt[read] ${base} status=504${retried} dur=${seconds}s${spendFields(spentTokens, reportsCost() ? spent : null)}`);
        chatHealth.record(false, 'timeout', false);
        if (streaming) { streamDone(degradedBody('timeout')); return undefined; }
        return sendError(res, 'timeout');
      }
      // How a read that did not succeed ends: a run that failed, or a refusal met
      // after it, by a device lookup.
      const endFailed = () => {
        // Observability: carry the reason + whatever turns/tools the failed run did
        // show into the audit — all of this was dropped before, leaving 500s blind.
        const reason = outcome.reason || 'unknown';
        const diag = `reason=${reason} attempts=${attempts}${retried} turns=${outcome.numTurns ?? '?'}`
          + ` tools=${(outcome.toolsUsed || []).map((t) => sanitizeId(t, 64)).join('|') || '-'}`
          + spendFields(spentTokens, reportsCost() ? spent : null);
        console.error(`[prompt] run failed (${caller}): ${reason} — ${redact(outcome.message || 'unknown')}`);
        // Never let the chat die — degrade to a friendly 200 (the run already
        // retried where it could).
        // Health signal reflects the USER's experience, not the raw envelope.
        // A streaming read that already shipped deltas hit a late/transient error
        // but the user still received a real answer — an ABSORBED transient
        // (recovered), NOT user-visible degradation. Only a turn where the user
        // gets the apology (no content streamed) counts as degraded. (The audit
        // below still records the raw `200-degraded reason=` either way.)
        // A refusal is never absorbed: the user was left with a guess.
        const delivered = streaming && emittedLen > 0 && !outcome.refusal;
        chatHealth.record(delivered, delivered ? null : reason, delivered);
        audit(`prompt[read] ${base} status=200-degraded ${diag} dur=${seconds}s`);
        if (streaming) { streamDone(degradedBody(reason)); return undefined; }
        return res.status(200).json(degradedBody(reason));
      };
      if (outcome.status !== 'ok') return endFailed();

      // (Cost was already billed for every attempt above, via budget.add(spent).)
      // Remember whether the read path reached the HA MCP server (for /api/status).
      // Only move the signal when the read gave real evidence (used the ha tool, or
      // saw it connected at init); a read that never touched MCP leaves the last
      // known value — this stops a state-free turn right after a restart from
      // falsely flipping ha_mcp_connected and raising a bogus "MCP unreachable".
      if (outcome.mcpConnected != null) lastMcpConnected = outcome.mcpConnected;

      // 7. Output: redact secrets from EVERY model-shaped field before it
      // leaves the add-on — text, the whole proposal (summary + each intent's
      // free-form data), and the tool names.
      // A device the model NAMED becomes an entity id here, by Home Assistant's own
      // matcher (targets.js), or the proposal / draft does not leave at all and the
      // answer says which name was not found or not one device.
      // A web-granted read is answer-only, decided from the GRANT: whatever the
      // run returned beside its text is dropped here, so an engine or a decoder
      // that let a page fill another field still cannot hand it on.
      const answer = grant
        ? { ...outcome, proposal: null, automation: null, memoryChange: null }
        : outcome;
      let answerText = answer.text;
      let replaced = false;
      let resolved = { proposal: null, automation: null };
      if (answer.proposal || answer.automation) {
        let problems;
        try {
          if (!lookupFor) throw new Error('no Home Assistant to look the devices up in');
          ({ problems, ...resolved } = await resolveAnswer(
            { proposal: answer.proposal, automation: answer.automation },
            lookupFor(runId),
            { known: body.edit_automation !== undefined ? entityIdsIn(body.edit_automation) : [] },
          ));
        } catch (err) {
          // A lookup comes after the run, so its own error names a refusal.
          const refused = upstreamRefusal({ error: err });
          if (refused !== null) {
            outcome = refusedOutcome(refused, outcome);
            return endFailed();
          }
          console.error(`[prompt] device lookup failed (${caller}): ${redact(err.message)}`);
          resolved = { proposal: null, automation: null };
          problems = [{ problem: err.tooLarge ? 'too_large' : 'unavailable', ref: '', candidates: [] }];
        }
        if (problems.length > 0) {
          answerText = targetNotice(language, problems);
          replaced = true;
        }
      }
      // Health signal: a successful read (recovered=true if a retry rescued it),
      // recorded once the device lookup can no longer end it as refused: one
      // read, one record.
      chatHealth.record(true, null, attempts > 1);

      // What this turn kept, repeats and is measured by: the answer, redacted whole.
      const text = redact(answerText);
      const modelText = replaced ? redact(answer.text) : text;
      // Remember this read turn (redacted text only) so the next turn in the same
      // conversation has context. Never a web-granted turn: its text came from
      // pages nobody vetted, and the next turn may propose.
      if (conversationId && !grant) {
        conversations.append(conversationId, prompt, text);
      }
      const proposal = resolved.proposal ? redactDeep(resolved.proposal, redact) : null;
      // Automation draft (read-side): a model-drafted automation config, redacted like the
      // proposal. Additive/optional — absent on every non-automation turn, so an
      // old integration that doesn't read it is unaffected. The add-on never
      // commits it; the integration re-validates + writes it in-process on confirm.
      const automation = resolved.automation ? redactDeep(resolved.automation, redact) : null;
      // A suggested memory change (read-side): new fact texts redacted like the
      // answer and held to the fact bounds again AFTER redaction (a marker can
      // lengthen a text); ids already bounded to the ones this request sent.
      // Absent unless the request carried `memory` and the message asked to
      // remember or forget, or when nothing is left.
      const remember = memory && answer.memoryChange
        ? answer.memoryChange.remember.map((t) => factText(redact(t))).filter(Boolean) : [];
      const forget = memory && answer.memoryChange ? answer.memoryChange.forget : [];
      const memoryChange = remember.length || forget.length ? { remember, forget } : null;
      const toolsUsed = outcome.toolsUsed.map((t) => redact(t));

      audit(
        `prompt[read] ${base} status=200 dur=${seconds}s turns=${outcome.numTurns ?? '?'}`
        + ` tools=${outcome.toolsUsed.map((t) => sanitizeId(t, 64)).join('|') || '-'}`
        + ` out=${Buffer.byteLength(text, 'utf8')}B${outcome.truncated ? ' truncated' : ''}`
        + `${attempts > 1 ? ` attempts=${attempts} recovered=${retriedFrom[retriedFrom.length - 1]}` : ''}`
        + `${outcome.mcpFailed ? ' mcp=FAILED' : ''}${proposal ? ' proposal=yes' : ''}`
        + `${automation ? ' automation=draft' : ''}`
        + `${memoryChange ? ` memory_change=+${memoryChange.remember.length}-${memoryChange.forget.length}` : ''}`
        + `${spendFields(spentTokens, reportsCost() ? spent : null)}`,
      );
      if (outcome.mcpFailed) {
        console.error('[prompt] HA MCP server did not connect — check the add-on log for the resolved Core address, that the Model Context Protocol Server integration is installed, and the HA token');
      }

      const responseBody = {
        text,
        proposal,
        // Only present when the model drafted an automation, so the field is
        // absent — not null — for ordinary turns; the integration keys on its
        // presence and old clients ignore it.
        ...(automation ? { automation } : {}),
        ...(memoryChange ? { memory_change: memoryChange } : {}),
        tools_used: toolsUsed,
        truncated: outcome.truncated,
      };
      if (streaming) {
        // Flush any tail the safety window held back, then one terminal `done`
        // line carrying the authoritative payload (full redacted text + proposal).
        // The deltas reconstruct `text`, except that a notice in place of the
        // model's text follows what already went out (lastDelta); the client
        // treats `done` as truth.
        const tail = lastDelta(text, emittedLen, replaced, modelText);
        if (tail) res.write(`${JSON.stringify({ type: 'delta', text: tail })}\n`);
        res.write(`${JSON.stringify({ type: 'done', ...responseBody })}\n`);
        return res.end();
      }
      res.json(responseBody);
    },
  );

  app.use((req, res) => sendError(res, 'not_found'));

  // Express error funnel: body-parser errors and anything a handler throws.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return;
    if (err && err.type === 'entity.too.large') {
      return sendError(res, 'body_too_large', { limit_bytes: MAX_BODY_BYTES });
    }
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
      return sendError(res, 'invalid_json');
    }
    // Other body-parser refusals (undecodable compressed stream, unsupported
    // encoding or charset, aborted upload) are the caller's fault, not ours.
    if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
      return sendError(res, 'unreadable_body');
    }
    console.error('[prompt] handler error:', err && err.message ? err.message : err);
    sendError(res, 'internal');
  });

  return app;
}

module.exports = {
  createPromptApp, createRateLimiter, createBudget, createChatHealth, createAuthState, fileStore, fetchSnapshot, resizeSnapshot, Bucket,
  resolveChatModel, USAGE_TIMEOUT_MS, USAGE_READER_TIMEOUT_MS,
};
