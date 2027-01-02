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
  // Each form also with a value that holds no naming word of its own.
  const neutral = forms.map((form) => form.replaceAll(SECRET, 'Zq9x'.repeat(5)));
  const leaks = [...forms, ...neutral].filter((form) => /FAKEsecret|Zq9x/.test(maskSecrets(form)));
  assert.deepEqual(leaks, []);
  for (const form of forms) assert.match(maskSecrets(form), /\*\*\*/, form);
};

test('a naming word in a form with no certain end hides all that follows', () => {
  const raw = String.raw;
  masksAll(FORMS);
  masksAll([
    `python3 -c "import os; os.environ['TOKEN'] = '${SECRET}'"`,
    `python3 -c "x = os.environ.get('TOKEN', '${SECRET}')"`,
    `python3 -c "x = os.environ.get('TOKEN') or '${SECRET}'"`,
    `python3 -c "h = {'Authorization': 'Bearer ' + '${SECRET}'}"`,
    `python3 -c "h = {'Authorization': 'Bearer '+env['A']+'${SECRET}'}"`,
    `python3 -c "h = {'password': 'a' '${SECRET}'}"`,
    `python3 -c "token = f'''a ${SECRET}'''"`,
    `php -r '$token = "${SECRET}";'`,
    `token+=${SECRET}`, `token+="a ${SECRET}"`, `TOKEN=a;${SECRET}`, `X_TOKENS=(a b ${SECRET})`,
    `read -r TOKEN <<< "${SECRET}"`, `read -r TOKEN <<EOF\n${SECRET}\nEOF`,
    `"token" "${SECRET}"`, `set TOKEN ${SECRET}`, `x --token - ${SECRET}`, `x --token -- ${SECRET}`, `x --token\n${SECRET}`,
    `git config user.password ${SECRET}`, `git config user.password "a ${SECRET}"`,
    `cat > s.yaml <<E\npassword: >\n  ${SECRET}\nE`, `cat > s.yaml <<E\npassword: |\n  a\n  ${SECRET}\nE`,
    `cat > s.yaml <<E\npassword: my pass ${SECRET}\nE`,
    `jq --arg password "a b ${SECRET}" '.x=$password' f`, `jq '.password=$t' --arg t ${SECRET}`,
    `printf 'password=%s' '${SECRET}'`, `echo 'token:' ${SECRET}`, `echo "Authorization: Bearer" ${SECRET}`,
    `bash -c 'x --token $1' _ ${SECRET}`,
    `<password>${SECRET}</password>`, `token%3D${SECRET}`, `token => ${SECRET}`, `TOKEN?=${SECRET}`,
    `[ "$TOKEN" = "${SECRET}" ]`, `case "$TOKEN" in ${SECRET}) ;; esac`,
    `echo \${TOKEN:-${SECRET}}`, `TOKEN=\${X:-${SECRET}}`, `TOKEN=a$((1)) ${SECRET}`,
    `x input_text.wifi_password ${SECRET}`, `f("input_text.wifi_password", "${SECRET}")`,
    `x value=${SECRET},entity_id=input_text.wifi_password`,
    raw`curl -H X-Api-Key:\ ${SECRET} h`, raw`ssh h 'curl -H "Authorization: Bearer '"'"'a ${SECRET}'"'"'" h'`,
    raw`curl -d "{\"new\":\"${SECRET}\",\"field\":\"password\"}" h`,
    `curl -d '{"new":"${SECRET}","field":"password"}' h`,
    `{"field":"password","new":"${SECRET}"}`, `{"field":"password","new":["${SECRET}"]}`,
    `{"field":"password","entity_id":"${SECRET} a"}`, `{"a":["input_text.wifi_password","${SECRET}"]}`,
    `bash -c "curl -u root --token ${SECRET} http://h:80/x"`, `bash -c 'curl -u root --token ${SECRET} http://h:80/x'`,
    `bash -c "sort -u f --token ${SECRET}"; curl http://x`, `curl -u "a --token ${SECRET} b:c" h`,
    `{"secret":"wifi_password","value":"${SECRET}"}`, `{"secret_type":"password","new":"${SECRET}"}`,
    `{"secret_name":"wifi_password","value":"${SECRET}"}`, `{"token_id":"wifi_password","note":"${SECRET}"}`,
    `{"credential_type":"password","data":"${SECRET}"}`, `{"pass_type":"password","data":"${SECRET}"}`, `{"private_key_label":"password","data":"${SECRET}"}`,
    `curl -d '{"value":"${SECRET}"}' --entity=input_text.wifi_password h`,
    `curl -d '{"value":"${SECRET}"}' http://h/x/input_text.wifi_password`,
    `x //h:1433;password=p@${SECRET}`, `x "//h:1433;Password=p@ ${SECRET};a=b"`, `x //longhostname.example;pin=1@${SECRET}`,
    `x https://u:${SECRET};token=a@h`, `{"u":"//h:1;password=p@${SECRET}"}`,
    `x --no-token -u admin:${SECRET}`, `x --show-token -token ${SECRET}`, `x --authorization Bearer ${SECRET}`,
    `x --show-token "--token" ${SECRET}`, `x --show-token --api_key ${SECRET}`, `x --show-token --oauth2-token ${SECRET}`,
    `x --password-stdin -u a:${SECRET}`, `Authorization=Bearer ${SECRET}`, `authorization="Basic" ${SECRET}`, `x --token token ${SECRET}`,
    `java -Dauth.token=${SECRET}:x y`, `java "-Dauth.token=${SECRET},url=http://x" y`, `x -u --token=${SECRET}:x`,
    `java -Dauth.token=${SECRET}`, `x https://u:${SECRET}Token=7@h`, `x https://u:${SECRET}-password:x@h`, `x https://u:password=p@${SECRET}`,
    `{"a":["-U","bob:${SECRET}"]}`, `{"a":["--USER","bob:${SECRET}"]}`, `x -U bob:${SECRET}`,
    `{"data":"token: a b ${SECRET}"}`, `{"data":"TOKEN=a ${SECRET}"}`,
  ]);
});

