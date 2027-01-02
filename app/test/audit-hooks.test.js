'use strict';

// The console hooks end to end: what the safety backup records and says, which
// service calls the audit log catches, and what never reaches that log.

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const BIN = path.resolve(__dirname, '../../rootfs/usr/local/bin');
const has = (cmd) => spawnSync('bash', ['-c', `command -v ${cmd}`]).status === 0;

// A data directory and a PATH on which ha-backup is a stub: it counts its calls,
// takes a moment, fails while the file `fail` exists (after a line of other
// noise), and ends as a timed-out one does while `mute` exists. flock and timeout are
// stood in only where the machine has none (a developer's macOS).
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-hooks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stubs = path.join(dir, 'bin');
  fs.mkdirSync(stubs);
  const stub = (name, body) => fs.writeFileSync(path.join(stubs, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  stub('ha-backup', `echo x >> "${dir}/calls"; sleep 1
if [ -e "${dir}/mute" ]; then exit 124; fi
if [ -e "${dir}/fail" ]; then echo 'warning: slow answer' >&2; echo 'backup FAILED: no space left, token=fake-backup-secret' >&2; exit 1; fi
echo "backup created: $1 (abc123)"`);
  stub('ha-notify', 'exit 0');
  stub('curl', 'exit 0');
  if (!has('flock')) stub('flock', 'exec perl -MFcntl=:flock -e \'open(my $f, ">&=", $ARGV[-1]) or die; flock($f, LOCK_EX) or die\' -- "$@"');
  if (!has('timeout')) stub('timeout', 'shift; exec "$@"');
  const env = { ...process.env, PATH: `${stubs}:${process.env.PATH}`, CC_AUDIT_DATA_DIR: dir };
  const read = (name) => { try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return ''; } };
  return { dir, env, read, calls: () => read('calls').split('\n').filter(Boolean).length };
}

const RISKY = { tool_name: 'Edit', tool_input: { file_path: '/config/configuration.yaml' } };

function backup(fx) {
  return new Promise((resolve) => {
    const child = spawn('bash', [path.join(BIN, 'cc-hook-backup')], { env: fx.env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (status) => resolve({ status, out }));
    child.stdin.end(JSON.stringify(RISKY));
  });
}

function toldOfFailure(run) {
  assert.equal(run.status, 0, 'the tool is always allowed');
  assert.match(run.out, /^\{[^\n]*\}\n$/, 'one JSON object on one line');
  const said = JSON.parse(run.out).hookSpecificOutput;
  assert.equal(said.hookEventName, 'PreToolUse');
  assert.equal(said.permissionDecision, undefined);
  assert.match(said.additionalContext, /backup.*FAILED/i);
  assert.match(said.additionalContext, /no space left/);
  assert.doesNotMatch(said.additionalContext, /fake-backup-secret/);
}

test('a failed backup leaves no marker, tells the agent, and the next change tries again', async (t) => {
  const fx = fixture(t);
  fs.writeFileSync(path.join(fx.dir, 'fail'), '');
  toldOfFailure(await backup(fx));
  assert.equal(fx.read('.claude-last-backup'), '');
  assert.match(fx.read('claude-audit.log'), /backup FAILED: .*no space left/);
  assert.doesNotMatch(fx.read('claude-audit.log'), /fake-backup-secret/);
  fs.rmSync(path.join(fx.dir, 'fail'));
  const next = await backup(fx);
  assert.equal(fx.calls(), 2);
  assert.equal(next.out, '');
  assert.match(fx.read('.claude-last-backup'), /^\d+\n$/);
});

// The audit log's failure line, less its timestamp. The prefix is there once.
function failureLine(fx) {
  const line = fx.read('claude-audit.log').replace(/^\S+ \S+ {2}/, '').replace(/\n$/, '');
  assert.match(line, /^backup FAILED: /);
  assert.equal(line.split('backup FAILED: ').length, 2, line);
  return line;
}

const reason = (run) => JSON.parse(run.out).hookSpecificOutput.additionalContext;

test('a refusal is logged and told under one prefix', async (t) => {
  const fx = fixture(t);
  fs.writeFileSync(path.join(fx.dir, 'fail'), '');
  const run = await backup(fx);
  assert.match(failureLine(fx), /warning: slow answer .*no space left/);
  assert.doesNotMatch(reason(run), /backup FAILED: /);
});

test('a backup that gives no answer is logged under one prefix', async (t) => {
  const fx = fixture(t);
  fs.writeFileSync(path.join(fx.dir, 'mute'), '');
  const run = await backup(fx);
  assert.equal(failureLine(fx), 'backup FAILED: ha-backup gave no answer within 150 seconds');
  assert.match(reason(run), /Reason: ha-backup gave no answer within 150 seconds$/);
});

test('one successful backup serves the window', async (t) => {
  const fx = fixture(t);
  assert.equal((await backup(fx)).out, '');
  assert.equal((await backup(fx)).out, '');
  assert.equal(fx.calls(), 1);
  assert.equal(fs.statSync(path.join(fx.dir, 'claude-audit.log')).mode & 0o777, 0o600);
});

test('two hooks at once make one backup, and the second waits for it', async (t) => {
  const fx = fixture(t);
  const both = await Promise.all([backup(fx), backup(fx)]);
  assert.equal(fx.calls(), 1);
  assert.deepEqual(both.map((r) => r.out), ['', '']);
});

test('two hooks at once are both told when that one backup fails', async (t) => {
  const fx = fixture(t);
  fs.writeFileSync(path.join(fx.dir, 'fail'), '');
  const both = await Promise.all([backup(fx), backup(fx)]);
  assert.equal(fx.calls(), 1);
  both.forEach(toldOfFailure);
});

function audit(fx, command) {
  fs.rmSync(path.join(fx.dir, 'claude-audit.log'), { force: true });
  const input = JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command } });
  const r = spawnSync('bash', [path.join(BIN, 'cc-hook-audit')], { input, env: fx.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return fx.read('claude-audit.log').replace(/^\S+ \S+ {2}/, '').replace(/\n$/, '');
}

test('a service call is logged whatever address it goes through', (t) => {
  const fx = fixture(t);
  for (const command of [
    'curl -X POST http://supervisor/core/api/services/light/turn_on',
    'curl -X POST "$HA_URL/api/services/light/turn_on" -d \'{"entity_id":"light.desk"}\'',
    'curl -X POST http://homeassistant:8123/api/services/lock/unlock',
    'curl -X POST "${HA_URL}/api/services/$domain/$service"',
    'hass-cli service call light.turn_on --arguments entity_id=light.desk',
    'hass-cli -o json service call light.turn_on',
  ]) {
    assert.equal(audit(fx, command), `cmd: ${command}`);
  }
  assert.equal(
    audit(fx, 'curl http://homeassistant:8123/api/serv\\\nices/light/turn_on'),
    'cmd: curl http://homeassistant:8123/api/services/light/turn_on',
  );
  assert.equal(audit(fx, 'ha  core  restart'), 'cmd: ha  core  restart');
  for (const command of ['curl "$HA_URL/api/services"', 'curl http://homeassistant:8123/api/services/', 'hass-cli service list']) {
    assert.equal(audit(fx, command), '', command);
  }
});
