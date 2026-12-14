// The signed write format against every MQTT and REST vector, byte for byte
// (ports of vectors_test.dart's format tests and gate_test.dart's Format group).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { b64url } from '../src/signing/encoding.js';
import {
  MAX_COUNTER,
  SIGNED_WRITE_DOMAIN,
  authMembers,
  isSignableBody,
  mqttUnsigned,
  restPathSignable,
  restUnsigned,
  signedWriteAuth,
  type SignedWriteAuth,
} from '../src/signing/format.js';
import { copyAuthAdmissible } from '../src/signing/gate.js';
import { sha256 } from '../src/signing/person_key.js';
import { type Json, authOf, contextAuth, hex, keyByName, loadVectors, unhex } from './helpers/vectors.js';

const v = loadVectors();
const keys = keyByName();
const utf8 = new TextEncoder();

// Payloads altered after signing by the referee (negative cases): the builder's output is not expected to equal them.
const TAMPERED = new Set(['trailing_bytes', 'sig_not_last', 'bad_sig_flipped']);

function checkMqtt(c: Json): void {
  const name: string = c.name;
  assert.notEqual(c.key, null, `${name}: an unsigned row reached checkMqtt`);
  const payload: string = c.payload;
  const gwAuth = JSON.parse(payload).gw_auth;
  const ctr: number = gwAuth.a_ctr;
  if (!Number.isSafeInteger(ctr) || ctr < 1) {
    assert.throws(() => mqttUnsigned({ topic: c.topic, body: c.body, auth: authOf(gwAuth) }), RangeError, name);
    return;
  }
  const u = mqttUnsigned({ topic: c.topic, body: c.body, auth: authOf(gwAuth) });
  assert.ok(u, name);
  assert.equal(hex(u.message), c.message_hex, name);
  const key = keys.get(c.key)!;
  const rs = key.sign(c.signed_message_hex ? unhex(c.signed_message_hex) : u.message);
  assert.equal(b64url(rs), c.sig, `${name}: deterministic signature`);
  if (TAMPERED.has(name)) {
    assert.notEqual(u.withSignature(rs), payload, name);
  } else {
    assert.equal(u.withSignature(rs), payload, `${name}: byte-exact payload`);
  }
}

function checkRest(c: Json): void {
  const name: string = c.name;
  const header: string = c.header;
  const gwAuth = JSON.parse(header).gw_auth;
  const u = restUnsigned({ method: c.method, path: c.path, query: c.query, body: utf8.encode(c.body), auth: authOf(gwAuth) });
  assert.ok(u, name);
  assert.equal(gwAuth.a_body, c.a_body, name);
  assert.equal(hex(u.message), c.message_hex, name);
  const rs = keys.get(c.key)!.sign(c.signed_message_hex ? unhex(c.signed_message_hex) : u.message);
  assert.equal(b64url(rs), c.sig, `${name}: deterministic signature`);
  assert.equal(u.withSignature(rs), header, `${name}: byte-exact X-GW-Auth`);
}

test('F1 MQTT: every signed case is built byte for byte', () => {
  let n = 0;
  for (const c of v.mqtt_cases) {
    if (c.key === null) continue;
    checkMqtt(c);
    n++;
  }
  assert.equal(n, v.mqtt_cases.length - 2);
});

test('F2 MQTT: the two unsigned cases are not produced as signed', () => {
  const rows = v.mqtt_cases.filter((c: Json) => c.key === null);
  assert.deepEqual(rows.map((c: Json) => c.name).sort(), ['gw_auth_without_sig', 'walk_on_unsigned']);
  for (const c of rows) assert.equal(c.sig, null, c.name);
  // walk_on_unsigned: "a walk-on captain's write goes unsigned at step 5": the body as it is.
  const walk = rows.find((c: Json) => c.name === 'walk_on_unsigned');
  assert.equal(walk.payload, walk.body);
  // gw_auth_without_sig: "gw_auth present, no sig": the builder's prefix closed without a sig,
  // a shape the builder never sends (withSignature always appends sig).
  const noSig = rows.find((c: Json) => c.name === 'gw_auth_without_sig');
  const u = mqttUnsigned({ topic: noSig.topic, body: noSig.body, auth: authOf(JSON.parse(noSig.payload).gw_auth) })!;
  assert.equal(`${u.prefix}}`, noSig.payload);
  assert.notEqual(u.signWith(keys.get('owner')!), noSig.payload);
});

test('F3 REST: every case byte for byte (POST, PUT, DELETE, empty body, query)', () => {
  for (const c of v.rest_cases) checkRest(c);
});

test('F4 REST body binding', () => {
  for (const c of v.rest_body_binding) {
    const name: string = c.name;
    const header: string = c.header;
    const cut = header.lastIndexOf(',"sig":"');
    const channel = `${c.method} ${c.path}${c.query ? '?' + c.query : ''}`;
    // The referee's signed bytes are domain || channel || 0x00 || the header before ,"sig":".
    assert.equal(c.message_hex, hex(utf8.encode(SIGNED_WRITE_DOMAIN + channel + '\u0000' + header.slice(0, cut))), name);
    assert.equal(b64url(keys.get(c.key)!.sign(unhex(c.message_hex))), c.sig, `${name}: deterministic signature`);
    // The builder never sends this header: its a_body is always the string hash of the exact body.
    const u = restUnsigned({ method: c.method, path: c.path, query: c.query, body: utf8.encode(c.body), auth: authOf(JSON.parse(header).gw_auth) })!;
    const own = JSON.parse(`${u.prefix}}`).gw_auth.a_body;
    assert.equal(own, b64url(sha256(utf8.encode(c.body))), name);
    assert.notEqual(c.a_body, own, name);
    assert.notEqual(u.signWith(keys.get(c.key)!), header, name);
  }
});