test('a secret that reads like a name is masked too', () => {
  const secret = 'MyPassword1';
  for (const form of [
    `{"field":"password","new":"${secret}"}`, `{"new":"${secret}","field":"password"}`, `{"key":"${secret}","field":"password"}`, `{"key":"${secret}","type":"password"}`,
    `{"args":["--token","${secret}"]}`, `{"password":"${secret}"}`, `x --token ${secret} y`, `x "--token=${secret}" y`,
    `curl -d '{"field":"password","new":"${secret}"}' h`, `read -r TOKEN <<< ${secret}`,
  ]) assert.doesNotMatch(maskSecrets(form), /MyPassword1/, form);
  assert.equal(maskSecrets('{"field":"password","new":"hunter2"}'), '{"field":"password","new":"***"}');
});

// Names of more than one word, and those that end in a short one.
const NAMES = [
  'passphrase', 'key_passphrase', 'credential', 'aws-credentials', 'private_key', 'privateKey', 'ssh-private-key',
  'aws_access_key', 'accessKey', 'encryption_key', 'network_key', 'signing-key', 'pre_shared_key', 'master_key',
  'ts_authkey', 's0_legacy_key', 's2_access_control_key', 's2_unauthenticated_key',
  'pass', 'DB_PASS', 'MQTT_PASS', 'PASS1', 'DB_PASS_OLD', 'pwd', 'DB_PWD', 'user-pwd', 'psk', 'noise_psk',
  'SSHPASS', 'dbpass', 'smtppass', 'dbPass', 'mqttPass', 'wifiPwd', 'wifiPsk', 'lobbypass',
];

test('each naming word is known in a command, as a flag and as a JSON key', () => {
  for (const name of NAMES.flatMap((known) => [known, known.toUpperCase()])) {
    masksAll([
      `${name}=${SECRET} tool`, `export ${name}="a ${SECRET}"`, `curl -d '${name}=${SECRET}&a=1' x`, `curl "http://x/y?${name}=${SECRET}"`,
      `printf 'a=1\\n${name}=${SECRET}' > f`, `cat > f <<E\n${name}: ${SECRET}\nE`, `read -r ${name} <<< ${SECRET}`,
      `<${name}>${SECRET}</${name}>`, `jq --arg ${name} ${SECRET} . f`, `f("${name.replace(/pwd$/i, 'pass')}", "${SECRET}")`,
      `tool --${name} ${SECRET}`, `tool --${name}=${SECRET}`, `tool -${name} "a ${SECRET}"`, `{"args":["--${name}","${SECRET}"]}`,
      `{"${name}":"${SECRET}"}`, `{"data":{"${name}":["${SECRET}"]}}`, `curl -d '{"${name}":"${SECRET}"}' x`,
      `curl -d "{\\"${name}\\": \\"${SECRET}\\"}" x`, `{"name":"${name}","value":"${SECRET}"}`, `x({name: '${name}', value: '${SECRET}'})`,
    ]);
    assert.equal(maskSecrets(`tool --${name} ${SECRET} light.desk`), `tool --${name} *** light.desk`);
  }
  masksAll([
    // Only the shell's own OLDPWD is no secret.
    `{"oldPwd":"${SECRET}"}`, `oldpwd=${SECRET} x`, `sshpass -p ${SECRET} ssh h`,
    `nmcli c modify w wifi-sec.psk ${SECRET}`, `git config sendemail.pass ${SECRET}`, `git config x.pwd "a ${SECRET}"`, `set psk ${SECRET}`,
    `openssl rsa -passin pass:${SECRET}`, `openssl enc -pass pass:${SECRET} -in f`, `x "Server=h;Uid=a;Pwd=${SECRET}"`, `php -r '$pwd = "${SECRET}";'`,
  ]);
});

