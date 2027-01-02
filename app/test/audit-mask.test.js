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

const masksAll = (forms) => {
  const leaks = forms.filter((form) => /FAKEsecret/.test(maskSecrets(form)));
  assert.deepEqual(leaks, []);
  for (const form of forms) assert.match(maskSecrets(form), /\*\*\*/, form);
};

test('a quote escaped inside a value does not end it', () => {
  const raw = String.raw;
  masksAll([
    raw`curl -d "{\"password\":\"ab\\\"${SECRET}\"}" x`,
    raw`curl -d "{\"password\":\"ab\\\" ${SECRET}\"}" x`,
    raw`echo "{\"a\":\"{\\\"token\\\":\\\"b\\\\\\\" ${SECRET}\\\"}\"}"`,
    raw`curl -d "{\"token\":\"a\\\\\",\"password\":\"my ${SECRET}\"}" x`,
    raw`tool --password \"ab\"${SECRET}`,
    raw`curl -d "{'password':'a\\' ${SECRET}'}" x`,
    raw`curl -d "{'token':'a\','password':'my ${SECRET}'}" x`,
    raw`curl -H "X-Token: \"a\" ${SECRET}" x`,
    raw`curl -d "password=\"a\" ${SECRET}" x`,
    raw`curl -d "password=\$; ${SECRET}" x`,
    raw`curl -d "password=''; ${SECRET}" x`,
    raw`tool --token=\""]\"|'${SECRET}" x`,
    raw`curl -H 'X-Token: "a" ${SECRET}' x`,
    raw`curl -d 'password=it'\''s ${SECRET}' x`,
    raw`curl -d 'password=a'\'' ${SECRET}' x`,
    raw`tool --password 'a'\'' ${SECRET}'`,
    raw`curl -H "X-Token: a"'${SECRET}' x`,
    raw`tool --token \"a\"'${SECRET}'`,
    raw`echo "--token a"'${SECRET}'`,
    raw`curl -H $'X-Token: a\' ${SECRET}' x`,
    raw`bash -c $'tool --token \'my ${SECRET}\''`,
    raw`bash -c "tool --token 'a'\" ${SECRET}\""`,
    raw`x {"command":"t --token 'a'\"\\\" ${SECRET}\""} x`,
    raw`bash -c "tool --token \$'a\\'; ${SECRET}'"`,
    raw`bash -c "tool --token a\\;' ${SECRET}'"`,
    raw`x {"command":"tool --token $'a\\' ${SECRET}'"} x`,
    raw`bash -c "curl -u \$'bob:a\\' ${SECRET}'"`,
    raw`bash -c 'curl -u '\''bob:my ${SECRET}'\'' x'`,
    raw`bash -c 'curl -u $'\''bob:a; ${SECRET}'\'''`,
    raw`bash -c 'tool --password '\''my ${SECRET}'\'' x'`,
  ]);
});

test('a quote that is not quoting does not hide where a value ends', () => {
  const requests = [
    `curl -d 'password=my ${SECRET}' x`,
    `curl -d 'password=a&${SECRET}' x`,
    `curl -H 'X-Token: my ${SECRET}' x`,
    `curl -H 'Authorization: Custom a ${SECRET}' x`,
    `curl -H "X-Token: my ${SECRET}" x`,
    `curl -H 'X-Token: my "x" ${SECRET}' x`,
    `tool --password 'my ${SECRET}'`,
  ];
  const before = [
    "# don't\n", "# don't ", 'echo hi # say "x\n', "echo 'a' # it's \"here\n", "cat <<E\ndon't\nE\n",
    String.raw`echo $'a\'b'; `, `echo "$(echo "it's")"; `, "It's run as ", 'echo "`echo "it\'s"`"; ',
  ];
  masksAll(before.flatMap((start) => requests.map((request) => start + request)));
  masksAll(requests.flatMap((request) => [`# ${request}\nls`, `ls # don't ${request}\nls`]));
  masksAll([
    `curl -d 'password=my\n${SECRET}' x`,
    `x "$(curl -H "X-Token: my ${SECRET}" y)"`,
    `echo "$(case x in x) echo "a";; esac)"; curl -H "X-Token: my ${SECRET}" x`,
    `echo "curl -u" x; curl "-u" "bob:${SECRET}"`,
    `echo 'curl -u' x 'curl -u bob:${SECRET}'`,
    `# don't say "x\ntool token=a 'X-Token: my "x" ${SECRET}'`,
  ]);
});

