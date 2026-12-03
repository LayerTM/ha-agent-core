'use strict';

// A device the model NAMES becomes an entity id by Home Assistant's own matcher,
// or no proposal leaves at all. Driven through the real relay against a Core
// that answers like Home Assistant: the live-context tool lists exposed
// devices by names, domain, state, areas and attributes — never by entity id —
// and matches a name by any of the device's names or aliases, or by its exact
// entity id. From 2026.12 a name that matches nothing exactly is answered with
// every exposed entity whose name, alias or id CONTAINS it (`fallback`, on by
// default here; the 2026.11 answer is the same file with it off). Which entities
// are exposed is read from Home Assistant's exact list, not from that tool.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { useAdapter } = require('../../server/adapter-contract');
const { createNeutralAdapter } = require('../fixtures/neutral-adapter');

const { adapter, branding } = createNeutralAdapter();
useAdapter(adapter, branding);

const { startCoreRelay } = require('../../server/prompt/core-relay');
const { resolveAnswer, createResolver, identity } = require('../../server/prompt/targets');
const { createPromptApp } = require('../../server/prompt/server');
const { CERT_REFUSED } = require('../../server/prompt/core-trust');
const { buildRedactor } = require('../../server/prompt/security');

// The home. `exposed: false` is an entity Home Assistant does not share with Assist.
const HOME = [
  { id: 'input_boolean.sandbox_test_lamp', name: 'Sandbox Test Lamp', area: 'Office' },
  // A device's block ends with its areas when it has no attributes to print (a light
  // that is off), with its attributes, or with its state when it has no area. None
  // of these is the last of its domain in the listing, while a device asked for by
  // name is the last (and only) block of its answer.
  { id: 'light.living_room_o1', name: 'Living Room O1', area: 'Living Room' },
  { id: 'switch.kitchen_fridge', name: 'Kitchen Fridge Kitchen Fridge', area: 'Kitchen' },
  { id: 'button.kitchen_display_off', name: 'Kitchen Display Bildschirm ausschalten', area: 'Kitchen' },
  { id: 'switch.hallway_intercom_door_open', name: 'Hallway Intercom Door Open', area: 'Hallway' },
  { id: 'valve.utility_water_valve', name: 'Utility Water Valve', area: 'Utility', attributes: { device_class: 'water' } },
  { id: 'switch.boiler_power', name: 'Boiler BUD Ariston power' },
  { id: 'input_select.guest_language', name: 'Guest language', attributes: { options: 'en, de' } },
  { id: 'button.doorbell_ring', name: 'Doorbell Ring', area: 'Hallway' },
  { id: 'valve.garden_valve', name: 'Garden Valve', area: 'Garden', attributes: { device_class: 'water' } },
  { id: 'input_select.house_mode', name: 'House mode' },
  { id: 'light.desk_lamp', name: 'Desk Lamp', area: 'Office' },
  { id: 'light.desk_lamp_2', name: 'Desk Lamp', area: 'Bedroom' },
  { id: 'switch.heater', name: 'Heater', aliases: ['Warmer'] },
  { id: 'light.porch', name: 'Porch' },
  { id: 'switch.porch', name: 'Porch', exposed: false },
  { id: 'light.hidden', name: 'Hidden Light', exposed: false },
  // Its own name was removed from its aliases in Home Assistant, and another
  // device answers to it: the states list says "Reading Light", the matcher does not.
  { id: 'light.shelf', name: 'Reading Light', haNames: ['Shelf'] },
  { id: 'light.reading', name: 'Reading', aliases: ['Reading Light'] },
  // The live context joins a device's aliases with ", ": X answers to the one alias
  // "Lamp, Desk", Y to "Lamp" and "Desk" — and both print the same.
  { id: 'light.x', name: 'Other', haNames: ['Lamp, Desk'], area: 'Study' },
  { id: 'light.y', name: 'Lamp, Desk', haNames: ['Lamp', 'Desk'], area: 'Study' },
  // The mirror: Y's one name "Shade, Top" meets X's two aliases.
  { id: 'cover.x', name: 'Shade', haNames: ['Shade', 'Top'], area: 'Hall' },
  { id: 'cover.y', name: 'Shade, Top', area: 'Hall' },
  // Not exposed, and its id is part of an exposed entity's id: the contains-search
  // of 2026.12 answers a question about light.den with light.den_2.
  { id: 'light.den', name: 'Den', exposed: false },
  { id: 'light.den_2', name: 'Den Spot', haNames: ['Den Spot', 'Den'] },
  { id: 'light.shed_lamp', name: 'Shed Lamp' },
  { id: 'light.shed_light', name: 'Shed Light' },
  { id: 'lock.front_door', name: 'Front Door', exposed: false },
  // Two exposed devices answer to "Study": one by its name, one by an alias only.
  { id: 'light.study', name: 'Study' },
  { id: 'input_boolean.study_2', name: 'Study Spot', aliases: ['Study'] },
  // Two exposed devices answer to "Toaster", both by an alias only.
  { id: 'switch.counter_socket', name: 'Counter Socket', aliases: ['Toaster'], area: 'Kitchen' },
  { id: 'switch.pantry_socket', name: 'Pantry Socket', aliases: ['Toaster'], area: 'Pantry' },
];
const haNames = (e) => e.haNames || [e.name, ...(e.aliases || [])];