test('a word that ends in a short name but names no secret, and pwd as a command, are readable', () => {
  for (const line of [
    'cd $(pwd) && ls', 'pwd && ls', 'pwd; ls', 'pwd > /data/where; ls', 'pwd | tee f', '/bin/pwd -P; ls', 'echo "$(pwd)": here', 'x --dir "$(pwd)" y',
    'echo $PWD; ls', 'docker run -v $PWD:/app x', 'docker run -v "$PWD":/app x', 'docker run -v ${PWD}:/app x',
    'echo ${PWD##*/} x', 'echo ${PWD:-/x} y', '[ "$PWD" = "/config" ] && ls', 'cd $OLDPWD; ls',
    'tool --pass-through on', 'tool --no-pass-through --x', 'pass_through=1 tool', 'tool --passthrough on', 'tool --bypass on',
    'bypass=1 x', 'compass: north', 'passive=true x', 'tool --passive yes', '-passlogfile f x', 'hass-cli state get switch.bypass; ls',
    'echo pass && ls', `python3 -c "try: x\nexcept: pass\nvalue = 3"`,
    'aws_access_key_id=abc x', 'key_id=5 x', 'entity_id=light.desk x', 'device_id=abc x', 'tool --credential-id 5 x',
    '{"bypass":"on","compass":"north","passive":"yes","pass_through":"on"}',
    '{"entity_id":"switch.bypass","device_id":"abc","key_id":"5","access_key_id":"abc","credential_id":"5"}',
    'OLDPWD=/config ls', 'cd "$OLDPWD" && ls', 'echo "\\nbypass=1"; ls', 'zone_bypass=1 x',
    ...['bypass', 'compass', 'encompass', 'gyrocompass', 'surpass', 'trespass', 'overpass', 'underpass', 'lowpass', 'highpass', 'bandpass', 'multipass']
      .flatMap((word) => [`${word} --x 1`, `tool --${word} 1 x`, `{"${word}":"on","b":"c"}`]),
    '{"command":"pwd","description":"where am I"}', '{"commands":["pwd","ls"]}', '{"result":"pass","value":5}', '{"command":"cd $(pwd) && ls"}',
  ]) assert.equal(maskSecrets(line), line);
});

test('a name that holds no value is readable', () => {
  for (const line of [
    'echo $SUPERVISOR_TOKEN', 'echo "${TOKEN}" | x y', 'tool --show-token --entity light.desk',
    'hass-cli state get input_text.wifi_password; ls a', `python3 -c "print(os.environ['TOKEN'])"; ls`,
    'docker exec -u root c ls', 'sort -u f | head; curl http://x',
  ]) assert.equal(maskSecrets(line), line);
});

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
    '{"args":["--verbose","light.desk"],"name":"Desk","value":"on"}',
    '{"entity_id":["input_text.wifi_password","light.desk"]}',
    'tool --show-token --entity light.desk',
    '{"name":"token","entity_id":"light.desk","value":true}',
    'sort "-u" "file.txt"',
    `echo "$(date)" && ha core restart # don't wait`,
  ];
  for (const line of same) assert.equal(maskSecrets(line), line);
  for (const [line, masked] of [
    [`# don't\ncurl -d 'password=my ${SECRET}' ${url}`, `# don't\ncurl -d 'password***`],
    [`{"command":"light_token_ok; curl ${url} -u x"}`, '{"command":"light_token_ok***"}'],
    [`curl -d '{"args":["--token","${SECRET}"],"a":1}' ${url}`, `curl -d '{"args":["--token","***"],"a":1}' ${url}`],
    [`T="$(jq -r .a "/data/o")"; curl -H "Authorization: Bearer \${T}" ${url}`, `T="$(jq -r .a "/data/o")"; curl -H "Authorization***`],
    [`# don't\ncurl -H "Authorization: Bearer $T" ${url}`, `# don't\ncurl -H "Authorization***`],
    [
      `python3 -c "post('${url}', headers={'Authorization': 'Bearer '+env['T']}, json={'entity_id':'light.desk'})"`,
      `python3 -c "post('${url}', headers={'Authorization': '***'}, json={'entity_id':'light.desk'})"`,
    ],
    [`{"args":["-u","admin:${SECRET}","x"]}`, '{"args":["-u","admin:***","x"]}'],
    [`{"name":"token","value":"${SECRET}","entity_id":"light.desk"}`, '{"name":"token","value":"***","entity_id":"light.desk"}'],
    [`curl -d "{\\"password\\":\\"a\\\\\\"b\\",\\"a\\":1}" ${url}`, `curl -d "{\\"password***`],
  ]) assert.equal(maskSecrets(line), masked);
});

