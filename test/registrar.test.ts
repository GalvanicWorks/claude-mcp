// KeyRegistrar: ports of registrar_test.dart with the connector's change
// (Piero, 14 Dec 2026): kid_removed is a withdrawal, never a rotation.
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { b64url } from '../src/signing/encoding.js';
import { MAX_COUNTER } from '../src/signing/format.js';
import { KeyWithdrawn, MemoryKeySlots, PersonKeyStore } from '../src/signing/key_store.js';
import { KeyRegistrar, REASON_UNREACHABLE, type RegisterCall, refusalAction } from '../src/signing/registrar.js';
import { loadVectors } from './helpers/vectors.js';

const utf8 = new TextEncoder();

class Cloud {
  readonly calls: { pub: string; label: string; pop: string }[] = [];
  throws = false;
  /** Answers in order; the last repeats. null = accepted. */
  constructor(readonly answers: (string | null)[]) {}
  readonly call: RegisterCall = async (a) => {
    this.calls.push(a);
    if (this.throws) throw new Error('offline');
    return this.answers[Math.min(this.calls.length - 1, this.answers.length - 1)] ?? null;
  };
}

let slots: MemoryKeySlots;
let store: PersonKeyStore;
beforeEach(() => {
  slots = new MemoryKeySlots();
  store = new PersonKeyStore({ slots, prefix: PersonKeyStore.mcpPrefix });
});

const reg = (c: Cloud, o: { model?: string; max?: number | null; remove?: (kid: string) => Promise<void>; log?: (l: string) => void } = {}) =>
  new KeyRegistrar({
    store,
    register: c.call,
    remove: o.remove,
    appName: 'Galvanic Sailing',
    deviceModel: o.model ?? 'SM-S948B',
    labelMaxBytes: o.max === undefined ? 64 : o.max,
    log: o.log,
  });
const confirm = (r: KeyRegistrar) => r.confirm({ firebaseUid: 'fb', userUuid: 'uu' });

test('accepted: registered, flag set, pop verifies the uid binding by bytes', async () => {
  const c = new Cloud([null]);
  const r = await confirm(reg(c));
  assert.equal(r.outcome, 'registered');
  assert.equal(await store.isRegistered(r.kid), true);
  assert.equal(c.calls.length, 1);
  assert.equal(c.calls[0]!.label, 'Galvanic Sailing SM-S948B');
  const k = (await store.existingKey('fb'))!;
  assert.equal(c.calls[0]!.pub, k.pubB64url);
  assert.equal(c.calls[0]!.pop, b64url(k.popFor('uu')));
});

test('the cached flag does not skip re-confirmation', async () => {
  const c = new Cloud([null]);
  const r1 = await confirm(reg(c));
  const r2 = await confirm(reg(c));
  assert.equal(c.calls.length, 2);
  assert.equal(r2.kid, r1.kid);
});

for (const reason of ['kid_taken', 'bad_pub', 'bad_pop']) {
  test(`${reason} rotates once; the new kid is registered and its counter starts at 1`, async () => {
    const c = new Cloud([reason, null]);
    const old = await store.keyFor('fb');
    await store.markRegistered(old.kid);
    await store.nextCounter(old.kid);
    const r = await confirm(reg(c));
    assert.equal(r.outcome, 'rotated');
    assert.notEqual(r.kid, old.kid);
    assert.equal(c.calls.length, 2);
    assert.notEqual(c.calls[1]!.pub, c.calls[0]!.pub);
    assert.equal(await store.isRegistered(old.kid), false);
    assert.equal(await store.isRegistered(r.kid), true);
    assert.equal(await store.nextCounter(r.kid), 1);
  });
}

test('L2: a key whose counter reached 2^53-1 is rotated before any registration call', async () => {
  const c = new Cloud([null]);
  const old = await store.keyFor('fb');
  await store.markRegistered(old.kid);
  await store.raiseCounter(old.kid, MAX_COUNTER);
  const r = await confirm(reg(c));
  assert.equal(r.outcome, 'rotated');
  assert.notEqual(r.kid, old.kid);
  assert.equal(c.calls.length, 1);
  assert.notEqual(c.calls[0]!.pub, old.pubB64url);
  assert.equal(await store.isRegistered(old.kid), false);
  assert.equal(await store.counterExhausted(r.kid), false);
  assert.equal(await store.nextCounter(r.kid), 1);
});

