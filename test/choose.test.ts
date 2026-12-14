// WP-C4: which path a read takes (Doc 0132 §4.1.3), end to end: Session,
// fake cloud, fake relay, a fake master Voice on board, a scripted discovery.
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Session } from '../src/auth/session.js';
import type { DiscoverResult } from '../src/transport/discover.js';
import { THIRD_PARTY_APPS_OFF_MESSAGE } from '../src/tools/session.js';
import { FakeVoice } from './helpers/fake_voice.js';
import { BOAT, BOAT2, type Harness, harness, masterStatus, signIn } from './helpers/harness.js';
import { serveK2 } from './helpers/k2.js';
import { call, connect } from './helpers/mcp.js';
import { type Issued, testPki } from './helpers/mini_ca.js';

const SERIAL = 'gw-gv-2622-0002';
const pki = testPki();

function scriptRecord(h: Harness, devices: Record<string, unknown>[] | null): void {
  const text = devices === null ? null : JSON.stringify({ boat_uuid: BOAT, members: [], devices });
  h.cloud.script('getBoatRecord', [{ result: { boat_uuid: BOAT, record_b64url: text === null ? null : Buffer.from(text).toString('base64url') } }]);
}

async function setup(
  t: { after(fn: () => unknown): void },
  o: {
    nodeCas?: Issued[];
    record?: Record<string, unknown>[] | null;
    discover?: (boat: string) => DiscoverResult;
    ports?: { rest: number; mqtt: number };
    openssl?: boolean;
  } = {},
) {
  const h = await harness();
  t.after(() => h.stop());
  const v = await new FakeVoice({
    server: pki.voice,
    chain: [pki.device.certPem],
    nodeCas: (o.nodeCas ?? [pki.nodeA]).map((c) => c.certPem),
    ...(o.openssl ? { openssl: true } : {}),
  }).start();
  t.after(() => v.stop());
  v.broker.retain(`gw/v1/galvanicvoice/${SERIAL}/status`, { device_id: SERIAL, is_master: true, node_access: 1 });
  v.broker.retain('gw/v1/nav/routes', { from: 'voice' });
  masterStatus(h, SERIAL);
  h.relay.broker.retain('gw/v1/nav/routes', { from: 'relay' });
  const k2 = serveK2(h.cloud, [pki.nodeA]);
  scriptRecord(h, o.record === undefined ? [{ serial: SERIAL, cn: 'galvanicvoice-0a1b2c3d' }] : o.record);
  const discovered: string[] = [];
  const s = h.newSession({
    discover: async (boat) => {
      discovered.push(boat);
      return o.discover ? o.discover(boat) : { ok: true, target: { serial: SERIAL, ip: '127.0.0.1', via: 'master' } };
    },
    localCa: pki.trust,
    localPorts: o.ports ?? v.ports,
    localConnectWaitMs: 2000,
  });
  assert.deepEqual(await signIn(h, s), { signed_in: true });
  const m = await connect(s);
  t.after(() => m.close());
  return { h, v, s, m, k2, discovered };
}

const routes = async (x: { m: Awaited<ReturnType<typeof connect>> }) => call(x.m.client, 'boat_plan');
const status = async (x: { m: Awaited<ReturnType<typeof connect>> }) => (await call(x.m.client, 'gv_status')).s;
const values = (r: { s: Record<string, unknown> }) => (r.s['values'] as { payload: unknown }[]).map((v) => v.payload);

test('CH1 member, master found, certificate → local; the relay is not dialled', async (t) => {
  const x = await setup(t);
  const r = await routes(x);
  assert.deepEqual(values(r), [{ from: 'voice' }]);
  assert.equal(x.h.relay.boatRequests().length, 0);
  const st = await status(x);
  assert.equal(st['transport'], 'local');
  assert.equal(st['transport_reason'], 'local');
  assert.equal((st['local_certificate'] as { present: boolean }).present, true);
});

test('CH2 any role of a member → local', async (t) => {
  for (const role of ['owner', 'captain_eligible', 'crew', 'observer']) {
    const x = await setup(t);
    x.s.boats = [{ ...x.s.boats[0]!, role }];
    assert.deepEqual(values(await routes(x)), [{ from: 'voice' }], role);
  }
});

test('CH3 a boat the account is not a member of → local, pinned by the anchors, the Voice CN form and the advert of that boat', async (t) => {
  const x = await setup(t);
  assert.equal((await call(x.m.client, 'gv_select_boat', { boat_uuid: BOAT2 })).isError, false);
  const n = x.h.cloud.calls('getBoatRecord').length;
  assert.deepEqual(values(await routes(x)), [{ from: 'voice' }]);
  assert.equal(x.discovered.at(-1), BOAT2);
  assert.equal(x.h.cloud.calls('getBoatRecord').length, n, 'no record needed for the form pin');
  assert.equal((await status(x))['transport'], 'local');
});

test('CH4 no master on the network → relay (no_master_on_network)', async (t) => {
  const x = await setup(t, { discover: () => ({ ok: false, reason: 'no_master_on_network' }) });
  assert.deepEqual(values(await routes(x)), [{ from: 'relay' }]);
  assert.equal((await status(x))['transport_reason'], 'no_master_on_network');
});

test('CH5 the master not in the record → relay (master_not_in_record); no record → relay (no_record)', async (t) => {
  const a = await setup(t, { record: [{ serial: 'gw-gv-2622-0009', cn: 'galvanicvoice-ffffffff' }] });
  assert.deepEqual(values(await routes(a)), [{ from: 'relay' }]);
  assert.equal((await status(a))['transport_reason'], 'master_not_in_record');
  const b = await setup(t, { record: null });
  assert.deepEqual(values(await routes(b)), [{ from: 'relay' }]);
  assert.equal((await status(b))['transport_reason'], 'no_record');
});