test('JSON nested too deep to be walked is hidden whole', () => {
  const deep = `${'['.repeat(100000)}{"new":"${SECRET}","field":"password"}${']'.repeat(100000)}`;
  assert.equal(maskSecrets(deep), '***');
  assert.equal(maskSecrets(JSON.stringify({ note: deep, name: 'desk' })), '{"note":"***","name":"desk"}');
  assert.equal(maskSecrets(`curl -d '${deep}' http://h/light`), "curl -d '***' http://h/light");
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
  for (const part of ['$TOKEN ', '${TOKEN} ', '-u a ', '-u a: ', '$token"\'} ', "'token':'a',", 'token=a,entity_id=', "'{\"token\":1}' "]) {
    for (const start of ['', '"', "'", '\'{"a" ', 'name=token ', '"token: ']) {
      for (const end of ['', '" :']) maskSecrets(`${start}${part.repeat(200000 / part.length)}${end}`);
    }
  }
  for (const part of ['token=', 'token=$(', 'token="$(', '"${', 'token=`', '-u "$(', "'token':'\\'a", '"token","', 'token=\\"a\\\\\\"', 'token: \'" ', "$'token=", '"-u" "', 'value=', '# ', '-u "a:', '\\', 'token=[', 'token=[\\', 'pass', 'pass_', 'bypass', 'compass', 'dbpass ', 'pwd ', 'pwd=', '$PWD:', '--pass ', 'access_control_', 'credentials_id', '--arg ', 'name="pass" ']) {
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

// What was done stays in the record when the command that did it is hidden.
test('cc-hook-audit names an action that masking or the cut hides', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-action-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hook = path.resolve(__dirname, '../../rootfs/usr/local/bin/cc-hook-audit');
  const api = 'http://x/api/services';
  for (const [command, want] of [
    [`TOKEN=$(cat /x); curl ${api}/light/turn_on`, 'cmd: [light/turn_on] TOKEN***'],
    [
      `TOKEN=$(cat /x); hass-cli -o json service call light.turn_off; ha  core  restart; ha backups new; curl ${api}/light/turn_off`,
      'cmd: [light/turn_off, ha core restart, ha backups] TOKEN***',
    ],
    [
      'TOKEN=$(cat /x)\nhass-cli service call light.turn_on\nhass-cli service call lock.unlock',
      'cmd: [light/turn_on, lock/unlock] TOKEN***',
    ],
    ['ha core check\nhass-cli service call light.turn_on\nls', 'cmd: ha core check hass-cli service call light.turn_on ls'],
    [`TOKEN=$(cat /x) curl "${api}/$d/$s"`, 'cmd: [service call] TOKEN***'],
    [`TOKEN=$(cat /x) curl ${api}/light/${SECRET}`, 'cmd: [service call] TOKEN***'],
    [`curl "${api}/$d/$s"; TOKEN=$(cat /x) curl "${api}/$d/$s"`, `cmd: [service call] curl "${api}/$d/$s"; TOKEN***`],
    [`TOKEN=$(cat /x); curl ${api}/light/turn_on; curl "${api}/$d/$s"`, 'cmd: [light/turn_on, service call] TOKEN***'],
    [`x --token ${SECRET}; curl ${api}/light/turn_on`, `cmd: x --token ***; curl ${api}/light/turn_on`],
    [`: ${'p'.repeat(400)}; ha core stop`, `cmd: [ha core stop] : ${'p'.repeat(298)}`],
  ]) {
    const log = path.join(dir, 'claude-audit.log');
    fs.rmSync(log, { force: true });
    const r = spawnSync('bash', [hook], {
      input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command } }),
      env: { ...process.env, CC_AUDIT_DATA_DIR: dir }, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(log, 'utf8').slice(21).trimEnd(), want);
  }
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
