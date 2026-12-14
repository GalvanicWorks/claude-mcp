// WP-C6: the connector's signer (src/write/signer.ts), the listed-key path of
// the app's WriteSigner, against the firmware's signed-write vectors
// (test/fixtures/signed_write_vectors.json): the bytes it signs are the bytes
// the firmware's referee signed.
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { p256 } from '@noble/curves/nist.js';

import { mqttUnsigned } from '../src/signing/format.js';
import { SignFacts } from '../src/signing/gate.js';
import { MemoryKeySlots, PersonKeyStore } from '../src/signing/key_store.js';
import { PersonKey } from '../src/signing/person_key.js';
import { HeldRecord } from '../src/signing/record.js';
import { type SignContext, signMqtt, signRest } from '../src/write/signer.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const V: Json = JSON.parse(readFileSync(fileURLToPath(new URL('../../test/fixtures/signed_write_vectors.json', import.meta.url)), 'utf8'));
const OWNER: Json = V.keys.find((k: Json) => k.name === 'owner');
const MAIN: Json = V.contexts.main;
const VOICE1 = MAIN.own_serial as string;
const VOICE2 = V.contexts.voice2.own_serial as string;
const BOAT = MAIN.record.boat_uuid as string;
const GEN = 3;

function recordText(o: { enforcement?: string; kids?: string[]; devices?: string[] } = {}): string {
  return JSON.stringify({
    boat_uuid: BOAT,
    enforcement: o.enforcement ?? 'off',
    devices: (o.devices ?? [VOICE1, VOICE2]).map((serial) => ({ serial })),
    members: [{ role: 'owner', keys: (o.kids ?? [OWNER.kid]).map((kid) => ({ kid })) }],
  });
}

const facts = (epoch: string, o: { master?: boolean; verify?: number; enforces?: boolean; proof?: boolean } = {}) =>
  new SignFacts({
    bootEpoch: epoch,
    signedWriteVerify: o.verify ?? 1,
    isMaster: o.master ?? false,
    enforces: o.enforces ?? false,
    uProofGeneration: o.proof === false ? null : GEN,
  });

async function ctx(o: Partial<SignContext> & { counter?: number; record?: HeldRecord | null } = {}): Promise<SignContext> {
  const store = new PersonKeyStore({ slots: new MemoryKeySlots(), prefix: PersonKeyStore.mcpPrefix });
  if (o.counter !== undefined) await store.raiseCounter(OWNER.kid, o.counter);
  const all = new Map<string, SignFacts>([
    [VOICE1, facts(MAIN.boot_epoch, { master: true })],
    [VOICE2, facts(V.contexts.voice2.boot_epoch)],
  ]);
  return {
    boat: BOAT,
    record: o.record === undefined ? HeldRecord.parse(recordText()) : o.record,
    key: PersonKey.fromD(BigInt(`0x${OWNER.d_hex}`)),
    store,
    registered: true,
    facts: (id) => all.get(id) ?? null,
    connectGeneration: GEN,
    sessionHost: VOICE1,
    authority: VOICE1,
    enforcedBySession: false,
    ...o,
  };
}

const ctrOf = (payload: string): number => (JSON.parse(payload) as Json).gw_auth?.a_ctr ?? JSON.parse(payload).gw_auth.a_ctr;

