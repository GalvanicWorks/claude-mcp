// W3 C5 B2: the four rows where the firmware classifier (5088de177
// lib/authz/shadow.cpp) decides differently from doors.dart.
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { classifyMqtt, OWNER_ONLY_RIGHTS } from '../src/signing/doors.js';

const CMD = 'gw/v1/galvanicvoice/gw-gv-2622-0002/cmd';
const PARAM = 'gw/v1/galvanicvoice/gw-gv-2622-0002/param/set';
const row = (topic: string, payload: string) => {
  const d = classifyMqtt(topic, payload);
  return { door: d.door, need: d.need, signed: d.signed };
};

test('DR1 inherited doors follow the firmware classifier', () => {
  // shadow.cpp:71-72
  assert.deepEqual(row(CMD, '{"command":"set_emergency_volume_ceiling"}'), {
    door: 'cmd:set_emergency_volume_ceiling',
    need: 'ownerOrCaptain',
    signed: true,
  });
  // kOwner :74-81
  assert.deepEqual(row(CMD, '{"command":"rejoin"}'), { door: 'cmd:rejoin', need: 'owner', signed: true });
  // absent from both lists :84-85
  assert.deepEqual(row(CMD, '{"command":"release_claim"}'), { door: 'cmd:unlisted', need: 'owner', signed: true });
  // param/set :92-104, exact key match
  assert.equal(OWNER_ONLY_RIGHTS.size, 12);
  for (const k of OWNER_ONLY_RIGHTS) {
    assert.deepEqual(row(PARAM, JSON.stringify({ set: { volume: 1, [k]: true } })), { door: 'param/set', need: 'owner', signed: true }, k);
  }
  for (const p of ['{"set":{"volume":3}}', '{"set":{"led.single_idle.x":1}}', '{"set":[]}', '{}', 'not json', '']) {
    assert.deepEqual(row(PARAM, p), { door: 'param/set', need: 'ownerOrCaptain', signed: true }, p);
  }
  // node doors :219-224; audio/resp/held no door
  for (const op of ['define', 'speak', 'delete']) {
    assert.deepEqual(row(`gw/v1/galvanicvoice/gw-gv-2622-0002/node/${op}`, '{}'), { door: `node/${op}`, need: 'owner', signed: true });
  }
  for (const t of ['node/resp', 'node/held', 'node/audio/ab']) {
    assert.equal(classifyMqtt(`gw/v1/galvanicvoice/gw-gv-2622-0002/${t}`, '{}').door, null, t);
  }
});