test('a secret named by the element or the field beside it is masked', () => {
  const data = [
    { args: ['--token', SECRET] },
    { args: ['tool', '-u', `admin:${SECRET}`] },
    { args: [`-uadmin:${SECRET}`] },
    { args: [`-uadmin:my ${SECRET}`] },
    { args: [`--user=admin:my ${SECRET}`] },
    { args: [`-uroot --password=${SECRET} http://x`] },
    { args: ['bash', `-euo pipefail -c 'HA_TOKEN=${SECRET} curl http://x'`] },
    { args: ['-u', `--password=${SECRET} http://x`] },
    { args: [`--token=my ${SECRET}`] },
    { args: ['-H', `X-Token: my ${SECRET}`] },
    { header: `X-Token: my ${SECRET}` },
    { header: `Authorization: Custom a ${SECRET}` },
    { args: ['Authorization', SECRET] },
    { args: ['Bearer', SECRET] },
    { args: ['--password', [SECRET]] },
    { headers: [['X-Token', `a ${SECRET}`]] },
    { name: 'token', value: SECRET },
    { value: `my ${SECRET}`, type: 'text', name: 'password' },
    { env: [{ key: 'HA_TOKEN', value: SECRET }] },
    { headers: [{ name: 'Authorization', value: `Custom ${SECRET}` }] },
    { entity_id: 'input_text.wifi_password', value: SECRET },
    { entity_id: ['input_text.wifi_password'], value: SECRET },
    { target: { entity_id: ['light.desk', 'input_text.wifi_password'] }, data: { value: SECRET } },
    { args: ['--token', `--${SECRET}`] },
  ];
  const json = data.map((value) => JSON.stringify(value));
  masksAll(json);
  masksAll(json.map((value) => JSON.stringify({ payload: value })));
  masksAll(json.map((value) => `curl -d '${value}' x`));
  masksAll(json.map((value) => `curl -d ${JSON.stringify(value)} x`));
  masksAll(data.map((value) => `curl -d '${JSON.stringify(value, null, 1)}' x`));
  masksAll([
    JSON.stringify({ entity_id: 'input_text.wifi_password', data: { value: SECRET } }),
    JSON.stringify({ name: 'token', list: [{ value: SECRET }], body: JSON.stringify({ value: SECRET }) }),
    `tool --token "--${SECRET}"`,
    `tool '--token' '--${SECRET}'`,
    `target:\n  - input_text.wifi_password\ndata:\n  value: ${SECRET}`,
    `python3 -c "run(['tool', '--token', 'my ${SECRET}'])"`,
    `python3 -c 'setenv("HA_TOKEN", "${SECRET}")'`,
    String.raw`curl -d "{\"args\":[\"--token\",\"a\\\": ${SECRET}\"]}" x`,
    `x({name: 'token', value: 'my ${SECRET}'})`,
    `curl '-uadmin:my ${SECRET}' x`,
    `curl -u 'admin: ${SECRET}' x`,
    `curl "--user=admin:my ${SECRET}" x`,
    `tool '--token' 'my ${SECRET}'`,
    `tool "--token" ${SECRET}`,
    `curl "-u" "admin:my ${SECRET}"`,
    `args:\n  - --token\n  - ${SECRET}`,
    `args: [--token, ${SECRET}]`,
    `curl -d '{"password": ["a]", "my ${SECRET}"]}' x`,
    `curl -d '{"token": {"a": "b", "value": "${SECRET}"}}' x`,
    `curl -d "{\\"token\\": [\\"a\\", \\"${SECRET}\\"]}" x`,
    `API_TOKENS=(a ${SECRET}) tool`,
    `API_TOKEN=$(printf %s ${SECRET}) tool`,
    `API_TOKEN=\`printf %s ${SECRET}\` tool`,
    String.raw`API_TOKEN="$(printf %s \)"] ${SECRET}")" tool`,
    `tool --token "$(printf %s "my ${SECRET}")"`,
    `curl -H "X-Token: $(printf %s "my ${SECRET}")" x`,
    `curl -H "X-Token: \${T:-"my ${SECRET}"}" x`,
    String.raw`curl -d '{"password": ["a\\","]", "my ${SECRET}"]}' x`,
    String.raw`curl -d "{\"password\": [\"a\\\\\",\"]\", \"my ${SECRET}\"]}" x`,
    `ruby -e 'x("token" => "my ${SECRET}")'`,
  ]);
});