test("L2 (review 2, finding 0): the exhausted key's kid is removed from the account after the rotation", async () => {
  const c = new Cloud([null]);
  const removed: string[] = [];
  const old = await store.keyFor('fb');
  await store.markRegistered(old.kid);
  await store.raiseCounter(old.kid, MAX_COUNTER);
  const r = await confirm(reg(c, { remove: async (kid) => void removed.push(kid) }));
  assert.equal(r.outcome, 'rotated');
  assert.deepEqual(removed, [old.kid]);
});

test('L2 (review 2, finding 0): a failed removal is logged and the rotation stands', async () => {
  const c = new Cloud([null]);
  const lines: string[] = [];
  const old = await store.keyFor('fb');
  await store.raiseCounter(old.kid, MAX_COUNTER);
  const r = await confirm(
    reg(c, {
      remove: async () => {
        throw new Error('offline');
      },
      log: (l) => lines.push(l),
    }),
  );
  assert.equal(r.outcome, 'rotated');
  assert.equal(await store.isRegistered(r.kid), true);
  assert.equal(lines.filter((l) => l.startsWith('removePersonKey for the exhausted key failed')).length, 1);
});

test('a key refusal rotates without a removal call (the cloud already refused the kid)', async () => {
  const c = new Cloud(['kid_taken', null]);
  const removed: string[] = [];
  await store.keyFor('fb');
  await confirm(reg(c, { remove: async (kid) => void removed.push(kid) }));
  assert.deepEqual(removed, []);
});

test('L2: an exhausted key whose replacement is refused is not rotated again in the pass', async () => {
  const c = new Cloud(['kid_taken']);
  const old = await store.keyFor('fb');
  await store.raiseCounter(old.kid, MAX_COUNTER);
  const r = await confirm(reg(c));
  assert.equal(r.outcome, 'rotatedKeyRefused');
  assert.equal(c.calls.length, 1);
  assert.notEqual(r.kid, old.kid);
});

test('a second key refusal stops without a loop', async () => {
  const c = new Cloud(['bad_pop', 'kid_taken']);
  const r = await confirm(reg(c));
  assert.equal(r.outcome, 'rotatedKeyRefused');
  assert.equal(r.reason, 'kid_taken');
  assert.equal(c.calls.length, 2);
  assert.equal(await store.isRegistered(r.kid), false);
});

for (const reason of ['label_too_long', 'label_forbidden_char']) {
  test(`${reason} falls back to the app name alone, same key`, async () => {
    const c = new Cloud([reason, null]);
    const r = await confirm(reg(c));
    assert.equal(r.outcome, 'registered');
    assert.deepEqual(c.calls.map((x) => x.label), ['Galvanic Sailing SM-S948B', 'Galvanic Sailing']);
    assert.equal(c.calls[0]!.pub, c.calls[1]!.pub);
  });
}

test('a label refused twice is kept for the next trigger', async () => {
  const c = new Cloud(['label_too_long']);
  const r = await confirm(reg(c));
  assert.equal(r.outcome, 'keptForRetry');
  assert.equal(c.calls.length, 2);
});

for (const reason of ['label_bound_not_configured', 'label_empty', 'some_future_reason']) {
  test(`${reason} keeps the key`, async () => {
    const c = new Cloud([reason]);
    const k = await store.keyFor('fb');
    const r = await confirm(reg(c));
    assert.equal(r.outcome, 'keptForRetry');
    assert.equal(r.kid, k.kid);
    assert.equal(c.calls.length, 1);
    assert.equal((await store.existingKey('fb'))!.kid, k.kid);
  });
}

test('unreachable (the call throws) keeps the key', async () => {
  const c = new Cloud([null]);
  c.throws = true;
  const k = await store.keyFor('fb');
  const r = await confirm(reg(c));
  assert.equal(r.outcome, 'keptForRetry');
  assert.equal(r.reason, REASON_UNREACHABLE);
  assert.equal(r.kid, k.kid);
});

test('a device model with refused characters registers with a sanitised label', async () => {
  const c = new Cloud([null]);
  await confirm(reg(c, { model: 'Pixel "8"\n\\Pro' }));
  assert.equal(c.calls[0]!.label, 'Galvanic Sailing Pixel 8Pro');
});

