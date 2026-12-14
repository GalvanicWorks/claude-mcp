// WP-C4: the local certificate (src/auth/local_cert.ts) and its session
// wiring; the K2 and record callables; the record's cn.
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { statSync } from 'node:fs';
import { test } from 'node:test';

import { NO_EXPIRY_S, needsRequest, setFingerprint, type StoredLocalCert, validateAnswer } from '../src/auth/local_cert.js';
import { accountFileOfStem, readAccountPointer } from '../src/auth/paths.js';
import { SqliteSession } from '../src/auth/store.js';
import { getBoatRecord, issueNodeLocalCertificate } from '../src/cloud/functions.js';
import { HeldRecord } from '../src/signing/record.js';
import { dataOf } from './helpers/fake_cloud.js';
import { BOAT, harness, signIn } from './helpers/harness.js';
import { csrSpki, serveK2 } from './helpers/k2.js';
import { nodeLeafPem, rootCa, spkiOfKey } from './helpers/mini_ca.js';
import { call, connect } from './helpers/mcp.js';

const leaf = (not_after: number, pem = 'L') => ({ certificate_pem: pem, chain_pem: 'C', not_after });

test('LC1 needsRequest', () => {
  const s: StoredLocalCert = { keyPem: 'k', kid: 'K', leaves: [leaf(NO_EXPIRY_S)] };
  const fp = setFingerprint(s.leaves);
  assert.equal(needsRequest(null, 'K', null, new Set()), true);
  assert.equal(needsRequest(s, 'other', null, new Set()), true);
  assert.equal(needsRequest(s, 'K', null, new Set()), false);
  assert.equal(needsRequest({ ...s, leaves: [leaf(NO_EXPIRY_S), leaf(2_000_000_000)] }, 'K', null, new Set()), true);
  assert.equal(needsRequest(s, 'K', fp, new Set()), true);
  assert.equal(needsRequest(s, 'K', fp, new Set([fp])), false);
});

test('LC2 validateAnswer: kept in order; another key, a wrong chain, a bad not_after refuse the whole answer', () => {
  const a = rootCa('A');
  const b = rootCa('B');
  const p = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = spkiOfKey(p.privateKey);
  const la = { certificate_pem: nodeLeafPem(a, spki), chain_pem: a.certPem, not_after: NO_EXPIRY_S };
  const lb = { certificate_pem: nodeLeafPem(b, spki), chain_pem: b.certPem, not_after: NO_EXPIRY_S };
  assert.deepEqual(validateAnswer([la, lb], p.privateKey), [la, lb]);
  const other = spkiOfKey(generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey);
  assert.deepEqual(validateAnswer([la, { ...lb, certificate_pem: nodeLeafPem(b, other) }], p.privateKey), { reason: 'bad_answer' });
  assert.deepEqual(validateAnswer([{ ...la, chain_pem: b.certPem }], p.privateKey), { reason: 'bad_answer' });
  assert.deepEqual(validateAnswer([{ ...la, not_after: 1.5 }], p.privateKey), { reason: 'bad_answer' });
  assert.deepEqual(validateAnswer([], p.privateKey), { reason: 'bad_answer' });
});

test('LC3 sign-in: K2 once with exactly {csr_pem, kid}, no private key sent; key and leaves stored; file 0600', async (t) => {
  const h = await harness();
  t.after(() => h.stop());
  const k2 = serveK2(h.cloud, [rootCa('Node A'), rootCa('Node B')]);
  assert.deepEqual(await signIn(h), { signed_in: true });
  assert.equal(k2.calls.length, 1);
  const d = k2.calls[0] as Record<string, unknown>;
  assert.deepEqual(Object.keys(d).sort(), ['csr_pem', 'kid']);
  assert.equal(d['kid'], h.session.key.kid);
  for (const r of h.cloud.requests) {
    assert.ok(!r.body.includes('PRIVATE KEY'));
    assert.equal(r.headers['x-firebase-appcheck'], undefined);
  }
  const file = accountFileOfStem(h.dir, readAccountPointer(h.dir)!);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const c = await h.session.localCert();
  assert.equal(c?.kid, h.session.key.kid);
  assert.equal(c?.leaves.length, 2);
  assert.deepEqual(spkiOfKey(await import('node:crypto').then((m) => m.createPrivateKey(c!.keyPem))), csrSpki(d['csr_pem'] as string));
});

