// WP-C4: the local transport against a fake master Voice (TLS both ways).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { after, test } from 'node:test';

import { NO_EXPIRY_S, type StoredLocalCert } from '../src/auth/local_cert.js';
import { classifyTlsError, type LocalTarget, LocalTransport } from '../src/transport/local.js';
import { RelayTransport } from '../src/transport/relay.js';
import { FakeVoice } from './helpers/fake_voice.js';
import { type Issued, nodeLeafPem, spkiOfKey, testPki } from './helpers/mini_ca.js';

const BOAT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SERIAL = 'gw-gv-2622-0002';
const pki = testPki();
const noAbort = () => new AbortController().signal;

function cert(cas: Issued[]): StoredLocalCert {
  const p = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = spkiOfKey(p.privateKey);
  return {
    keyPem: p.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    kid: 'K',
    leaves: cas.map((ca) => ({ certificate_pem: nodeLeafPem(ca, spki), chain_pem: ca.certPem, not_after: NO_EXPIRY_S })),
  };
}

async function voice(o: { server?: Issued; nodeCas?: Issued[]; restMaxVersion?: 'TLSv1.2' | 'TLSv1.3'; openssl?: boolean } = {}) {
  const v = await new FakeVoice({
    server: o.server ?? pki.voice,
    chain: [pki.device.certPem],
    nodeCas: (o.nodeCas ?? [pki.nodeA]).map((c) => c.certPem),
    ...(o.restMaxVersion ? { restMaxVersion: o.restMaxVersion } : {}),
    ...(o.openssl ? { openssl: true } : {}),
  }).start();
  after(() => v.stop());
  v.broker.retain(`gw/v1/galvanicvoice/${SERIAL}/status`, { device_id: SERIAL, is_master: true, node_access: 1 });
  return v;
}

function transport(v: FakeVoice, lines: string[] = []) {
  const relay = new RelayTransport({ relayBase: 'http://127.0.0.1:1', relayWsBase: 'ws://127.0.0.1:1', log: (l) => lines.push(l), cacheMaxTopics: null, onUnauthorized: async () => undefined });
  const local = new LocalTransport({ relay, log: (l) => lines.push(l), ca: pki.trust, ports: v.ports, connectWaitMs: 2000 });
  return { relay, local };
}

const target = (pin: LocalTarget['pin'] = { cn: 'galvanicvoice-0a1b2c3d' }): LocalTarget => ({ serial: SERIAL, ip: '127.0.0.1', pin });

test('LT1 open Voice: HEAD health on :8447, then MQTT over TLS 1.2 with the node leaf; values returned', async () => {
  const v = await voice();
  v.broker.retain('gw/v1/nav/routes', { r: 1 });
  const { local } = transport(v);
  const r = await local.read(BOAT, target(), cert([pki.nodeA]), { filters: ['gw/v1/nav/routes'], signal: noAbort() });
  assert.equal(r.ok, true, JSON.stringify(r));
  if (!r.ok) return;
  assert.equal(r.masterId, SERIAL);
  assert.deepEqual(r.cache.values(['gw/v1/nav/routes'], undefined, Date.now()).map((x) => x.payload), [{ r: 1 }]);
  assert.deepEqual(v.requests.map((q) => [q.method, q.path]), [['HEAD', '/api/v1/health']]);
  assert.equal(v.mqttConnections, 1);
});

test('LT2 403 third_party_apps_off: refused via local403; :8887 never opened; a second read opens nothing', async () => {
  const v = await voice();
  v.off = true;
  const { local, relay } = transport(v);
  const r = await local.read(BOAT, target(), cert([pki.nodeA]), { filters: [], signal: noAbort() });
  assert.deepEqual(r, { ok: false, kind: 'refused', word: 'third_party_apps_off', via: 'local403' });
  assert.equal(v.mqttConnections, 0);
  assert.equal(relay.thirdPartyApps(BOAT), 'off');
  const n = v.restConnections;
  assert.equal((await local.read(BOAT, target(), cert([pki.nodeA]), { filters: [], signal: noAbort() })).ok, false);
  assert.equal(v.restConnections, n);
});

test('LT3/LT4 server identity: another CN, a CN not of the Voice form, a foreign CA → identity; no request reached the server', async () => {
  const v = await voice({ server: pki.otherVoice });
  const { local } = transport(v);
  const a = await local.read(BOAT, target(), cert([pki.nodeA]), { filters: [], signal: noAbort() });
  assert.equal(a.ok === false && a.kind, 'identity');
  const w = await voice({ server: pki.notVoiceForm });
  const b = await transport(w).local.read(BOAT, target({ form: true, serial: SERIAL }), cert([pki.nodeA]), { filters: [], signal: noAbort() });
  assert.equal(b.ok === false && b.kind, 'identity');
  const f = await voice({ server: pki.foreignVoice });
  const c = await transport(f).local.read(BOAT, target({ form: true, serial: SERIAL }), cert([pki.nodeA]), { filters: [], signal: noAbort() });
  assert.equal(c.ok === false && c.kind, 'identity');
  assert.equal(v.requests.length + w.requests.length + f.requests.length, 0);
  // The Voice form pin takes any Voice of the anchors whose leaf carries the advertised serial.
  const o = await voice({ server: pki.otherVoice });
  const d = await transport(o).local.read(BOAT, target({ form: true, serial: 'gw-gv-2622-0009' }), cert([pki.nodeA]), { filters: [], signal: noAbort() });
  assert.equal(d.ok, true, JSON.stringify(d));
});