test('with the bound not configured the label is sanitised, not cut', async () => {
  const c = new Cloud([null]);
  const model = 'samsung ' + 'X'.repeat(80);
  await confirm(reg(c, { model, max: null }));
  assert.equal(c.calls[0]!.label, `Galvanic Sailing ${model}`);
});

test('a configured bound cuts a longer label, not refused', async () => {
  // The bound is a fixture row's max_bytes, not chosen here.
  const row = loadVectors().key_label.find((r: { max_bytes: number; device_model?: string }) => r.max_bytes === 64 && r.device_model === 'SM-S948B');
  const c = new Cloud([null]);
  await confirm(reg(c, { model: 'samsung ' + 'X'.repeat(80), max: row.max_bytes }));
  const label = c.calls[0]!.label;
  assert.ok(utf8.encode(label).length <= row.max_bytes);
  assert.ok(label.startsWith('Galvanic Sailing samsung X'));
});

test('R7 registration refusal classification', () => {
  const names: Record<string, string> = { rotate: 'rotate', label_fallback: 'labelFallback', keep_and_retry: 'keepAndRetry' };
  for (const r of loadVectors().registration_refusal) {
    // The documented divergence (Piero, 14 Dec 2026): kid_removed is withdrawn here, rotate in the Dart package.
    const want = r.reason === 'kid_removed' ? 'withdrawn' : names[r.action];
    assert.equal(refusalAction(r.reason), want, r.reason);
  }
});

test('R8 kid_removed: no rotation, same kid kept, outcome withdrawn, registered cleared, withdrawn set, one register call, no remove call', async () => {
  const c = new Cloud(['kid_removed', null]);
  const removed: string[] = [];
  const lines: string[] = [];
  const k = await store.keyFor('fb');
  await store.markRegistered(k.kid);
  const r = await confirm(reg(c, { remove: async (kid) => void removed.push(kid), log: (l) => lines.push(l) }));
  assert.equal(r.outcome, 'withdrawn');
  assert.equal(r.kid, k.kid);
  assert.equal(r.reason, 'kid_removed');
  assert.equal((await store.existingKey('fb'))!.kid, k.kid);
  assert.equal(await store.isRegistered(k.kid), false);
  assert.equal(await store.isWithdrawn(k.kid), true);
  assert.equal(c.calls.length, 1);
  assert.deepEqual(removed, []);
  assert.ok(lines.some((l) => l.includes('withdrawn by the owner')));
});

test('R9 after kid_removed, the next confirm makes no cloud call and returns withdrawn with the same kid', async () => {
  const c = new Cloud(['kid_removed', null]);
  const first = await confirm(reg(c));
  const second = await confirm(reg(c));
  assert.equal(second.outcome, 'withdrawn');
  assert.equal(second.kid, first.kid);
  assert.equal(c.calls.length, 1);
});

test('R10 after kid_removed, nextCounter throws KeyWithdrawn', async () => {
  const c = new Cloud(['kid_removed']);
  const r = await confirm(reg(c));
  await assert.rejects(() => store.nextCounter(r.kid), KeyWithdrawn);
});

test('R11 discard then confirm: a new kid is generated and registered', async () => {
  const c = new Cloud(['kid_removed', null]);
  const r1 = await confirm(reg(c));
  await store.discard('fb');
  const r2 = await confirm(reg(c));
  assert.equal(r2.outcome, 'registered');
  assert.notEqual(r2.kid, r1.kid);
  assert.equal(await store.isWithdrawn(r1.kid), false);
  assert.equal(await store.nextCounter(r2.kid), 1);
});

test("R12 kid_removed on a rotation's fresh key (exhausted path) is withdrawn, not a second rotation", async () => {
  const c = new Cloud(['kid_removed']);
  const old = await store.keyFor('fb');
  await store.raiseCounter(old.kid, MAX_COUNTER);
  const r = await confirm(reg(c));
  assert.equal(r.outcome, 'withdrawn');
  assert.notEqual(r.kid, old.kid);
  assert.equal(c.calls.length, 1);
  assert.equal(await store.isWithdrawn(r.kid), true);
  assert.equal((await store.existingKey('fb'))!.kid, r.kid);
});