test('LC4 restart: no-expiry leaves → no K2 call; finite not_after → one per load; a failing renewal keeps the leaves', async (t) => {
  const h = await harness();
  t.after(() => h.stop());
  const ca = rootCa('Node A');
  const k2 = serveK2(h.cloud, [ca]);
  await signIn(h);
  const s2 = h.newSession();
  await s2.gateSession();
  assert.equal(k2.calls.length, 1, 'no-expiry: not asked again');
  const h2 = await harness();
  t.after(() => h2.stop());
  const k = serveK2(h2.cloud, [ca], 2_000_000_000);
  await signIn(h2);
  const a = h2.newSession();
  await a.gateSession();
  assert.equal(k.calls.length, 2);
  const before = await a.localCert();
  h2.cloud.handlers.delete('issueNodeLocalCertificate');
  h2.cloud.script('issueNodeLocalCertificate', [{ error: { status: 'RESOURCE_EXHAUSTED', message: 'rate', details: { reason: 'rate_limited' } } }]);
  const b = h2.newSession();
  await b.gateSession();
  assert.deepEqual((await b.localCert())?.leaves, before?.leaves);
  assert.equal(b.localCertReason, 'rate_limited');
});

test('LC5 not_configured: no leaves; gv_status says why; reads go to the relay (no_local_certificate); logged once', async (t) => {
  const h = await harness();
  t.after(() => h.stop());
  await signIn(h);
  const m = await connect(h.session);
  t.after(() => m.close());
  for (let i = 0; i < 3; i++) await call(m.client, 'boat_plan');
  const s = await call(m.client, 'gv_status');
  assert.deepEqual(s.s['local_certificate'], { present: false, leaves: 0, not_after: [], reason: 'not_configured' });
  assert.equal(s.s['transport'], 'relay');
  assert.equal(s.s['transport_reason'], 'no_local_certificate');
  assert.equal(h.lines.filter((l) => l.startsWith('local certificate:')).length, 1);
});

test('LC6 K2 kid_removed: withdrawn; the next read answers key_withdrawn with no network request', async (t) => {
  const h = await harness();
  t.after(() => h.stop());
  h.cloud.script('issueNodeLocalCertificate', [{ error: { status: 'FAILED_PRECONDITION', message: 'removed', details: { reason: 'kid_removed' } } }]);
  await signIn(h);
  assert.equal(h.session.state, 'withdrawn');
  const m = await connect(h.session);
  t.after(() => m.close());
  const n = h.relay.requests.length;
  const r = await call(m.client, 'boat_live');
  assert.deepEqual(r, { isError: true, s: { reason: 'key_withdrawn' } });
  assert.equal(h.relay.requests.length, n);
});

test('LC7 sign-out deletes the key and the leaves', async (t) => {
  const h = await harness();
  t.after(() => h.stop());
  serveK2(h.cloud, [rootCa('Node A')]);
  await signIn(h);
  const file = accountFileOfStem(h.dir, readAccountPointer(h.dir)!);
  await h.session.signOut();
  const s = await SqliteSession.open(file);
  const rows = await s.all();
  s.close();
  for (const k of ['node_key_pem', 'node_cert_kid', 'node_leaves', 'node_refused_set'] as const) assert.equal(rows[k], undefined);
});

test('CF-K2 issueNodeLocalCertificate sends {csr_pem, kid} only and parses first then others; CF-REC getBoatRecord decodes', async (t) => {
  const h = await harness();
  t.after(() => h.stop());
  h.cloud.script('issueNodeLocalCertificate', [
    { result: { certificate_pem: 'A', chain_pem: 'CA', not_after: 1, others: [{ certificate_pem: 'B', chain_pem: 'CB', not_after: 2 }] } },
  ]);
  const c = { base: h.runtime.endpoints.functionsBase };
  const leaves = await issueNodeLocalCertificate(c, 'tok', { csr_pem: 'P', kid: 'K' });
  assert.deepEqual(leaves.map((l) => l.certificate_pem), ['A', 'B']);
  assert.deepEqual(dataOf(h.cloud.calls('issueNodeLocalCertificate')[0]!), { csr_pem: 'P', kid: 'K' });
  const text = '{"boat_uuid":"b","devices":[{"serial":"GW-GV-2622-0002","cn":"GalvanicVoice-0A1B2C3D"}]}';
  h.cloud.script('getBoatRecord', [
    { result: { boat_uuid: BOAT, record_b64url: Buffer.from(text).toString('base64url') } },
    { result: { boat_uuid: BOAT, record_b64url: null } },
  ]);
  assert.equal(await getBoatRecord(c, 'tok', BOAT), text);
  assert.equal(await getBoatRecord(c, 'tok', BOAT), null);
});

test('HR-CN the record lists each Voice cn, lowercase; no cn → no entry; devices unchanged', () => {
  const r = HeldRecord.parse(
    JSON.stringify({ boat_uuid: 'b', members: [], devices: [{ serial: 'GW-GV-2622-0002', cn: 'GalvanicVoice-0A1B2C3D' }, { serial: 'gw-gv-2622-0003' }] }),
  )!;
  assert.equal(r.cnOf('gw-gv-2622-0002'), 'galvanicvoice-0a1b2c3d');
  assert.equal(r.cnOf('gw-gv-2622-0003'), null);
  assert.deepEqual([...r.devices].sort(), ['gw-gv-2622-0002', 'gw-gv-2622-0003']);
});