test('WS1 signer outcomes', async (t) => {
  await t.test('signed: byte-identical to the vector, and the signature verifies under the owner pub', async () => {
    const c = V.mqtt_cases.find((x: Json) => x.name === 'param_set_single_idle_owner');
    const ctr = (JSON.parse(c.payload) as Json).gw_auth.a_ctr as number;
    const k = await ctx({ counter: ctr - 1 });
    const out = await signMqtt(k, c.topic, c.body);
    assert.equal(out.kind, 'signed');
    if (out.kind !== 'signed') return;
    assert.equal(out.payload, c.payload);
    const j = JSON.parse(out.payload) as Json;
    const u = mqttUnsigned({
      topic: c.topic,
      body: c.body,
      auth: { target: j.gw_auth.a_target, boat: j.gw_auth.a_boat, kid: j.gw_auth.a_kid, counter: j.gw_auth.a_ctr, epoch: j.gw_auth.a_epoch },
    })!;
    const spki = Buffer.from(OWNER.pub, 'base64url');
    assert.ok(p256.verify(Buffer.from(j.sig, 'base64url'), u.message, spki.subarray(spki.length - 65), { prehash: true, lowS: false, format: 'compact' }));
    // The counter was stored before the signature: the next write takes ctr + 1.
    assert.equal(await k.store!.nextCounter(OWNER.kid), ctr + 1);
  });

  await t.test('unsignedAllowed: a target without signed_write_verify gets the body as built', async () => {
    const k = await ctx({ facts: (id) => (id === VOICE1 ? facts(MAIN.boot_epoch, { verify: 0 }) : null) });
    assert.deepEqual(await signMqtt(k, `gw/v1/galvanicvoice/${VOICE1}/config/set`, '{"a":1}'), {
      kind: 'unsignedAllowed',
      why: 'target does not verify',
    });
  });

  await t.test('notNow: no facts for the target; no target Voice', async () => {
    const k = await ctx({ facts: () => null });
    assert.equal((await signMqtt(k, `gw/v1/galvanicvoice/${VOICE1}/config/set`, '{"a":1}')).kind, 'notNow');
    const k2 = await ctx({ authority: null, sessionHost: null });
    assert.equal((await signMqtt(k2, 'gw/v1/command/instrument_forget', '{"class":"x"}')).kind, 'notNow');
  });

  await t.test('blocked: enforced record that does not list the kid; nothing to send', async () => {
    const k = await ctx({ record: HeldRecord.parse(recordText({ enforcement: 'on', kids: ['other'] })) });
    assert.deepEqual(await signMqtt(k, `gw/v1/galvanicvoice/${VOICE1}/config/set`, '{"a":1}'), {
      kind: 'blocked',
      why: 'kid not in the held record',
    });
  });

  await t.test('unsignedAllowed on a boat not enforced when the gate fails for good', async () => {
    const k = await ctx({ registered: false });
    assert.deepEqual(await signMqtt(k, `gw/v1/galvanicvoice/${VOICE1}/config/set`, '{"a":1}'), {
      kind: 'unsignedAllowed',
      why: 'key not registered',
    });
  });

  await t.test('an onlyWhenEnforced door is not held on a boat that is not enforced', async () => {
    const k = await ctx({ authority: null, sessionHost: null });
    const out = await signMqtt(k, 'gw/v1/config/fleet', '{"version":1,"devices":[]}');
    assert.equal(out.kind, 'unsignedAllowed');
    const enforced = await ctx({ authority: null, sessionHost: null, enforcedBySession: true });
    assert.equal((await signMqtt(enforced, 'gw/v1/config/fleet', '{"version":1,"devices":[]}')).kind, 'notNow');
  });

  await t.test('no key on this computer: unsignedAllowed on a boat not enforced, blocked on an enforced one', async () => {
    const k = await ctx({ key: null, store: null });
    assert.deepEqual(await signMqtt(k, `gw/v1/galvanicvoice/${VOICE1}/config/set`, '{"a":1}'), {
      kind: 'unsignedAllowed',
      why: 'no key on this handset',
    });
    const e = await ctx({ key: null, store: null, enforcedBySession: true });
    assert.equal((await signMqtt(e, 'gw/v1/crew/remove', '{"id":"c"}')).kind, 'blocked');
  });

  await t.test('a not-signed door is untouched', async () => {
    const k = await ctx();
    assert.equal((await signMqtt(k, `gw/v1/galvanicvoice/${VOICE1}/cmd`, '{"command":"check_update"}')).kind, 'unsignedAllowed');
  });

  await t.test('a U-door without a U-proof asks the target for publish_status', async () => {
    const k = await ctx({ facts: (id) => (id === VOICE1 ? facts(MAIN.boot_epoch, { master: true, proof: false }) : null) });
    const out = await signMqtt(k, 'gw/v1/command/sail_inventory', '{"sails":[]}');
    assert.deepEqual(out, { kind: 'notNow', why: 'U-door without a U-proof', requestStatusOf: VOICE1 });
  });
});

test('WS2 REST signing: the vectors rest_cases signed by the owner key', async () => {
  const cases = V.rest_cases.filter((c: Json) => c.key === 'owner' && c.reason === 'none' && c.context === 'main');
  assert.ok(cases.length >= 5);
  for (const c of cases) {
    const ctr = ctrOf(c.header);
    const k = await ctx({ counter: ctr - 1 });
    const out = await signRest(k, { method: c.method, path: c.path, query: c.query, body: Buffer.from(c.body ?? '', 'utf8'), targetId: VOICE1 });
    assert.equal(out.kind, 'signedRest', c.name);
    if (out.kind !== 'signedRest') continue;
    assert.equal(out.header, c.header, c.name);
  }
});

test('WS3 set_channel copies: the outer counter first, then the copy (vectors set_channel_copies)', async () => {
  const s = V.set_channel_copies;
  const outer = JSON.parse(s.outer.payload) as Json;
  const copy = s.copies.find((c: Json) => c.name === 'unsigned_copy');
  const body = `{"command":"set_channel","channel":"dev","request_id":"${outer.request_id}","copies":[{"device_id":"${copy.device_id}","payload":${copy.payload}}]}`;
  const k = await ctx({ counter: outer.gw_auth.a_ctr - 1 });
  const out = await signMqtt(k, s.outer.topic, body);
  assert.equal(out.kind, 'signed');
  if (out.kind !== 'signed') return;
  assert.equal(out.payload, s.outer.payload);
});

test('WS4 crew phone reset: crew/add with crew_pub "" signed as the captain door; another crew/add unsigned', async () => {
  const k = await ctx();
  const reset = await signMqtt(k, 'gw/v1/crew/add', '{"member":{"id":"c1","name":"A","crew_pub":""}}');
  assert.equal(reset.kind, 'signed');
  if (reset.kind === 'signed') assert.equal(reset.door, 'crew/add');
  assert.deepEqual(await signMqtt(k, 'gw/v1/crew/add', '{"member":{"id":"c1","name":"A"}}'), {
    kind: 'unsignedAllowed',
    why: 'not a signed door',
  });
});