test('CH6 old firmware (port closed): discovered again once, then relay (local_unreachable)', async (t) => {
  const x = await setup(t, { ports: { rest: 1, mqtt: 1 } });
  assert.deepEqual(values(await routes(x)), [{ from: 'relay' }]);
  assert.equal((await status(x))['transport_reason'], 'local_unreachable');
  assert.equal(x.discovered.length, 2);
});

test('CH7 local 403: third_party_apps_off, nothing else opened, the §4.8.2 sentence; gv_select_boat clears it', async (t) => {
  const x = await setup(t);
  x.v.off = true;
  const r = await routes(x);
  assert.deepEqual(r, { isError: true, s: { reason: 'third_party_apps_off', word_via: 'local403' } });
  assert.equal(x.h.relay.boatRequests().length, 0);
  assert.equal(x.v.mqttConnections, 0);
  const st = await status(x);
  assert.equal(st['third_party_apps'], 'off');
  assert.equal(st['message'], THIRD_PARTY_APPS_OFF_MESSAGE);
  const n = x.v.restConnections;
  assert.equal((await routes(x)).isError, true);
  assert.equal(x.v.restConnections, n, 'sticky: nothing opened');
  x.v.off = false;
  await call(x.m.client, 'gv_select_boat', { boat_uuid: BOAT });
  assert.deepEqual(values(await routes(x)), [{ from: 'voice' }]);
});

test('CH9 a local read needs no GwJwt: issueGwJwt failing does not stop it', async (t) => {
  const x = await setup(t);
  x.h.clock.ms += 7200 * 1000;
  x.h.cloud.script('issueGwJwt', [{ error: { status: 'UNAVAILABLE', message: 'down' } }]);
  const n = x.h.cloud.calls('issueGwJwt').length;
  assert.deepEqual(values(await routes(x)), [{ from: 'voice' }]);
  assert.equal(x.h.cloud.calls('issueGwJwt').length, n);
});

test('CH12 every leaf refused → relay (local_certificate_refused); the set is noted and re-requested once', async (t) => {
  const x = await setup(t, { nodeCas: [pki.nodeB], openssl: true });
  // The re-request is answered with a refusal, so the stored set stays the refused one.
  const calls: unknown[] = [];
  x.h.cloud.handlers.set('issueNodeLocalCertificate', (d) => {
    calls.push(d);
    return { error: { status: 'RESOURCE_EXHAUSTED', message: 'rate', details: { reason: 'rate_limited' } } };
  });
  const k2 = { calls };
  const before = 0;
  assert.deepEqual(values(await routes(x)), [{ from: 'relay' }]);
  assert.equal((await status(x))['transport_reason'], 'local_certificate_refused');
  assert.equal(k2.calls.length, before + 1);
  await routes(x);
  assert.equal(k2.calls.length, before + 1, 'the same set is not re-requested twice');
  void (x.s satisfies Session);
});

// ---- W3 fix round, C4 review (w3-review-c4.md) ----

test("C4-1c a non-member's satellite hint without the master's own advert → relay (master_not_identified); a member still dials it", async (t) => {
  const hint = (): DiscoverResult => ({ ok: true, target: { serial: SERIAL, ip: '127.0.0.1', via: 'satellite', own_advert: false } as never });
  const x = await setup(t, { discover: hint });
  assert.equal((await call(x.m.client, 'gv_select_boat', { boat_uuid: BOAT2 })).isError, false);
  assert.deepEqual(values(await routes(x)), [{ from: 'relay' }]);
  assert.equal((await status(x))['transport_reason'], 'master_not_identified');
  assert.equal(x.v.restConnections, 0);
  const y = await setup(t, { discover: hint });
  assert.deepEqual(values(await routes(y)), [{ from: 'voice' }], 'a member pins the record cn');
});

test('C4-3b a connection reset is unreachable, not a refusal: no K2 call; a real refusal re-requests once per boat', async (t) => {
  const net = await import('node:net');
  const srv = net.createServer((s) => s.destroy());
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  t.after(() => new Promise<void>((r) => srv.close(() => r())));
  const port = (srv.address() as { port: number }).port;
  const x = await setup(t, { ports: { rest: port, mqtt: port } });
  const n = x.k2.calls.length;
  for (let i = 0; i < 4; i++) assert.deepEqual(values(await routes(x)), [{ from: 'relay' }]);
  assert.equal((await status(x))['transport_reason'], 'local_unreachable');
  assert.equal(x.k2.calls.length, n, 'a reset never asks K2');
  // The Voice takes only Node Local CA B; K2 keeps answering with A leaves (new sets, still refused).
  const y = await setup(t, { nodeCas: [pki.nodeB], openssl: true });
  const m = y.k2.calls.length;
  for (let i = 0; i < 4; i++) assert.deepEqual(values(await routes(y)), [{ from: 'relay' }]);
  assert.equal((await status(y))['transport_reason'], 'local_certificate_refused');
  assert.equal(y.k2.calls.length, m + 1, 'at most one re-request for this boat');
});

test('C4-4 an identity refusal drops the cached target: the next read discovers again', async (t) => {
  const x = await setup(t, { record: [{ serial: SERIAL, cn: 'galvanicvoice-ffffffff' }] });
  assert.deepEqual(values(await routes(x)), [{ from: 'relay' }]);
  assert.equal((await status(x))['transport_reason'], 'local_identity_refused');
  assert.equal(x.discovered.length, 1);
  await routes(x);
  assert.equal(x.discovered.length, 2);
});