const norm = (s) => s.trim().toLowerCase();
let tick = 0;

// Home Assistant's answer: a heading and `yaml_util.dump` of the exposed entities
// (names, domain, a state that changes between two questions, areas, attributes),
// joined by a newline — and YAML's dump ends with one of its own.
function dump(entities) {
  tick += 1;
  const yaml = entities.flatMap((e) => [
    `- names: ${haNames(e).join(', ')}`,
    `  domain: ${e.id.split('.')[0]}`,
    `  state: '${tick % 2 ? 'on' : 'off'}'`,
    ...(e.area ? [`  areas: ${e.area}`] : []),
    ...(e.attributes ? ['  attributes:', ...Object.entries(e.attributes).map(([k, v]) => `    ${k}: ${v}`)] : []),
  ]).map((line) => `${line}\n`).join('');
  return ['Live Context: An overview of the areas and the devices in this smart home:', yaml].join('\n');
}

let fallback = true;
function liveContext({ name, domain }) {
  const exposed = HOME.filter((e) => e.exposed !== false);
  let hits = exposed.filter((e) => (domain
    ? e.id.startsWith(`${domain}.`)
    : (e.id === name || haNames(e).some((n) => norm(n) === norm(name)))));
  if (hits.length === 0 && name && fallback) {
    const q = norm(name);
    hits = exposed.filter((e) => e.id.includes(q) || haNames(e).some((n) => norm(n).includes(q)));
  }
  if (hits.length === 0) return { success: false, error: `No device or entity named ${name}` };
  return { success: true, result: dump(hits) };
}

let core;
let coreUp = true;
let exposureUp = true;
const exposureTokens = [];
let aliasesUp = true;
// What the registry says besides, or instead of, the home's own aliases.
let registrySays = new Map();
const aliasReads = [];
const coreBearers = new Set();
let relay;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'core-targets-'));
const records = [];

before(async () => {
  core = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (!coreUp) { res.writeHead(503); res.end(); return; }
      coreBearers.add(req.headers.authorization);
      if (req.headers.authorization !== 'Bearer ha-token') { res.writeHead(401); res.end(); return; }
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && req.url === '/api/states') {
        res.end(JSON.stringify(HOME.map((e) => ({ entity_id: e.id, state: 'on', attributes: { friendly_name: e.name } }))));
        return;
      }
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      let result;
      if (msg.method === 'tools/list') {
        result = { tools: [{ name: 'intent__HassTurnOff' }, { name: 'homeassistant__GetLiveContext' }] };
      } else {
        result = { content: [{ type: 'text', text: JSON.stringify(liveContext(msg.params.arguments)) }], isError: false };
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  await new Promise((r) => { core.listen(0, '127.0.0.1', r); });
  relay = await startCoreRelay({
    coreOrigin: `http://127.0.0.1:${core.address().port}`, haToken: 'ha-token', supervisorToken: 'supervisor-token',
    record: (l) => records.push(l),
    // Home Assistant's exact list, as the Supervisor-proxied WebSocket gives it.
    readExposed: async ({ token }) => {
      exposureTokens.push(token);
      if (!exposureUp) throw new Error('the exposed-entities list could not be read');
      return new Set(HOME.filter((e) => e.exposed !== false).map((e) => e.id));
    },
    // The entity registry's aliases, as `config/entity_registry/get_entries` gives
    // them: the device's names, its own computed name as null. It also answers for
    // an entity it was not asked about and that is not exposed, and that entity
    // answers to an alias an exposed device has: it must never be named.
    readAliases: async ({ url, token, entityIds }) => {
      aliasReads.push({ url, token, entityIds });
      if (!aliasesUp) throw new Error('the entity registry could not be read');
      const out = new Map(HOME.filter((e) => entityIds.includes(e.id))
        .map((e) => [e.id, haNames(e).map((n) => (n === e.name ? null : n))]));
      out.set('light.hidden', ['Study', 'Warmer']);
      for (const [id, aliases] of registrySays) if (entityIds.includes(id)) out.set(id, aliases);
      return out;
    },
  });
});