test('F5 path rule', () => {
  const auth = signedWriteAuth({ target: 'gw-gv-2622-0001', boat: 'b', kid: 'k', counter: 1, epoch: 'e' });
  for (const r of v.path_rule) {
    assert.equal(restPathSignable(r.path), r.signed, r.path);
    const u = restUnsigned({ method: 'PUT', path: r.path, body: new Uint8Array(0), auth });
    assert.equal(u !== null, r.signed, r.path);
  }
  assert.equal(restUnsigned({ method: 'PUT', path: '/api/v1/a b', body: new Uint8Array(0), auth }), null);
});

test('F6 field Updater: the hook and the four doors byte for byte', () => {
  const f = v.field_updater;
  const hook = f.hook;
  const owner = keys.get('owner')!;
  const u = restUnsigned({
    method: 'POST',
    path: '/api/v1/ota/install-channel',
    body: utf8.encode('{"channel":"dev"}'),
    auth: authOf(JSON.parse(hook.header).gw_auth),
  })!;
  assert.equal(b64url(u.message), hook.msg);
  assert.equal(b64url(owner.sign(u.message)), hook.sig);
  assert.equal(owner.pubB64url, hook.spki);
  assert.equal(u.signWith(owner), hook.header);
  const doors = new Set<string>();
  for (const c of f.cases) {
    checkRest(c);
    doors.add(c.door);
  }
  assert.deepEqual(
    [...doors].sort(),
    ['POST /api/v1/ota/install', 'POST /api/v1/ota/install-channel', 'POST /api/v1/reboot', 'POST /api/v1/wifi'],
  );
});

test('F7 members round-trip through JSON.parse', () => {
  for (const epoch of ['a"b', 'a\\b', '\u0001', 'é', '\ud800']) {
    const auth: SignedWriteAuth = { ...contextAuth('main', 'owner', 7), epoch };
    const u = mqttUnsigned({ topic: 't', body: '{"command":"reboot"}', auth })!;
    const back = JSON.parse(`${u.prefix}}`).gw_auth;
    assert.deepEqual(back, {
      a_target: auth.target,
      a_boat: auth.boat,
      a_kid: auth.kid,
      a_ctr: auth.counter,
      a_epoch: epoch,
    });
  }
});

test('F8 non-signable bodies', () => {
  const auth = signedWriteAuth({ target: 'gw-gv-2622-0001', boat: 'b', kid: 'k', counter: 1, epoch: 'e' });
  for (const b of ['[]', '"x"', '42', 'null', '{"gw_auth":1}', '{"gw_auth":{}}', '{"sig":1}', '{"a":1,"sig":"x"}', '{ }', '{"a":1} ', 'not json']) {
    assert.equal(mqttUnsigned({ topic: 't', body: b, auth }), null, b);
    assert.equal(isSignableBody(b), false, b);
  }
  const empty = mqttUnsigned({ topic: 't', body: '{}', auth })!;
  assert.equal(empty.prefix, `{"gw_auth":{${authMembers(auth)}}`);
});

test('F9 counter range', () => {
  const base = { target: 't', boat: 'b', kid: 'k', epoch: 'e' };
  for (const counter of [0, -1, 1.5, 2 ** 53, Number.NaN]) {
    assert.throws(() => signedWriteAuth({ ...base, counter }), RangeError, String(counter));
  }
  assert.equal(signedWriteAuth({ ...base, counter: 1 }).counter, 1);
  assert.equal(signedWriteAuth({ ...base, counter: 2 ** 53 - 1 }).counter, MAX_COUNTER);
});

test('F10 set_channel: signed outer command and signed copy byte for byte', () => {
  const s = v.set_channel_copies;
  checkMqtt(s.outer);
  const copies: Json[] = s.copies;
  const plain: string = copies.find((c) => c.name === 'unsigned_copy').payload;
  const owner = keys.get('owner')!;
  for (const c of copies) {
    const name: string = c.name;
    const gwAuth = JSON.parse(c.payload).gw_auth;
    if (gwAuth === undefined) {
      assert.equal(c.admitted, true, name);
      continue;
    }
    const five = Object.keys(gwAuth);
    const ctr: number = gwAuth.a_ctr;
    const ctrOk = Number.isSafeInteger(ctr) && ctr >= 1;
    const shapeOk =
      five.length === 5 &&
      ctrOk &&
      copyAuthAdmissible({
        deviceId: c.device_id,
        target: gwAuth.a_target,
        boat: gwAuth.a_boat,
        kid: gwAuth.a_kid,
        epoch: gwAuth.a_epoch,
      });
    if (name === 'sig_not_last') {
      // The builder always puts sig last; this shape is never produced.
      assert.equal(c.admitted, false);
      continue;
    }
    assert.equal(shapeOk, c.admitted, name);
    if (five.length === 5 && ctrOk) {
      const u = mqttUnsigned({ topic: c.copy_topic, body: plain, auth: authOf(gwAuth) })!;
      assert.equal(hex(u.message), c.message_hex, name);
      assert.equal(u.signWith(owner), c.payload, `${name}: byte-exact copy`);
    }
  }
});
