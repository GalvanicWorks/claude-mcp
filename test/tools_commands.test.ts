// WP-C6: the command tools end to end, through the fake relay: what reaches
// the broker or the master's REST, signed or not, and what is never sent.
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { p256 } from '@noble/curves/nist.js';

import { CATALOGUE, VERBS } from '../src/commands/catalogue.js';
import { mqttUnsigned, restUnsigned } from '../src/signing/format.js';
import type { PersonKey } from '../src/signing/person_key.js';
import { BOAT, type Harness, harness, masterStatus, signIn } from './helpers/harness.js';
import { call, connect } from './helpers/mcp.js';

const V = 'gw-gv-2622-0002';
const EPOCH = '0f1e2d3c-4b5a-4968-8776-655443322110';
let h: Harness;

beforeEach(async () => {
  // W4 P1: the command tools' waits shortened (the app's bound is asked for, 200 ms is waited).
  h = await harness({ deps: { commandWaitMs: () => 200 } });
});

function scriptRecord(o: { kid: string; enforcement?: string }): void {
  const text = JSON.stringify({
    boat_uuid: BOAT,
    enforcement: o.enforcement ?? 'off',
    devices: [{ serial: V }],
    members: [{ role: 'owner', keys: [{ kid: o.kid }] }],
  });
  h.cloud.script('getBoatRecord', [{ result: { boat_uuid: BOAT, record_b64url: Buffer.from(text).toString('base64url'), counter: 1, issuer_seq: 1 } }]);
}

async function ready(o: { enforcement?: string; kid?: string } = {}): Promise<PersonKey> {
  assert.deepEqual(await signIn(h), { signed_in: true });
  const w = await h.session.writer();
  assert.ok('key' in w && w.registered);
  if (!('key' in w)) throw new Error('no key');
  scriptRecord({ kid: o.kid ?? w.key.kid, enforcement: o.enforcement });
  masterStatus(h, V, { boot_epoch: EPOCH, features: { signed_write_verify: 1 } });
  return w.key;
}

function verifies(key: PersonKey, message: Uint8Array, sig: string): boolean {
  const spki = Buffer.from(key.pubB64url, 'base64url');
  return p256.verify(Buffer.from(sig, 'base64url'), message, spki.subarray(spki.length - 65), { prehash: true, lowS: false, format: 'compact' });
}

test('CT1 command tools listed; a call signed out answers not_signed_in with no request made', async (t) => {
  t.after(() => h.stop());
  const m = await connect(h.session);
  t.after(() => m.close());
  const { tools } = await m.client.listTools();
  const names = new Set(tools.map((x) => x.name));
  for (const r of CATALOGUE) assert.ok(names.has(r.tool), r.tool);
  const before = h.cloud.requests.length;
  const r = await call(m.client, 'voice_command', { voice: V, verb: 'check_update' });
  assert.deepEqual(r, { isError: true, s: { reason: 'not_signed_in' } });
  assert.equal(h.cloud.requests.length, before);
  assert.equal(h.relay.requests.length, 0);
});