after(() => {
  relay.close();
  core.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const intent = (targets, extra = {}) => ({ intent: 'HassTurnOff', targets, data: {}, risk: 'low', ...extra });
const proposalOf = (...intents) => ({ summary: 'Turn off', intents });
const resolveProposal = (proposal) => resolveAnswer({ proposal, automation: null }, relay.lookup('r1'));

test('a unique name becomes its entity id, and the rest of the intent is kept', async () => {
  const out = await resolveProposal(proposalOf(
    intent(['Sandbox Test Lamp'], { intent: 'HassLightSet', data: { brightness: 40 } }),
  ));
  assert.deepEqual(out.problems, []);
  assert.deepEqual(out.proposal, {
    summary: 'Turn off',
    intents: [{ intent: 'HassLightSet', targets: ['input_boolean.sandbox_test_lamp'], data: { brightness: 40 }, risk: 'low' }],
  });
});

test('a name in other letter case, and an exposed entity id, resolve too', async () => {
  const out = await resolveProposal(proposalOf(intent(['sandbox test lamp', 'light.porch'])));
  assert.deepEqual(out.proposal.intents[0].targets, ['input_boolean.sandbox_test_lamp', 'light.porch']);
});

test('a device resolves to its one id wherever its block ends and wherever it sits in the listing', async () => {
  const table = [
    ['Living Room O1', 'light.living_room_o1'],
    ['Kitchen Fridge Kitchen Fridge', 'switch.kitchen_fridge'],
    ['Kitchen Display Bildschirm ausschalten', 'button.kitchen_display_off'],
    ['Hallway Intercom Door Open', 'switch.hallway_intercom_door_open'],
    ['Utility Water Valve', 'valve.utility_water_valve'],
    ['Boiler BUD Ariston power', 'switch.boiler_power'],
    ['Guest language', 'input_select.guest_language'],
    ['Doorbell Ring', 'button.doorbell_ring'],
    ['Garden Valve', 'valve.garden_valve'],
    ['House mode', 'input_select.house_mode'],
  ];
  for (const [ref, id] of table) {
    const out = await resolveProposal(proposalOf(intent([ref])));
    assert.deepEqual(out.problems, [], ref);
    assert.deepEqual(out.proposal.intents[0].targets, [id], ref);
  }
});

test("a device's identity does not depend on blank lines or trailing blanks around it", () => {
  const block = '- names: Living Room O1\n  domain: light\n  state: \'off\'\n  areas: Living Room';
  for (const variant of [`${block}\n`, `${block}\n\n`, `${block}  \n`, `${block.replace(/\n/g, '  \n')}\n`]) {
    assert.equal(identity(variant), identity(block), JSON.stringify(variant));
  }
  assert.notEqual(identity(block), identity(block.replace('Living Room', 'Kitchen')));
});

test('an ambiguous name is refused, naming both candidates', async () => {
  const out = await resolveProposal(proposalOf(intent(['Desk Lamp'])));
  assert.equal(out.proposal, null);
  assert.deepEqual(out.problems, [{
    problem: 'ambiguous',
    ref: 'Desk Lamp',
    candidates: [{ id: 'light.desk_lamp', name: 'Desk Lamp' }, { id: 'light.desk_lamp_2', name: 'Desk Lamp' }],
  }]);
});

test('an ambiguous name names every exposed device it matches, an alias match too', async () => {
  const out = await resolveProposal(proposalOf(intent(['Study'])));
  assert.equal(out.proposal, null);
  assert.deepEqual(out.problems, [{
    problem: 'ambiguous',
    ref: 'Study',
    candidates: [{ id: 'light.study', name: 'Study' }, { id: 'input_boolean.study_2', name: 'Study Spot' }],
  }]);
});

test('a device not exposed is never named, though the registry gives it the alias', async () => {
  for (const ref of ['Study', 'Toaster']) {
    const out = await resolveProposal(proposalOf(intent([ref])));
    assert.ok(out.problems[0].candidates.length > 0, ref);
    assert.ok(!JSON.stringify(out).includes('light.hidden'), ref);
  }
});

test('a device matched only by an alias is the answer when Home Assistant matches it alone', async () => {
  const out = await resolveProposal(proposalOf(intent(['Warmer'])));
  assert.deepEqual(out.problems, []);
  assert.deepEqual(out.proposal.intents[0].targets, ['switch.heater']);
});

test('an alias two exposed devices answer to is ambiguous, naming both', async () => {
  const out = await resolveProposal(proposalOf(intent(['Toaster'])));
  assert.equal(out.proposal, null);
  assert.deepEqual(out.problems, [{
    problem: 'ambiguous',
    ref: 'Toaster',
    candidates: [{ id: 'switch.counter_socket', name: 'Counter Socket' }, { id: 'switch.pantry_socket', name: 'Pantry Socket' }],
  }]);
});

test("the registry only nominates: an alias it claims for another device never makes it the answer", async () => {
  try {
    registrySays = new Map([['light.porch', ['Warmer']]]);
    const also = await resolveProposal(proposalOf(intent(['Warmer'])));
    assert.deepEqual(also.proposal.intents[0].targets, ['switch.heater']);
    // The registry names only the wrong device: nothing is the one HA matched.
    registrySays.set('switch.heater', []);
    const only = await resolveProposal(proposalOf(intent(['Warmer'])));
    assert.equal(only.proposal, null);
    assert.deepEqual(only.problems, [{ problem: 'unpinned', ref: 'Warmer', candidates: [{ id: 'light.porch', name: 'Porch' }] }]);
  } finally { registrySays = new Map(); }
});

test('the registry is read with the Home Assistant token, for exactly the exposed ids, once, and only when no name pins', async () => {
  aliasReads.length = 0;
  await resolveProposal(proposalOf(intent(['Sandbox Test Lamp', 'light.porch'])));
  assert.equal(aliasReads.length, 0, 'a resolved name needs no aliases');
  await resolveProposal(proposalOf(intent(['Study', 'Warmer', 'Desk Lamp'])));
  assert.equal(aliasReads.length, 1);
  assert.equal(aliasReads[0].token, 'ha-token');
  assert.match(aliasReads[0].url, /^ws:\/\/127\.0\.0\.1:\d+\/api\/websocket$/);
  assert.deepEqual([...aliasReads[0].entityIds].sort(), HOME.filter((e) => e.exposed !== false).map((e) => e.id).sort());
});

test('when the registry cannot be read the refusal names the candidates it has, and the read is recorded as failed', async () => {
  aliasesUp = false;
  records.length = 0;
  try {
    const out = await resolveProposal(proposalOf(intent(['Study'])));
    assert.equal(out.proposal, null);
    assert.deepEqual(out.problems, [{ problem: 'ambiguous', ref: 'Study', candidates: [{ id: 'light.study', name: 'Study' }] }]);
    assert.ok(records.some((l) => /^config\/entity_registry\/get_entries run=r1 \(lookup, failed\)/.test(l)), records.join('\n'));
  } finally { aliasesUp = true; }
});

test('an unknown name is refused', async () => {
  const out = await resolveProposal(proposalOf(intent(['Garage Door'])));
  assert.equal(out.proposal, null);
  assert.deepEqual(out.problems, [{ problem: 'unknown', ref: 'Garage Door', candidates: [] }]);
});

test('an entity id the model invents is refused, whether it does not exist or is not exposed', async () => {
  for (const id of ['light.sandbox_test_lamp', 'light.hidden']) {
    const out = await resolveProposal(proposalOf(intent([id])));
    assert.equal(out.proposal, null, id);
    assert.equal(out.problems[0].problem, 'unknown', id);
  }
});

test('one unresolved target refuses the whole proposal', async () => {
  const out = await resolveProposal(proposalOf(intent(['Sandbox Test Lamp']), intent(['Garage Door'])));
  assert.equal(out.proposal, null);
  assert.deepEqual(out.problems.map((p) => p.ref), ['Garage Door']);
});

test('a twin that Home Assistant does not expose is never chosen', async () => {
  const out = await resolveProposal(proposalOf(intent(['Porch'])));
  assert.deepEqual(out.proposal.intents[0].targets, ['light.porch']);
});

test('when the registry cannot be read an alias-only name stays unpinned, and the read is recorded as failed', async () => {
  aliasesUp = false;
  records.length = 0;
  try {
    const out = await resolveProposal(proposalOf(intent(['Warmer'])));
    assert.equal(out.proposal, null);
    assert.deepEqual(out.problems, [{ problem: 'unpinned', ref: 'Warmer', candidates: [] }]);
    assert.equal(records.filter((l) => /^config\/entity_registry\/get_entries run=r1 \(lookup, failed\)/.test(l)).length, 1, records.join('\n'));
  } finally { aliasesUp = true; }
});

test('a candidate by name is not the answer unless the matcher found that very device', async () => {
  // light.shelf carries the name, but Home Assistant matched light.reading, by its alias.
  const out = await resolveProposal(proposalOf(intent(['Reading Light'])));
  assert.deepEqual(out.proposal.intents[0].targets, ['light.reading']);
});

test('when the registry cannot be read, a name whose own candidate is not the device stays unpinned', async () => {
  aliasesUp = false;
  records.length = 0;
  try {
    const out = await resolveProposal(proposalOf(intent(['Reading Light'])));
    assert.equal(out.proposal, null, 'light.reading answers by an alias that cannot be read');
    assert.deepEqual(out.problems, [{ problem: 'unpinned', ref: 'Reading Light', candidates: [{ id: 'light.shelf', name: 'Reading Light' }] }]);
    assert.equal(records.filter((l) => /^config\/entity_registry\/get_entries run=r1 \(lookup, failed\)/.test(l)).length, 1, records.join('\n'));
  } finally { aliasesUp = true; }
});

test('two devices that print the same are not told apart by their print', async () => {
  for (const [ref, twins] of [['Lamp, Desk', ['light.x', 'light.y']], ['Shade, Top', ['cover.x', 'cover.y']]]) {
    const out = await resolveProposal(proposalOf(intent([ref])));
    assert.equal(out.proposal, null, `${ref} must not become ${JSON.stringify(out.proposal)}`);
    assert.equal(out.problems[0].problem, 'ambiguous', ref);
    for (const id of twins) assert.ok(!JSON.stringify(out.proposal).includes(id));
  }
});

test('an automation draft has every entity_id resolved, at any depth, in a string or a list', async () => {
  const automation = {
    alias: 'Night',
    triggers: [{ trigger: 'state', entity_id: 'Porch', to: 'on' }],
    conditions: [{ condition: 'state', entity_id: ['Sandbox Test Lamp'], state: 'on' }],
    actions: [{ action: 'light.turn_off', target: { entity_id: ['Sandbox Test Lamp', 'light.porch'] } }],
  };
  const out = await resolveAnswer({ proposal: null, automation }, relay.lookup('r2'));
  assert.deepEqual(out.problems, []);
  assert.equal(out.automation.triggers[0].entity_id, 'light.porch');
  assert.deepEqual(out.automation.conditions[0].entity_id, ['input_boolean.sandbox_test_lamp']);
  assert.deepEqual(out.automation.actions[0].target.entity_id, ['input_boolean.sandbox_test_lamp', 'light.porch']);
  assert.equal(automation.triggers[0].entity_id, 'Porch', 'the input is not changed');

  const bad = await resolveAnswer({
    proposal: null, automation: { ...automation, actions: [{ action: 'x', target: { entity_id: 'Desk Lamp' } }] },
  }, relay.lookup('r3'));
  assert.equal(bad.automation, null);
  assert.equal(bad.problems[0].problem, 'ambiguous');
});

test('ids of an automation being edited pass without a lookup', async () => {
  const automation = { alias: 'A', triggers: [{ trigger: 'time' }], actions: [{ target: { entity_id: 'light.hidden' } }] };
  const out = await resolveAnswer({ proposal: null, automation }, relay.lookup('r4'), { known: ['light.hidden'] });
  assert.deepEqual(out.automation.actions[0].target.entity_id, 'light.hidden');
});

test('an id the edited automation carries stands in its slots only, never in a proposal', async () => {
  const out = await resolveAnswer({ proposal: proposalOf(intent(['lock.front_door'])), automation: null },
    relay.lookup('r5'), { known: ['lock.front_door'] });
  assert.equal(out.proposal, null, 'lock.front_door is not exposed');
  assert.equal(out.problems[0].problem, 'unknown');
});

// --- Home Assistant 2026.12: a name that matches nothing exactly is answered with what contains it ---

test('a name that only contains the text is no device it names: several hits, one hit, none', async () => {
  for (const ref of ['Shed', 'Den Sp', 'Garage', 'light.shed_l', 'light.den_']) {
    const out = await resolveProposal(proposalOf(intent([ref])));
    assert.equal(out.proposal, null, ref);
    assert.deepEqual(out.problems, [{ problem: 'unknown', ref, candidates: [] }], ref);
  }
});

test('an entity that is not exposed is not exposed because another entity contains its id', async () => {
  // "Den" is light.den's name, which is not exposed, and light.den_2's alias.
  const byAlias = await resolveProposal(proposalOf(intent(['Den'])));
  assert.deepEqual(byAlias.proposal.intents[0].targets, ['light.den_2']);
  const byId = await resolveProposal(proposalOf(intent(['light.den'])));
  assert.equal(byId.proposal, null, 'light.den must not become a target');
  assert.equal(byId.problems[0].problem, 'unknown');
  const auto = await resolveAnswer({ proposal: null, automation: { alias: 'A', triggers: [{ trigger: 'time' }], actions: [{ action: 'light.turn_off', target: { entity_id: 'light.den' } }] } }, relay.lookup('r6'));
  assert.equal(auto.automation, null);
});

test('the 2026.11 answer, which has no such search, is refused the same way', async () => {
  fallback = false;
  try {
    for (const [ref, problem] of [['Shed', 'unknown'], ['Garage', 'unknown'], ['light.den', 'unknown'], ['Desk Lamp', 'ambiguous'], ['Toaster', 'ambiguous']]) {
      const out = await resolveProposal(proposalOf(intent([ref])));
      assert.equal(out.proposal, null, ref);
      assert.equal(out.problems[0].problem, problem, ref);
    }
    const ok = await resolveProposal(proposalOf(intent(['Sandbox Test Lamp', 'Den', 'Warmer'])));
    assert.deepEqual(ok.proposal.intents[0].targets, ['input_boolean.sandbox_test_lamp', 'light.den_2', 'switch.heater']);
  } finally { fallback = true; }
});

test('when the exposed list cannot be read nothing is proposed, and it is read once per resolution', async () => {
  exposureUp = false;
  try {
    await assert.rejects(resolveProposal(proposalOf(intent(['Sandbox Test Lamp']))), /could not be read/);
    const body = await ask((runId) => relay.lookup(runId), proposalOf(intent(['Sandbox Test Lamp'])));
    assert.equal(body.proposal, null);
    assert.match(body.text, /couldn't look the devices up/);
  } finally { exposureUp = true; }
  exposureTokens.length = 0;
  await resolveProposal(proposalOf(intent(['Sandbox Test Lamp', 'Living Room O1', 'light.porch'])));
  assert.equal(exposureTokens.length, 1);
});

test('the Supervisor token reads the exposed list and nothing else reaches Core with it', async () => {
  exposureTokens.length = 0;
  coreBearers.clear();
  await resolveProposal(proposalOf(intent(['Sandbox Test Lamp', 'Garage', 'Desk Lamp'])));
  assert.deepEqual(exposureTokens, ['supervisor-token']);
  assert.deepEqual([...coreBearers], ['Bearer ha-token'], 'every request to Core carried the Home Assistant token only');
});

// A lookup that counts what it is asked and never answers unless told to.
function stalledLookup() {
  const calls = [];
  const never = () => new Promise(() => {});
  const memoryHold = () => ({ take: () => true, release: () => {} });
  return { calls, memoryHold, live: (n) => { calls.push(n); return never(); }, liveDomain: never, states: never, exposed: never };
}

test('an answer naming more devices than one answer may is refused before any lookup', async () => {
  const lookup = stalledLookup();
  const actions = Array.from({ length: 61 }, (_, i) => ({ action: 'light.turn_off', target: { entity_id: `Lamp ${i}` } }));
  const out = await resolveAnswer({ proposal: null, automation: { alias: 'A', triggers: [{ trigger: 'time' }], actions } }, lookup);
  assert.equal(out.automation, null);
  assert.equal(out.problems[0].problem, 'unavailable');
  assert.equal(lookup.calls.length, 0);
});

test('a resolution that outlasts its deadline proposes nothing', { timeout: 5000 }, async () => {
  const out = await resolveAnswer({ proposal: proposalOf(intent(['Sandbox Test Lamp'])), automation: null },
    stalledLookup(), { deadlineMs: 50 });
  assert.equal(out.proposal, null);
  assert.equal(out.problems[0].problem, 'unavailable');
});

test('every lookup is recorded against its run', async () => {
  records.length = 0;
  await resolveAnswer({ proposal: proposalOf(intent(['Sandbox Test Lamp'])), automation: null }, relay.lookup('run9'));
  assert.ok(records.length > 0);
  for (const line of records) {
    assert.match(line, /^(homeassistant__GetLiveContext run=run9 \(lookup(, no match)?\): \{"(name|domain)":|homeassistant\/expose_entity\/list run=run9 \(lookup\): \{\})/);
  }
  assert.ok(records.some((l) => l.startsWith('homeassistant/expose_entity/list')), 'the exposed list is a recorded lookup too');
});

// --- through the prompt API ---------------------------------------------------------

async function ask(lookupFor, proposal, { stream = false, streamed = null, health = null } = {}) {
  const app = createPromptApp({
    token: 'contract-token-0123456789abcdef',
    claudeBin: path.join(TMP, 'none'),
    claudeSettings: 's',
    usageBin: path.join(TMP, 'none'),
    haConfigured: true,
    model: 'm',
    workDir: TMP,
    addonVersion: 't',
    redact: buildRedactor([]),
    audit: () => {},
    lookupFor,
    runAgent: async (opts) => {
      const text = streamed ?? 'Turning it off?';
      if (streamed !== null) opts.onText(text);
      return { status: 'ok', text, proposal, automation: null, toolsUsed: [], numTurns: 1 };
    },
  });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer contract-token-0123456789abcdef' },
      body: JSON.stringify({ prompt: 'turn off the lamp', mode: 'read', language: 'en', ...(stream ? { stream: true } : {}) }),
    });
    const answer = stream
      ? (await res.text()).split('\n').filter(Boolean).map((line) => JSON.parse(line))
      : await res.json();
    // What /api/status says about the chat after this one read, when asked for.
    if (health) {
      const status = await fetch(`http://127.0.0.1:${server.address().port}/api/status`, {
        headers: { authorization: 'Bearer contract-token-0123456789abcdef' },
      });
      health((await status.json()).chat_health);
    }
    return answer;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('the prompt API answers a named device with its entity id', async () => {
  const body = await ask((runId) => relay.lookup(runId), proposalOf(intent(['Sandbox Test Lamp'])));
  assert.deepEqual(body.proposal.intents[0].targets, ['input_boolean.sandbox_test_lamp']);
  assert.equal(body.text, 'Turning it off?');
});

test('the prompt API says which device it could not find, and proposes nothing', async () => {
  const body = await ask((runId) => relay.lookup(runId), proposalOf(intent(['Desk Lamp'])));
  assert.equal(body.proposal, null);
  assert.match(body.text, /“Desk Lamp” matches more than one device \(Desk Lamp: light\.desk_lamp, Desk Lamp: light\.desk_lamp_2\)/);
});

test('the prompt API names the devices an unpinned name may mean, an alias match included, and none when it has none', async () => {
  registrySays = new Map([['switch.heater', []], ['light.porch', ['Warmer']]]);
  let body;
  try {
    body = await ask((runId) => relay.lookup(runId), proposalOf(intent(['Warmer'])));
  } finally { registrySays = new Map(); }
  assert.equal(body.proposal, null);
  assert.match(body.text, /I couldn't tell which device “Warmer” is \(Porch: light\.porch\) — please use its full name\./);
  const { targetNotice } = require('../../server/prompt/notices');
  assert.equal(targetNotice('en', [{ problem: 'unpinned', ref: 'X', candidates: [] }]), "I couldn't tell which device “X” is — please use its full name.");
});

test('a streamed answer a notice replaces ends with the notice, after what already went out', async () => {
  const streamed = `I will turn off the Desk Lamp now. ${'It is the one by the window. '.repeat(6)}Done in a moment.`;
  const notice = '“Desk Lamp” matches more than one device (Desk Lamp: light.desk_lamp, Desk Lamp: light.desk_lamp_2) — which one do you mean?';
  const lines = await ask((runId) => relay.lookup(runId), proposalOf(intent(['Desk Lamp'])), { stream: true, streamed });
  const done = lines.pop();
  assert.equal(done.type, 'done');
  assert.equal(done.proposal, null);
  assert.equal(done.text, notice, 'what the turn keeps is the notice alone');
  assert.ok(lines.length >= 2 && lines.every((l) => l.type === 'delta'));
  const deltas = lines.map((l) => l.text).join('');
  const went = lines.slice(0, -1).map((l) => l.text).join('');
  assert.ok(went.length > 0 && streamed.startsWith(went), 'what went out before the lookup is the model\'s text');
  assert.equal(deltas, `${streamed}\n\n${notice}`, 'the model\'s text goes out whole, then the notice');

  const plain = await ask((runId) => relay.lookup(runId), proposalOf(intent(['Sandbox Test Lamp'])), { stream: true, streamed });
  const plainDone = plain.pop();
  assert.equal(plainDone.text, streamed, 'an answer nothing replaced is streamed as it is');
  assert.equal(plain.map((l) => l.text).join(''), streamed);
  assert.deepEqual(plainDone.proposal.intents[0].targets, ['input_boolean.sandbox_test_lamp']);
});

test('a lookup that fails, or no Home Assistant at all, proposes nothing', async () => {
  coreUp = false;
  try {
    const body = await ask((runId) => relay.lookup(runId), proposalOf(intent(['Sandbox Test Lamp'])));
    assert.equal(body.proposal, null);
    assert.match(body.text, /couldn't look the devices up/);
  } finally { coreUp = true; }
  const none = await ask(null, proposalOf(intent(['Sandbox Test Lamp'])));
  assert.equal(none.proposal, null);
});

test('before the lookup a target is any one line of text; after it, only an entity id', () => {
  const { validateProposal } = require('../../server/prompt/security');
  const named = (t) => validateProposal(proposalOf(intent([t])), { named: true });
  assert.notEqual(named('Sandbox Test Lamp'), null);
  assert.equal(named('two\nlines'), null);
  assert.equal(named('   '), null);
  assert.equal(validateProposal(proposalOf(intent(['Sandbox Test Lamp']))), null, 'what leaves the add-on carries ids');
  assert.notEqual(validateProposal(proposalOf(intent(['light.porch']))), null);
});

// One device's answer, and a lookup that says what it was asked.
const deviceAnswer = (name) => ({ ok: true, text: `- names: ${name}\n  domain: light\n  state: on\n` });
const roomFor = (bytes) => {
  let room = bytes;
  return { take(n) { if (n > room) return false; room -= n; return true; }, release() {} };
};

test('a name wanted twice at once goes out once', async () => {
  const asked = [];
  const lookup = {
    live: async (name) => { asked.push(name); return deviceAnswer(name); },
    liveDomain: async () => deviceAnswer('Hall'),
    states: async () => [],
  };
  const resolver = createResolver(lookup, roomFor(1000), new AbortController().signal);
  await Promise.all([resolver.resolve('Hall'), resolver.resolve('Hall')]);
  assert.deepEqual(asked, ['Hall']);
});

test('an answer that does not fit goes out once at a time, and again when it next comes up', async () => {
  const asked = [];
  const lookup = {
    live: async (name) => { asked.push(name); return deviceAnswer(name); },
    liveDomain: async () => deviceAnswer('Hall'),
    states: async () => [],
  };
  const resolver = createResolver(lookup, roomFor(0), new AbortController().signal);
  await Promise.all([resolver.resolve('Hall'), resolver.resolve('Hall')]);
  await resolver.resolve('Hall');
  assert.deepEqual(asked, ['Hall', 'Hall']);
});

test('a resolution refused at its deadline asks nothing more', async () => {
  const asked = [];
  let answerFirst;
  const first = new Promise((resolve) => { answerFirst = resolve; });
  const lookup = {
    memoryHold: () => roomFor(1000),
    live: (name) => { asked.push(name); return first.then(() => deviceAnswer(name)); },
    liveDomain: async () => deviceAnswer('Hall'),
    states: async () => [],
  };
  const targets = ['Hall', 'Porch', 'Attic'];
  const out = await resolveAnswer({ proposal: { summary: 'Off', intents: [{ intent: 'HassTurnOff', targets, data: {}, risk: 'low' }] }, automation: null }, lookup, { deadlineMs: 5 });
  assert.equal(out.problems[0].problem, 'unavailable');
  answerFirst();
  await new Promise(setImmediate);
  assert.deepEqual(asked, ['Hall']);
});

// A device lookup comes after the run, so the run's own mark cannot say it; the
// lookup's error does. A lookup refused for Home Assistant's certificate ends the
// read under that reason with its notice, never as "could not look the devices up".
test('a device lookup refused for the certificate ends the read under core-certificate-refused', async () => {
  const refused = async () => { throw Object.assign(new Error('core certificate refused'), { code: CERT_REFUSED }); };
  const lookupFor = () => ({
    memoryHold: () => ({ take: () => true, release: () => {} }),
    live: refused, liveDomain: refused, exposed: refused, aliases: refused, states: refused,
  });
  let chat;
  const body = await ask(lookupFor, proposalOf(intent(['Sandbox Test Lamp'])), { health: (h) => { chat = h; } });
  // One read, one record: a failure, never also a success.
  assert.equal(chat.recent, 1);
  assert.equal(chat.degraded, 1);
  assert.equal(chat.consecutive_ok, 0);
  assert.equal(chat.last_reason, 'core-certificate-refused');
  assert.equal(body.proposal, null);
  assert.equal(body.degraded, true);
  assert.equal(body.reason, 'core-certificate-refused');
  assert.match(body.text, /refused Home Assistant's certificate/);
  const lines = await ask(lookupFor, proposalOf(intent(['Sandbox Test Lamp'])), { stream: true, streamed: 'Turning it off?' });
  const done = lines.at(-1);
  assert.equal(done.type, 'done');
  assert.equal(done.reason, 'core-certificate-refused');
  assert.equal(done.proposal, null);
});