for (const ver of ['TLSv1.2', 'TLSv1.3'] as const) {
  test(`LT5 client leaf refused (${ver}): the leaf the Voice takes is used; none → certificate_refused`, async () => {
    // The refusal is OpenSSL's alert, as on a Voice (fake_voice.ts `openssl`).
    const v = await voice({ nodeCas: [pki.nodeB], restMaxVersion: ver, openssl: true });
    const { local } = transport(v);
    const ok = await local.read(BOAT, target(), cert([pki.nodeA, pki.nodeB]), { filters: [], signal: noAbort() });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    const r = await local.read(BOAT, target(), cert([pki.nodeA]), { filters: [], signal: noAbort() });
    assert.equal(r.ok === false && r.kind, 'certificate_refused', JSON.stringify(r));
  });
}

test('LT6 closed port → unreachable', async () => {
  const v = await voice();
  const { relay } = transport(v);
  const local = new LocalTransport({ relay, log: () => undefined, ca: pki.trust, ports: { rest: 1, mqtt: 1 } });
  const r = await local.read(BOAT, target(), cert([pki.nodeA]), { filters: [], signal: noAbort() });
  assert.equal(r.ok === false && r.kind, 'unreachable');
});

test('LT7 REST: GET path and query on :8447, 200 body returned; 400 reported as received, not sticky', async () => {
  const v = await voice();
  v.replies.set('/api/v1/track', { status: 200, body: '{"points":[1]}' });
  v.replies.set('/api/v1/bad', { status: 400, body: 'nope' });
  const { local, relay } = transport(v);
  const r = await local.read(BOAT, target(), cert([pki.nodeA]), {
    filters: [],
    signal: noAbort(),
    rest: async (get) => [await get('/api/v1/track', { from_ms: '1' }), await get('/api/v1/bad')],
  });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.rest, [
    { ok: true, status: 200, body: { points: [1] } },
    { ok: false, kind: 'http', status: 400, body: 'nope' },
  ]);
  assert.ok(v.requests.some((q) => q.method === 'GET' && q.path === '/api/v1/track?from_ms=1'));
  assert.equal(relay.state(BOAT).refusal, null);
});

// ---- W3 fix round, C4 review (w3-review-c4.md) ----

const formPin = (serial: string): LocalTarget['pin'] => ({ form: true, serial }) as unknown as LocalTarget['pin'];

test('C4-1a a non-member form pin: the leaf serial (OID 1.3.6.1.4.1.99999.1.2) must be the advertised serial', async () => {
  const v = await voice();
  const { local } = transport(v);
  const ok = await local.read(BOAT, target(formPin(SERIAL)), cert([pki.nodeA]), { filters: [], signal: noAbort() });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const other = await local.read(BOAT, target(formPin('gw-gv-2622-0009')), cert([pki.nodeA]), { filters: [], signal: noAbort() });
  assert.equal(other.ok === false && other.kind, 'identity', JSON.stringify(other));
  const n = await voice({ server: pki.voiceNoSerial });
  const none = await transport(n).local.read(BOAT, target(formPin(SERIAL)), cert([pki.nodeA]), { filters: [], signal: noAbort() });
  assert.equal(none.ok === false && none.kind, 'identity', JSON.stringify(none));
  assert.equal(n.requests.length, 0, 'no request reached a server whose serial is not the advert');
});

test('C4-6 an already-aborted signal: cancelled at once, nothing dialled', async () => {
  const v = await voice();
  const { local } = transport(v);
  const ac = new AbortController();
  ac.abort();
  const t0 = Date.now();
  const r = await local.read(BOAT, target(), cert([pki.nodeA]), { filters: [], signal: ac.signal });
  assert.deepEqual(r, { ok: false, kind: 'cancelled' });
  assert.equal(v.restConnections, 0);
  assert.ok(Date.now() - t0 < 1000);
});

test('C4-3a only a TLS alert is our certificate refused: a reset or a broken pipe is unreachable', () => {
  assert.equal(classifyTlsError({ code: 'ECONNRESET' }), 'unreachable');
  assert.equal(classifyTlsError({ code: 'EPIPE' }), 'unreachable');
  assert.equal(classifyTlsError({ code: 'ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED' }), 'refused');
  assert.equal(classifyTlsError({ code: 'ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE' }), 'refused');
  // OpenSSL's TLS 1.2 alert during a write (LT5 TLSv1.2 against the OpenSSL front).
  assert.equal(classifyTlsError({ code: 'EPROTO', message: 'write EPROTO …:tlsv1 alert unknown ca:…:SSL alert number 48\n' }), 'refused');
  assert.equal(classifyTlsError({ code: 'EPROTO', message: 'write EPROTO wrong version number' }), 'unreachable');
});

test('C4-5 every server-verification code is identity', () => {
  for (const c of ['INVALID_PURPOSE', 'CERT_UNTRUSTED', 'INVALID_CA', 'CERT_REVOKED', 'CERT_CHAIN_TOO_LONG', 'PATH_LENGTH_EXCEEDED']) {
    assert.equal(classifyTlsError({ code: c }), 'identity', c);
  }
});
