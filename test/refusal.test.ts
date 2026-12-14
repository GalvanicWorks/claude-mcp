// WP-C6: a Voice's refusal of the connector's own write (src/write/refusal.ts).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MemoryKeySlots, PersonKeyStore } from '../src/signing/key_store.js';
import { matchesOwn, onOwnRefusal, parseRefusal, refusalTopicSerial } from '../src/write/refusal.js';

test('RF1 own refusal: matched by kid, ctr, door and Voice; counter raises to hw; shadow kept; others ignored', async () => {
  const own = { kid: 'K', ctr: 4, door: 'config/set', target: 'gw-gv-2622-0002' };
  const r = parseRefusal('GW-GV-2622-0002', '{"door":"config/set","reason":"counter","kid":"K","ctr":4,"hw":41,"shadow":false}')!;
  assert.equal(refusalTopicSerial('gw/v1/galvanicvoice/GW-GV-2622-0002/authz/refusal'), 'gw-gv-2622-0002');
  assert.equal(refusalTopicSerial('gw/v1/galvanicvoice/x/status'), null);
  assert.ok(matchesOwn(r, own));
  assert.ok(!matchesOwn({ ...r, kid: 'other' }, own));
  assert.ok(!matchesOwn({ ...r, ctr: 5 }, own));
  assert.ok(!matchesOwn({ ...r, deviceId: 'gw-gv-2622-0003' }, own));
  const store = new PersonKeyStore({ slots: new MemoryKeySlots(), prefix: PersonKeyStore.mcpPrefix });
  await store.nextCounter('K');
  await onOwnRefusal(r, store);
  assert.equal(await store.nextCounter('K'), 42);
  const s = parseRefusal('gw-gv-2622-0002', '{"door":"config/set","reason":"kid","kid":"K","ctr":5,"hw":3,"shadow":true}')!;
  assert.equal(s.shadow, true);
  await onOwnRefusal(s, store);
  assert.equal(await store.nextCounter('K'), 43, 'only a counter refusal moves the counter');
  assert.equal(parseRefusal('x', '[1]'), null);
  assert.equal(parseRefusal('x', '{"door":"d"}'), null);
  assert.equal(parseRefusal('x', 'nope'), null);
});