test('what stands beside a masked value stays readable', () => {
  const url = 'http://x/api/services/light/turn_on';
  const same = [
    `echo "it's on" && curl -d '{"entity_id":"light.desk","value":5}' ${url}`,
    `curl -d '{"name":"Desk","value":"on"}' ${url} # don't wait`,
    `{"command":"light_token_ok; curl ${url} -u x"}`,
    '{"args":["--verbose","light.desk"],"name":"Desk","value":"on"}',
    '{"entity_id":["input_text.wifi_password","light.desk"]}',
    'tool --show-token --entity light.desk',
    '{"name":"token","entity_id":"light.desk","value":true}',
    'sort "-u" "file.txt"',
    `echo "$(date)" && ha core restart # don't wait`,
  ];
  for (const line of same) assert.equal(maskSecrets(line), line);
  for (const [line, masked] of [
    [`# don't\ncurl -d 'password=my ${SECRET}' ${url}`, `# don't\ncurl -d 'password=***' ${url}`],
    [`curl -d '{"args":["--token","${SECRET}"],"a":1}' ${url}`, `curl -d '{"args":["--token","***"],"a":1}' ${url}`],
    [`T="$(jq -r .a "/data/o")"; curl -H "Authorization: Bearer \${T}" ${url}`, `T="$(jq -r .a "/data/o")"; curl -H "Authorization: Bearer ***" ${url}`],
    [`# don't\ncurl -H "Authorization: Bearer $T" ${url}`, `# don't\ncurl -H "Authorization: Bearer ***" ${url}`],
    [
      `python3 -c "post('${url}', headers={'Authorization': 'Bearer '+env['T']}, json={'entity_id':'light.desk'})"`,
      `python3 -c "post('${url}', headers={'Authorization': '***']}, json={'entity_id':'light.desk'})"`,
    ],
    [`{"args":["-u","admin:${SECRET}","x"]}`, '{"args":["-u","admin:***","x"]}'],
    [`{"name":"token","value":"${SECRET}","entity_id":"light.desk"}`, '{"name":"token","value":"***","entity_id":"light.desk"}'],
    [`curl -d "{\\"password\\":\\"a\\\\\\"b\\",\\"a\\":1}" ${url}`, `curl -d "{\\"password\\":\\"***\\",\\"a\\":1}" ${url}`],
  ]) assert.equal(maskSecrets(line), masked);
});

test('a long name in JSON arguments costs no more than its length', () => {
  const started = Date.now();
  for (const end of ['', '!']) {
    const long = `${'token'.repeat(40000)}${end}`;
    for (const value of [{ a: long }, { a: [long, 'x'] }, { a: [`-u${long}`, `--${long}`, 'x'] }]) maskSecrets(JSON.stringify(value));
  }
  assert.ok(Date.now() - started < 2000);
});

test('ambiguous quoting is masked in linear time', () => {
  const started = Date.now();
  for (const part of ['token=', 'token=$(', 'token="$(', '"${', 'token=`', '-u "$(', "'token':'\\'a", '"token","', 'token=\\"a\\\\\\"', 'token: \'" ', "$'token=", '"-u" "', 'value=', '# ', '-u "a:', '\\', 'token=[', 'token=[\\']) {
    for (const end of ['', "'", '" x']) maskSecrets(`name=token # don't "say"\n${part.repeat(200000 / part.length)}${end}`);
  }
  for (const start of ['token=[', 'token={"', '"token": \\"', 'token=']) {
    maskSecrets(`${start}${'\\'.repeat(200000)}x`);
  }
  assert.ok(Date.now() - started < 4000);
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
    ['Bash', { command: `# ${'p'.repeat(100)} don't\nha core restart; curl -d 'password=my ${SECRET}' x` }],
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