test('CT2 end to end: unsigned byte-exact, MQTT signed and verified, REST with X-GW-Auth, blocked sends nothing', async (t) => {
  t.after(() => h.stop());
  const key = await ready();
  const m = await connect(h.session);
  t.after(() => m.close());

  // A crew verb is not a door: today's bytes.
  const a = await call(m.client, 'voice_command', { voice: V, verb: 'check_update' });
  assert.equal(a.isError, false, JSON.stringify(a.s));
  assert.deepEqual(a.s, { topic: `gw/v1/galvanicvoice/${V}/cmd`, sent: true, signed: false, unsigned_why: 'not a signed door', refusal: null });
  assert.deepEqual(h.relay.broker.published.map((p) => [p.topic, p.payload.toString(), p.qos, p.retain]), [
    [`gw/v1/galvanicvoice/${V}/cmd`, '{"command":"check_update"}', 1, false],
  ]);

  // An owner-or-captain door: signed; the Voice answers a counter refusal, which raises the counter,
  // then its param/resp for the rid (W4 P1: a held reply row, answered on the first send).
  h.relay.broker.onPublish = (p) => {
    if (!p.topic.endsWith('/param/set')) return;
    const j = JSON.parse(p.payload.toString()) as { rid: string; gw_auth: { a_kid: string; a_ctr: number } };
    h.relay.broker.publish(
      `gw/v1/galvanicvoice/${V}/authz/refusal`,
      JSON.stringify({ door: 'param/set', reason: 'counter', kid: j.gw_auth.a_kid, ctr: j.gw_auth.a_ctr, hw: 90, shadow: true }),
    );
    h.relay.broker.publish(`gw/v1/galvanicvoice/${V}/param/resp`, JSON.stringify({ rid: j.rid, results: { 'led.full_dark': { r: 'applied', v: true } } }));
  };
  const b = await call(m.client, 'voice_param_set', { voice: 'GW-GV-2622-0002', key: 'led.full_dark', value: true });
  assert.equal(b.isError, false, JSON.stringify(b.s));
  assert.equal(b.s['signed'], true);
  assert.equal((b.s['refusal'] as { shadow_refusal: boolean }).shadow_refusal, true);
  assert.equal(b.s['attempts'], 1);
  assert.equal((b.s['reply'] as { payload: { rid: string } }[])[0]!.payload.rid, (JSON.parse(h.relay.broker.published.at(-1)!.payload.toString()) as { rid: string }).rid);
  const pb = h.relay.broker.published.at(-1)!;
  assert.equal(pb.topic, `gw/v1/galvanicvoice/${V}/param/set`);
  const text = pb.payload.toString();
  const j = JSON.parse(text) as { gw_auth: Record<string, string | number>; sig: string };
  const body = `${text.slice(0, text.indexOf(',"gw_auth"'))}}`;
  assert.match(body, /^\{"rid":"[0-9a-f-]{36}","set":\{"led\.full_dark":true\}\}$/);
  assert.deepEqual([j.gw_auth['a_target'], j.gw_auth['a_boat'], j.gw_auth['a_kid'], j.gw_auth['a_epoch']], [V, BOAT, key.kid, EPOCH]);
  const u = mqttUnsigned({
    topic: pb.topic,
    body,
    auth: { target: V, boat: BOAT, kid: key.kid, counter: j.gw_auth['a_ctr'] as number, epoch: EPOCH },
  })!;
  assert.ok(verifies(key, u.message, j.sig));
  const w = await h.session.writer();
  assert.ok('store' in w);
  if ('store' in w) assert.equal(await w.store.nextCounter(key.kid), 91, 'the counter refusal raised the counter to hw (this call takes 91)');

  // REST to the master: a crew door (log note) goes without a header; an owner-or-captain door is signed.
  h.relay.deviceReplies.set(`/device/${V}/api/v1/log-notes`, { status: 201, body: '{"id":5}' });
  const c = await call(m.client, 'log_note_create', {
    author_name: 'Piero',
    author_id: 'u1',
    time: 1,
    message: 'hi',
    parent_type: 'trip',
    parent_session_id: 2,
  });
  assert.equal(c.isError, false, JSON.stringify(c.s));
  assert.deepEqual(c.s, { path: '/api/v1/log-notes', sent: true, signed: false, unsigned_why: 'not a signed door', status: 201, body: { id: 5 }, refusal: null });
  const note = h.relay.requests.filter((r) => r.path.startsWith('/device/')).at(-1)!;
  assert.equal(note.headers['x-gw-auth'], undefined);
  assert.equal(
    note.body.toString(),
    '{"author_name":"Piero","author_id":"u1","time":1,"message":"hi","parent_type":"trip","parent_session_id":2}',
  );

  h.relay.deviceReplies.set(`/device/${V}/api/v1/maintenance/items`, { status: 201, body: '{"id":9}' });
  const d = await call(m.client, 'maintenance_item_create', { body: { name: 'Impeller', interval_hours: 200 } });
  assert.equal(d.isError, false, JSON.stringify(d.s));
  assert.deepEqual(d.s, { path: '/api/v1/maintenance/items', sent: true, signed: true, status: 201, body: { id: 9 }, refusal: null });
  const req = h.relay.requests.filter((r) => r.path.startsWith('/device/')).at(-1)!;
  assert.equal(req.body.toString(), '{"name":"Impeller","interval_hours":200}');
  const hdr = JSON.parse(req.headers['x-gw-auth'] as string) as { gw_auth: Record<string, string | number>; sig: string };
  const ru = restUnsigned({
    method: 'POST',
    path: '/api/v1/maintenance/items',
    query: null,
    body: req.body,
    auth: { target: V, boat: BOAT, kid: key.kid, counter: hdr.gw_auth['a_ctr'] as number, epoch: EPOCH },
  })!;
  assert.equal(hdr.gw_auth['a_ctr'], 92, 'after the raised counter');
  assert.ok(verifies(key, ru.message, hdr.sig));
});

test('CT2b blocked: an enforced boat whose record does not list the kid; nothing is published', async (t) => {
  t.after(() => h.stop());
  await ready({ enforcement: 'on', kid: 'someone-else' });
  const m = await connect(h.session);
  t.after(() => m.close());
  const r = await call(m.client, 'voice_config_set', { voice: V, changes: { a: 1 } });
  assert.deepEqual(r, { isError: true, s: { reason: 'blocked', body: 'kid not in the held record' } });
  assert.equal(h.relay.broker.published.length, 0);
});

test('CT3 excluded verbs refused by the schema', async (t) => {
  t.after(() => h.stop());
  await ready();
  const m = await connect(h.session);
  t.after(() => m.close());
  assert.deepEqual(Object.keys(VERBS).sort(), [
    'check_update', 'identify', 'publish_status', 'reboot', 'set_boat', 'set_channel', 'set_volume', 'update_boat',
    'wifi_ap_mode', 'wifi_ap_password_change', 'wifi_ap_password_key', 'wifi_change', 'wifi_change_boat', 'wifi_forget',
    'wifi_forget_ssid', 'wifi_list_saved', 'wifi_scan', 'wifi_seal_boat_network', 'wifi_set_order', 'wifi_switch',
  ]);
  for (const verb of ['factory_reset', 'install_update', 'publish_topology', 'reconnect_mqtt', 'set_emergency_volume_ceiling', 'leave_boat', 'rejoin']) {
    const r = await call(m.client, 'voice_command', { voice: V, verb });
    assert.equal(r.isError, true, verb);
  }
  const bad = await call(m.client, 'voice_command', { voice: V, verb: 'set_volume', args: { percent: 'loud' } });
  assert.equal(bad.isError, true);
  assert.equal(bad.s['reason'], 'bad_args');
  assert.equal(h.relay.broker.published.length, 0);
});
