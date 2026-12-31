'use strict';

// Typed secrets never reach the audit log. Every value here is made up.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { maskSecrets } = require('../server/audit-mask.js');

const SECRET = 'FAKEsecret0123456789';

const FORMS = [
  `curl -H "Authorization: Bearer ${SECRET}" x`,
  `curl -H 'Authorization: ${SECRET}' x`,
  `echo Bearer ${SECRET}`,
  `tool --token ${SECRET} --x`,
  `tool --password=${SECRET}`,
  `tool --client-secret "${SECRET} with spaces"`,
  `tool --api-key '${SECRET}'`,
  `HA_TOKEN=${SECRET} tool`,
  `export db_password="${SECRET}"`,
  `curl "http://x/y?api_key=${SECRET}&a=1"`,
  `curl "http://x/y?access_token=${SECRET}"`,
  `{"password":"${SECRET}"}`,
  `{"new_password": "a \\" ${SECRET}"}`,
  `curl -d "{\\"secret\\": \\"${SECRET}\\"}" x`,
  `{"code":"${SECRET}"}`,
  `password: ${SECRET}`,
  `curl -H "X-API-Key: ${SECRET}" x`,
  `curl -u admin:${SECRET} x`,
  `git clone https://user:${SECRET}@example.invalid/r`,
  `echo eyJGQUtF.eyJ${SECRET}.c2ln`,
  `{"token":"${SECRET}`,
  `tool --token \\\n ${SECRET}`,
  `{"command":"tool --password \\\\\\n ${SECRET}"}`,
  `hass-cli service call lock.unlock --arguments entity_id=lock.door,code=${SECRET}`,
  `curl -uadmin:${SECRET} x`,
  `curl -su admin:${SECRET} x`,
  `curl --user=admin:${SECRET} x`,
  `curl -u "admin:${SECRET} with spaces" x`,
  `curl -u 'admin:${SECRET} with spaces' x`,
  `tool --password abc\\ ${SECRET}`,
  `tool --password "abc"'${SECRET}'`,
  `tool --password=abc"${SECRET}"`,
  `curl -H "Authorization: ApiKey ${SECRET}" x`,
  `curl -H 'Authorization: Custom v=1, sig=${SECRET}' x`,
  `{"authorization":"Custom ${SECRET}"}`,
  `{"token":{"value":"${SECRET}"}}`,
  `{"data":{"password":["${SECRET}"]}}`,
  `tool --password $'a\\' ${SECRET}'`,
  `tool --password abc\\$${SECRET}`,
  `tool --password 'abc'\\''${SECRET}'`,
  `curl https://:${SECRET}@example.invalid/x`,
  `curl https://${SECRET}@example.invalid/x`,
  `curl -u :${SECRET} x`,
  `curl -u admin:ab\\ ${SECRET} x`,
  `curl -u "admin:a\\"${SECRET}" x`,
  `{"usercode":"${SECRET}","code_slot":1}`,
  `hass-cli service call zwave_js.set_lock_usercode --arguments code_slot=1,usercode=${SECRET}`,
  `tool --pin ${SECRET}`,
  `tool --password ab,${SECRET}`,
  `tool --password=x{${SECRET}}[1]`,
  `tool --password "a;b|(${SECRET})"`,
  `tool --password -${SECRET}`,
  `curl -d 'password=my ${SECRET}&a=1' x`,
  `db_password=a,b${SECRET} tool`,
  `tool --password $'a\\'${SECRET}'`,
  `curl -d 'user=a&password=my ${SECRET}' x`,
  `curl -H 'X-Token: my ${SECRET}' x`,
  `curl -u "admin:a&${SECRET}" x`,
  `curl -u 'admin:a&${SECRET}' x`,
  `curl https://user:p@${SECRET}@example.invalid/x`,
  `curl -H "X-API-Key: a&b=${SECRET}" x`,
  `curl -H 'Authorization: Custom a&${SECRET}' x`,
  `curl -d 'password=a&${SECRET}' x`,
];

test('each form of a typed secret is masked', () => {
  for (const form of FORMS) {
    const out = maskSecrets(form);
    assert.doesNotMatch(out, /FAKEsecret|with spaces/, form);
    assert.match(out, /\*\*\*/, form);
  }
});

test('domain, service and entity stay readable', () => {
  const plain = [
    'curl -X POST http://supervisor/core/api/services/light/turn_on',
    '{"entity_id":"input_text.wifi_password","domain":"light","service":"turn_on"}',
    'hass-cli service call light.turn_on --arguments entity_id=light.desk',
  ];
  for (const line of plain) assert.equal(maskSecrets(line), line);
  assert.equal(maskSecrets('{"code_slot":1}'), '{"code_slot":1}');
  assert.equal(
    maskSecrets(`a --arguments code=${SECRET},entity_id=lock.door`),
    'a --arguments code=***,entity_id=lock.door',
  );
  assert.equal(maskSecrets('sort -u file.txt'), 'sort -u file.txt');
  assert.equal(maskSecrets('git clone https://git@example.invalid/r'), 'git clone https://git@example.invalid/r');
  assert.equal(maskSecrets('{"protect_secrets":true,"entity_id":"light.desk"}'), '{"protect_secrets":true,"entity_id":"light.desk"}');
  assert.equal(
    maskSecrets(`curl "http://x/y?token=${SECRET}" http://x/api/services/light/turn_on`),
    'curl "http://x/y?token=***" http://x/api/services/light/turn_on',
  );
  assert.equal(maskSecrets(`{"entity_id":"lock.door","code":"${SECRET}"}`), '{"entity_id":"lock.door","code":"***"}');
});

test('long runs of backslashes and spaces cost no more than their length', () => {
  const run = '\\'.repeat(100000);
  const started = Date.now();
  maskSecrets(` -${'u'.repeat(200000)} ${'token='.repeat(30000)} ${'--token '.repeat(30000)}`);
  maskSecrets('\\n-u'.repeat(60000));
  maskSecrets(`${run} "${run}x token=\\"${run}x --token ${run} ${' '.repeat(100000)} -u ${run}`);
  assert.ok(Date.now() - started < 2000);
});

test('a long run of word characters is masked in linear time', () => {
  const started = Date.now();
  maskSecrets(`${'a'.repeat(200000)} ${'token'.repeat(20000)}`);
  assert.ok(Date.now() - started < 2000);
});

// The hook masks before it cuts, so a secret lying across the 300-character cut
// leaves no prefix of itself behind.
test('cc-hook-audit masks a command and tool arguments, across the cut too', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-mask-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hook = path.resolve(__dirname, '../../rootfs/usr/local/bin/cc-hook-audit');
  const pad = 'p'.repeat(250);
  for (const [tool, input] of [
    ['Bash', { command: `ha core restart # ${pad} --token ${SECRET}` }],
    ['mcp__hass__set_thing', { note: pad, password: SECRET }],
    ['Bash', { command: `ha core restart --token \\\n  ${SECRET}` }],
  ]) {
    const log = path.join(dir, 'claude-audit.log');
    fs.rmSync(log, { force: true });
    const r = spawnSync('bash', [hook], {
      input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: input }),
      env: { ...process.env, CC_AUDIT_DATA_DIR: dir }, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /FAKE/, tool);
    assert.match(fs.readFileSync(log, 'utf8'), /p{100}|--token +\*\*\*/, tool);
    assert.equal(fs.statSync(log).mode & 0o777, 0o600);
  }
});