/** Two connector processes on one account: two stores and registrars on one set of slots. */
function twoProcesses(o: { register: RegisterCall; storeB?: PersonKeyStore }): { a: KeyRegistrar; b: KeyRegistrar; storeB: PersonKeyStore } {
  const storeB = o.storeB ?? new PersonKeyStore({ slots, prefix: PersonKeyStore.mcpPrefix });
  const mk = (s: PersonKeyStore) =>
    new KeyRegistrar({ store: s, register: o.register, appName: 'Galvanic Sailing', deviceModel: 'SM-S948B', labelMaxBytes: null });
  return { a: mk(store), b: mk(storeB), storeB };
}

test('R13 two processes refused the same key (kid_taken): one rotation, the other adopts it; one kid stored, named by both', async () => {
  const old = await store.keyFor('fb');
  let newKeySeen!: () => void;
  const seen = new Promise<void>((r) => (newKeySeen = r));
  const pubs: string[] = [];
  let oldCalls = 0;
  const register: RegisterCall = async (a) => {
    if (a.pub === old.pubB64url) {
      // B's refusal reaches B only after A has rotated.
      if (++oldCalls === 2) await seen;
      return 'kid_taken';
    }
    pubs.push(a.pub);
    newKeySeen();
    return null;
  };
  const { a, b } = twoProcesses({ register });
  const [ra, rb] = await Promise.all([a.confirm({ firebaseUid: 'fb', userUuid: 'uu' }), b.confirm({ firebaseUid: 'fb', userUuid: 'uu' })]);
  const stored = (await store.existingKey('fb'))!;
  assert.equal(ra.outcome, 'rotated');
  assert.equal(rb.outcome, 'rotated');
  assert.notEqual(stored.kid, old.kid);
  assert.equal(ra.kid, stored.kid);
  assert.equal(rb.kid, stored.kid);
  assert.equal(new Set(pubs).size, 1);
  assert.equal(pubs[0], stored.pubB64url);
  assert.equal(await store.isRegistered(stored.kid), true);
});

test("R14 two processes found the same exhausted counter: one rotation, the other adopts it; the new key's counter is not reset", async () => {
  const old = await store.keyFor('fb');
  await store.raiseCounter(old.kid, MAX_COUNTER);
  let newKeySeen!: () => void;
  const seen = new Promise<void>((r) => (newKeySeen = r));
  const pubs: string[] = [];
  const register: RegisterCall = async (a) => {
    pubs.push(a.pub);
    newKeySeen();
    return null;
  };
  // B reads the exhausted counter, then reaches its rotation only after A has
  // rotated and signed once with the new key.
  let aSigned!: () => void;
  const signed = new Promise<void>((r) => (aSigned = r));
  class LateStore extends PersonKeyStore {
    override async counterExhausted(kid: string): Promise<boolean> {
      const r = await super.counterExhausted(kid);
      await signed;
      return r;
    }
  }
  const storeB = new LateStore({ slots, prefix: PersonKeyStore.mcpPrefix });
  const { a, b } = twoProcesses({ register, storeB });
  const pb = b.confirm({ firebaseUid: 'fb', userUuid: 'uu' });
  const ra = await a.confirm({ firebaseUid: 'fb', userUuid: 'uu' });
  await seen;
  assert.equal(await store.nextCounter(ra.kid), 1);
  aSigned();
  const rb = await pb;
  const stored = (await store.existingKey('fb'))!;
  assert.equal(ra.outcome, 'rotated');
  assert.equal(rb.outcome, 'rotated');
  assert.equal(ra.kid, stored.kid);
  assert.equal(rb.kid, stored.kid);
  assert.equal(new Set(pubs).size, 1);
  assert.equal(await store.nextCounter(stored.kid), 2);
});

test('R-label: result.label is the full label when accepted, the app name alone after label_too_long, null on keptForRetry and withdrawn', async () => {
  assert.equal((await confirm(reg(new Cloud([null])))).label, 'Galvanic Sailing SM-S948B');
  slots.values.clear();
  assert.equal((await confirm(reg(new Cloud(['label_too_long', null])))).label, 'Galvanic Sailing');
  slots.values.clear();
  const off = new Cloud([null]);
  off.throws = true;
  const kept = await confirm(reg(off));
  assert.equal(kept.outcome, 'keptForRetry');
  assert.equal(kept.label, null);
  slots.values.clear();
  const wd = await confirm(reg(new Cloud(['kid_removed'])));
  assert.equal(wd.outcome, 'withdrawn');
  assert.equal(wd.label, null);
});
