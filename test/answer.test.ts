// W4 P1: the one wait after a write (src/write/answer.ts), over a SessionIo
// whose next() re-scans its whole queue at every arrival, as relay.ts does.
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { PersonKeyStore } from '../src/signing/key_store.js';
import type { LiveMessage, SessionIo } from '../src/transport/relay.js';
import { awaitAnswer, type Own, type ReplyWait } from '../src/write/answer.js';

const V = 'gw-gv-2622-0002';
const OWN: Own = { kid: 'k1', ctr: 7, door: 'config/set', target: V };
const REFUSAL = `gw/v1/galvanicvoice/${V}/authz/refusal`;
const RESP = `gw/v1/galvanicvoice/${V}/config/resp`;

/** relay.ts:470-498 next(): the whole queue tested again at each arrival; a match is taken out. */
function fakeIo(): { io: SessionIo; arrive(topic: string, payload: unknown): void } {
  const queue: LiveMessage[] = [];
  let arrived: (() => void) | null = null;
  const io = {
    next: (match: (m: LiveMessage) => boolean, waitMs: number) =>
      new Promise<LiveMessage | null>((resolve) => {
        let timer: NodeJS.Timeout | null = null;
        const look = (): boolean => {
          const i = queue.findIndex(match);
          if (i < 0) return false;
          const [m] = queue.splice(i, 1);
          if (timer !== null) clearTimeout(timer);
          arrived = null;
          resolve(m ?? null);
          return true;
        };
        if (look()) return;
        timer = setTimeout(() => {
          arrived = null;
          resolve(null);
        }, waitMs);
        arrived = () => {
          look();
        };
      }),
  } as unknown as SessionIo;
  return {
    io,
    arrive(topic, payload) {
      queue.push({ topic, payload: Buffer.from(JSON.stringify(payload)), retained: false, received_ms: Date.now() } as LiveMessage);
      arrived?.();
    },
  };
}

const refusal = (o: { reason?: string; shadow: boolean; ctr?: number }): Record<string, unknown> => ({
  door: OWN.door,
  reason: o.reason ?? 'counter',
  kid: OWN.kid,
  ctr: o.ctr ?? OWN.ctr,
  hw: 40,
  shadow: o.shadow,
});

const configReply: ReplyWait = { ours: (m) => m.topic === RESP, done: () => true };

function countingStore(): { store: PersonKeyStore; raised: number[] } {
  const raised: number[] = [];
  return { store: { raiseCounter: async (_kid: string, hw: number) => void raised.push(hw) } as unknown as PersonKeyStore, raised };
}

test('AW1 the reply ends the wait; a shadow refusal before it is kept and returned', async () => {
  const f = fakeIo();
  const p = awaitAnswer(f.io, { reply: configReply, own: [OWN], waitMs: 1000, store: null });
  f.arrive(REFUSAL, refusal({ shadow: true }));
  f.arrive(RESP, { status: 'ok' });
  const a = await p;
  assert.equal(a.kind, 'reply');
  if (a.kind !== 'reply') return;
  assert.equal(a.parts.length, 1);
  assert.equal(a.parts[0]!.topic, RESP);
  assert.equal(a.shadow?.shadow, true);
});

test('AW2 with no reply expected, a shadow refusal ends the wait (none + shadow)', async () => {
  const f = fakeIo();
  const p = awaitAnswer(f.io, { reply: null, own: [OWN], waitMs: 1000, store: null });
  f.arrive(REFUSAL, refusal({ shadow: true }));
  const a = await p;
  assert.equal(a.kind, 'none');
  if (a.kind !== 'none') return;
  assert.equal(a.shadow?.shadow, true);
  assert.deepEqual(a.parts, []);
});

test('AW3 a shadow refusal re-seen at later arrivals is passed to onOwnRefusal once', async () => {
  const f = fakeIo();
  const c = countingStore();
  const p = awaitAnswer(f.io, { reply: configReply, own: [OWN], waitMs: 150, store: c.store });
  f.arrive(REFUSAL, refusal({ shadow: true }));
  f.arrive('gw/v1/galvanicvoice/x/other', { a: 1 });
  f.arrive('gw/v1/galvanicvoice/x/other', { a: 2 });
  const a = await p;
  assert.equal(a.kind, 'none');
  assert.deepEqual(c.raised, [40]);
});

test('AW4 a refusal of an earlier attempt (own holds two) ends the wait refused', async () => {
  const f = fakeIo();
  const p = awaitAnswer(f.io, { reply: configReply, own: [OWN, { ...OWN, ctr: 8 }], waitMs: 1000, store: null });
  f.arrive(REFUSAL, refusal({ reason: 'not_member', shadow: false, ctr: 7 }));
  const a = await p;
  assert.equal(a.kind, 'refused');
  if (a.kind === 'refused') assert.equal(a.refusal.reason, 'not_member');
});
