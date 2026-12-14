// PersonKeyStore over MemoryKeySlots: ports of key_store_test.dart (minus the
// Updater-prefix and crew-prefix cases, which are not connector slots), plus
// the withdrawn flag (design C1 D9).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MAX_COUNTER } from '../src/signing/format.js';
import { CounterExhausted, KeyWithdrawn, MemoryKeySlots, PersonKeyStore } from '../src/signing/key_store.js';
import { PersonKey } from '../src/signing/person_key.js';

const P = PersonKeyStore.mcpPrefix;
const store = (slots = new MemoryKeySlots()) => new PersonKeyStore({ slots, prefix: P });

test('one key per uid, kept across calls; another uid gets another key', async () => {
  const s = store();
  const a = await s.keyFor('uid-a');
  assert.equal((await s.keyFor('uid-a')).kid, a.kid);
  assert.notEqual((await s.keyFor('uid-b')).kid, a.kid);
  assert.equal((await s.existingKey('uid-a'))!.kid, a.kid);
  assert.equal(await s.existingKey('uid-c'), null);
});

test('an empty or corrupt slot gives a new key', async () => {
  for (const bad of ['', 'zz-not-hex', '0', 'ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551']) {
    const slots = new MemoryKeySlots();
    slots.values.set(`${P}person_key_d_u`, bad);
    const k = await store(slots).keyFor('u');
    assert.equal(slots.values.get(`${P}person_key_d_u`), k.dHex, bad);
    assert.equal(k.kid.length, 43);
  }
});

test('discard removes the d, reg and ctr slots; the next key is new, its counter starts at 1', async () => {
  const slots = new MemoryKeySlots();
  const s = store(slots);
  const k = await s.keyFor('u');
  await s.markRegistered(k.kid);
  await s.nextCounter(k.kid);
  await s.nextCounter(k.kid);
  assert.equal(slots.values.size, 3);
  await s.discard('u');
  assert.equal(slots.values.size, 0);
  const k2 = await s.keyFor('u');
  assert.notEqual(k2.kid, k.kid);
  assert.equal(await s.isRegistered(k2.kid), false);
  assert.equal(await s.nextCounter(k2.kid), 1);
});

test('S2 counter: concurrent callers in one process never get the same value, each written before it is returned', async () => {
  const slots = new MemoryKeySlots();
  const s = store(slots);
  const got = await Promise.all(Array.from({ length: 50 }, () => s.nextCounter('k')));
  assert.equal(new Set(got).size, 50);
  assert.deepEqual([...got].sort((a, b) => a - b), Array.from({ length: 50 }, (_, i) => i + 1));
  assert.equal(slots.values.get(`${P}person_key_ctr_k`), '50');
});

test('counter: a refusal high-water raises it; the next write uses hw + 1; out of range is ignored', async () => {
  const s = store();
  await s.nextCounter('k');
  await s.raiseCounter('k', 9);
  assert.equal(await s.nextCounter('k'), 10);
  await s.raiseCounter('k', 3); // lower: kept at 10
  assert.equal(await s.nextCounter('k'), 11);
  await s.raiseCounter('k', MAX_COUNTER + 1); // above 2^53-1: ignored
  await s.raiseCounter('k', 0);
  await s.raiseCounter('k', 1.5);
  assert.equal(await s.nextCounter('k'), 12);
});

test('counter: past 2^53-1 the store refuses (the write goes unsigned)', async () => {
  const slots = new MemoryKeySlots();
  const s = store(slots);
  await s.raiseCounter('k', MAX_COUNTER);
  await assert.rejects(() => s.nextCounter('k'), CounterExhausted);
  assert.equal(slots.values.get(`${P}person_key_ctr_k`), `${MAX_COUNTER}`);
});

test('counter: 2^53-1 is exhausted; the store says so and throws CounterExhausted (L2)', async () => {
  const s = store();
  await s.raiseCounter('k', MAX_COUNTER - 1);
  assert.equal(await s.counterExhausted('k'), false);
  assert.equal(await s.nextCounter('k'), MAX_COUNTER);
  assert.equal(await s.counterExhausted('k'), true);
  await assert.rejects(() => s.nextCounter('k'), CounterExhausted);
  assert.equal(await s.counterExhausted('other'), false);
});

test('generated keys are distinct (CSPRNG)', () => {
  const kids = new Set(Array.from({ length: 8 }, () => PersonKey.generate().kid));
  assert.equal(kids.size, 8);
});

test('S1 a withdrawn kid: nextCounter throws KeyWithdrawn; isRegistered false; discard clears the flag', async () => {
  const slots = new MemoryKeySlots();
  const s = store(slots);
  const k = await s.keyFor('u');
  await s.markRegistered(k.kid);
  assert.equal(await s.nextCounter(k.kid), 1);
  await s.markWithdrawn(k.kid);
  assert.equal(await s.isWithdrawn(k.kid), true);
  assert.equal(await s.isRegistered(k.kid), false);
  await assert.rejects(
    () => s.nextCounter(k.kid),
    (e: unknown) => e instanceof KeyWithdrawn && e.kid === k.kid,
  );
  assert.equal(slots.values.get(`${P}person_key_ctr_${k.kid}`), '1', 'the refused call wrote no counter');
  await s.discard('u');
  assert.equal(await s.isWithdrawn(k.kid), false);
  assert.equal(slots.values.size, 0);
});
