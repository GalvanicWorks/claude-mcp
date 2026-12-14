// The session state machine (W2 design §1.10, D7-D9, as amended: label
// "MCP connector" + OS name, mayRegisterKey).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { accountKeyFile, readAccountPointer, sha256hex } from '../src/auth/paths.js';
import { KEY_APP_NAME, mayRegisterKey, TOKEN_LEAD_S } from '../src/auth/session.js';
import { SqliteKeySlots, SqliteSession } from '../src/auth/store.js';
import { PersonKeyStore } from '../src/signing/key_store.js';
import { dataOf } from './helpers/fake_cloud.js';
import { BOAT, harness, signIn } from './helpers/harness.js';

const KID_REMOVED = { error: { status: 'FAILED_PRECONDITION', message: 'removed', details: { reason: 'kid_removed' } } };

async function slotsOf(dir: string, uid: string): Promise<Map<string, string>> {
  const s = await SqliteKeySlots.open(accountKeyFile(dir, uid));
  const out = new Map<string, string>();
  const store = new PersonKeyStore({ slots: s, prefix: PersonKeyStore.mcpPrefix });
  const k = await store.existingKey(uid);
  if (k !== null) out.set('kid', k.kid);
  s.close();
  return out;
}

test('SE1 sign-in end to end: pointer, session rows, issueGwJwt, listUserBoats, registerPersonKey labelled "MCP connector <OS>"; a single boat is selected', async () => {
  const h = await harness();
  try {
    assert.deepEqual(await signIn(h), { signed_in: true });
    assert.equal(readAccountPointer(h.dir), sha256hex(h.cloud.uid));
    const s = await SqliteSession.open(accountKeyFile(h.dir, h.cloud.uid));
    const rows = await s.all();
    s.close();
    assert.equal(rows.firebase_uid, h.cloud.uid);
    assert.equal(rows.refresh_token, 'refresh-1');
    assert.equal(rows.api_key, 'test-api-key');
    assert.equal(rows.user_uuid, h.cloud.userUuid);
    assert.equal(rows.selected_boat, BOAT);
    assert.ok(rows.gwjwt !== undefined && rows.gwjwt_expires_at !== undefined);
    assert.deepEqual(h.cloud.callableNames(), ['nodeSignInExchange', 'issueGwJwt', 'listUserBoats', 'listMyPersonKeys', 'registerPersonKey', 'issueNodeLocalCertificate']);
    const reg = dataOf(h.cloud.calls('registerPersonKey')[0]!) as { label: string };
    assert.equal(reg.label, `${KEY_APP_NAME} Linux`);
    assert.equal(KEY_APP_NAME, 'MCP connector');
    assert.equal(h.session.key.registered, true);
    assert.equal(h.session.key.label, 'MCP connector Linux');
    assert.equal(h.session.selectedBoat, BOAT);
  } finally {
    await h.stop();
  }
});

test('SE1b the label carries no hostname: the default device part is os.type()', async () => {
  const os = await import('node:os');
  const h = await harness({ deps: { osName: undefined as unknown as string } });
  try {
    await signIn(h);
    const reg = dataOf(h.cloud.calls('registerPersonKey')[0]!) as { label: string };
    assert.equal(reg.label, `MCP connector ${os.type()}`);
    assert.ok(!reg.label.includes(os.hostname()) || os.hostname() === os.type());
  } finally {
    await h.stop();
  }
});

test('SE1c mayRegisterKey is the one switch: no boats → register; a refusal → no registerPersonKey call', async () => {
  assert.deepEqual(mayRegisterKey({ user_uuid: 'u', boats: [], keys: [] }), { ok: true });
  const seen: unknown[] = [];
  const h = await harness({
    deps: {
      mayRegisterKey: (r) => {
        seen.push(r);
        return { ok: false, reason: 'x', message: 'm' };
      },
    },
  });
  try {
    assert.deepEqual(await signIn(h), { signed_in: true });
    assert.equal(h.cloud.calls('registerPersonKey').length, 0);
    assert.deepEqual(seen, [
      { user_uuid: h.cloud.userUuid, boats: h.session.boats, keys: [{ kid: 'app-kid', label: 'Pixel 8', removed_at: null }] },
    ]);
  } finally {
    await h.stop();
  }
});

test('SE1d owner with a person key from the app: the connector registers its key', async () => {
  const h = await harness();
  try {
    assert.deepEqual(await signIn(h), { signed_in: true });
    assert.equal(h.session.boats[0]?.role, 'owner');
    assert.equal(h.cloud.calls('listMyPersonKeys').length, 1);
    assert.equal(h.cloud.calls('registerPersonKey').length, 1);
    assert.equal(h.session.key.registered, true);
    assert.equal(h.session.lastReason, null);
  } finally {
    await h.stop();
  }
});

test('SE1e owner without a person key from the app: refused with owner_needs_app_key, no registerPersonKey call', async () => {
  const h = await harness();
  try {
    // Only a removed app key and an earlier connector key: neither is a live key from the app.
    h.cloud.script('listMyPersonKeys', [
      {
        result: {
          keys: [
            { kid: 'old-app', pub: 'p', label: 'Pixel 8', created_at: 1, removed_at: 2 },
            { kid: 'mcp', pub: 'p', label: 'MCP connector Linux', created_at: 3, removed_at: null },
          ],
        },
      },
    ]);
    const r = (await signIn(h)) as { signed_in: boolean; reason?: string; message?: string };
    assert.equal(r.signed_in, true);
    assert.equal(h.cloud.calls('registerPersonKey').length, 0);
    assert.equal(h.session.key.registered, false);
    assert.equal(h.session.lastReason, 'owner_needs_app_key');
    assert.equal(r.reason, 'owner_needs_app_key');
    assert.equal(r.message, 'Update Galvanic Sailing and open it once, then sign the connector in again.');
  } finally {
    await h.stop();
  }
});

test('SE2 user_uuid comes from issueGwJwt; createUserRecord is never called', async () => {
  const h = await harness();
  try {
    h.cloud.userUuid = '99999999-2222-3333-4444-555555555555';
    await signIn(h);
    assert.equal(h.session.userUuid, '99999999-2222-3333-4444-555555555555');
    assert.equal(h.cloud.calls('createUserRecord').length, 0);
  } finally {
    await h.stop();
  }
});

test('(F) SE3 GwJwt reused while 300 s or more from expiry, re-issued below; shared by a second Session on the dir', async () => {
  const h = await harness();
  try {
    assert.equal(TOKEN_LEAD_S, 300);
    await signIn(h);
    assert.equal(h.cloud.calls('issueGwJwt').length, 1);
    const g1 = await h.session.gate();
    assert.equal(g1.ok, true);
    assert.equal(h.cloud.calls('issueGwJwt').length, 1);
    const other = h.newSession();
    const g2 = await other.gate();
    assert.equal(g2.ok, true);
    assert.equal(h.cloud.calls('issueGwJwt').length, 1, 'the second process uses the stored GwJwt');
    if (g1.ok && g2.ok) assert.equal(g1.jwt, g2.jwt);
    h.clock.ms += (3600 - TOKEN_LEAD_S) * 1000; // exactly 300 s left: still reused
    await h.session.gate();
    assert.equal(h.cloud.calls('issueGwJwt').length, 1);
    h.clock.ms += 1000; // 299 s left
    const g3 = await h.session.gate();
    assert.equal(h.cloud.calls('issueGwJwt').length, 2);
    const g4 = await other.gate();
    assert.equal(h.cloud.calls('issueGwJwt').length, 2, 'the re-issued one is shared too');
    if (g3.ok && g4.ok) assert.equal(g3.jwt, g4.jwt);
  } finally {
    await h.stop();
  }
});

test('(F) SE4 kid_removed → withdrawn; reads answer key_withdrawn with zero relay requests; a restart is still withdrawn', async () => {
  const h = await harness();
  try {
    h.cloud.script('registerPersonKey', [KID_REMOVED]);
    await signIn(h);
    assert.equal(h.session.state, 'withdrawn');
    assert.deepEqual(await h.session.gate(), { ok: false, reason: 'key_withdrawn' });
    assert.equal(h.relay.requests.length, 0);
    const before = h.cloud.requests.length;
    const restarted = h.newSession();
    await restarted.resume();
    assert.equal(restarted.state, 'withdrawn');
    assert.deepEqual(await restarted.gate(), { ok: false, reason: 'key_withdrawn' });
    assert.equal(h.cloud.requests.length, before, 'no cloud call while withdrawn');
    assert.equal(h.relay.requests.length, 0);
  } finally {
    await h.stop();
  }
});

test('SE5 gv_sign_in while withdrawn discards key and session, runs the flow, registers a new kid', async () => {
  const h = await harness();
  try {
    h.cloud.script('registerPersonKey', [KID_REMOVED, { result: { kid: 'k2', created: true, attestation: null } }]);
    await signIn(h);
    const oldKid = h.session.key.kid;
    assert.equal(h.session.state, 'withdrawn');
    assert.deepEqual(await signIn(h), { signed_in: true });
    assert.equal(h.session.state, 'signedIn');
    assert.notEqual(h.session.key.kid, oldKid);
    assert.equal(h.session.key.registered, true);
    const pubs = h.cloud.calls('registerPersonKey').map((q) => (dataOf(q) as { pub: string }).pub);
    assert.equal(pubs.length, 2);
    assert.notEqual(pubs[0], pubs[1]);
  } finally {
    await h.stop();
  }
});

test('SE6 sign-out: key slots discarded, session rows and pointer gone, no cloud call', async () => {
  const h = await harness();
  try {
    await signIn(h);
    assert.ok((await slotsOf(h.dir, h.cloud.uid)).has('kid'));
    const n = h.cloud.requests.length;
    await h.session.signOut();
    assert.equal(h.cloud.requests.length, n);
    assert.equal(readAccountPointer(h.dir), null);
    assert.ok(!existsSync(path.join(h.dir, 'account')));
    assert.equal((await slotsOf(h.dir, h.cloud.uid)).has('kid'), false);
    const s = await SqliteSession.open(accountKeyFile(h.dir, h.cloud.uid));
    assert.deepEqual(await s.all(), {});
    s.close();
    assert.equal(h.session.state, 'signedOut');
    assert.deepEqual(await h.session.gate(), { ok: false, reason: 'not_signed_in' });
  } finally {
    await h.stop();
  }
});

test('SE7 refresh refusal at resume → signed out with that reason; key slots kept', async () => {
  const h = await harness();
  try {
    await signIn(h);
    const kid = h.session.key.kid;
    h.cloud.refreshRefusal = 'TOKEN_EXPIRED';
    const s = h.newSession();
    await s.resume();
    assert.equal(s.state, 'signedOut');
    assert.equal(s.lastReason, 'TOKEN_EXPIRED');
    assert.equal((await slotsOf(h.dir, h.cloud.uid)).get('kid'), kid);
    assert.equal(readAccountPointer(h.dir), sha256hex(h.cloud.uid), 'nothing deleted');
  } finally {
    await h.stop();
  }
});

test('SE8 cloud unreachable at resume → still signed in; registrar keptForRetry; the next tool call retries', async () => {
  let down: RegExp | null = null;
  const real = fetch;
  const h = await harness({
    deps: {
      fetch: async (input, init) => {
        if (down !== null && down.test(String(input))) throw new TypeError('fetch failed');
        return real(input, init);
      },
    },
  });
  try {
    await signIn(h);
    // Everything unreachable: still signed in, nothing decided.
    down = /./;
    const s = h.newSession();
    await s.resume();
    assert.equal(s.state, 'signedIn');
    assert.equal(s.lastReason, 'network');
    // Only registration unreachable: keptForRetry, retried at the next call.
    down = /registerPersonKey/;
    const before = h.cloud.calls('registerPersonKey').length;
    const s2 = h.newSession();
    await s2.resume();
    assert.equal(s2.state, 'signedIn');
    assert.equal(s2.lastReason, 'unreachable');
    down = null;
    const g = await s2.gate();
    assert.equal(g.ok, true);
    assert.equal(h.cloud.calls('registerPersonKey').length, before + 1);
    assert.equal(s2.key.registered, true);
    await s2.gate();
    assert.equal(h.cloud.calls('registerPersonKey').length, before + 1, 'confirmed once per load');
  } finally {
    await h.stop();
  }
});

test('SE9 another process signing out is seen at the next tool call', async () => {
  const h = await harness();
  try {
    await signIn(h);
    assert.equal((await h.session.gate()).ok, true);
    const other = h.newSession();
    await other.signOut();
    assert.deepEqual(await h.session.gate(), { ok: false, reason: 'not_signed_in' });
    assert.equal(h.session.state, 'signedOut');
  } finally {
    await h.stop();
  }
});

test('SE10 a process left withdrawn sees another process sign in again at its next tool call', async () => {
  const h = await harness();
  try {
    h.cloud.script('registerPersonKey', [KID_REMOVED, { result: { kid: 'k2', created: true, attestation: null } }]);
    await signIn(h);
    assert.equal(h.session.state, 'withdrawn');
    const other = h.newSession();
    assert.deepEqual(await signIn(h, other), { signed_in: true });
    const g = await h.session.gate();
    assert.equal(g.ok, true);
    assert.equal(h.session.state, 'signedIn');
    assert.equal(h.session.key.kid, other.key.kid);
  } finally {
    await h.stop();
  }
});

test('SE11 a withdrawn connector key stops everything even when mayRegisterKey refuses (owner with no live app key)', async () => {
  const h = await harness();
  try {
    await signIn(h);
    assert.equal(h.session.key.registered, true);
    const kid = h.session.key.kid;
    // The owner removes both the phone's key and this connector's key in the cloud.
    h.cloud.script('listMyPersonKeys', [
      {
        result: {
          keys: [
            { kid: 'app', pub: 'p', label: 'Pixel 8', created_at: 1, removed_at: 5 },
            { kid, pub: 'p', label: 'MCP connector Linux', created_at: 3, removed_at: 6 },
          ],
        },
      },
    ]);
    h.cloud.script('registerPersonKey', [KID_REMOVED]);
    const r = h.newSession();
    await r.resume();
    assert.equal(r.state, 'withdrawn');
    assert.equal(r.lastReason, 'key_withdrawn');
    assert.deepEqual(await r.gate(), { ok: false, reason: 'key_withdrawn' });
    assert.equal(h.relay.requests.length, 0);
    const before = h.cloud.requests.length;
    const again = h.newSession();
    await again.resume();
    assert.equal(again.state, 'withdrawn', 'the withdrawal is stored');
    assert.equal(h.cloud.requests.length, before, 'no cloud call while withdrawn');
  } finally {
    await h.stop();
  }
});

test('SE12 concurrent tool calls share one load and one online pass: no throw, one token refresh, one key confirmation', async () => {
  const h = await harness();
  try {
    await signIn(h);
    const failures: string[] = [];
    for (let i = 0; i < 60; i++) {
      const s = h.newSession();
      const ps: Promise<void>[] = [];
      for (let j = 0; j < 4; j++) {
        ps.push(s.localView());
        for (let k = 0; k < i % 7; k++) await Promise.resolve();
      }
      for (const r of await Promise.allSettled(ps)) if (r.status === 'rejected') failures.push(String(r.reason));
      if (s.state !== 'signedIn') failures.push(`state ${s.state}`);
    }
    assert.deepEqual(failures, []);
    // As main.ts: resume() not awaited, then parallel tool calls.
    const st = (): number => h.cloud.requests.filter((q) => q.path === '/st/token').length;
    const st0 = st();
    const keys0 = h.cloud.calls('listMyPersonKeys').length;
    const s = h.newSession();
    void s.resume();
    const gs = await Promise.all([s.gate(), s.gate(), s.gate()]);
    for (const g of gs) assert.equal(g.ok, true);
    assert.equal(st() - st0, 1, 'one ID-token refresh');
    assert.equal(h.cloud.calls('listMyPersonKeys').length - keys0, 1, 'one key confirmation');
  } finally {
    await h.stop();
  }
});

test('SE13 a transient Secure Token error (503) at resume leaves the session signed in; the next call succeeds', async () => {
  const h = await harness();
  try {
    await signIn(h);
    h.cloud.refreshRefusal = 'UNAVAILABLE';
    h.cloud.refreshRefusalStatus = 503;
    const s = h.newSession();
    await s.resume();
    assert.equal(s.state, 'signedIn');
    assert.equal(s.lastReason, 'network');
    h.cloud.refreshRefusal = null;
    const g = await s.gate();
    assert.equal(g.ok, true);
  } finally {
    await h.stop();
  }
});

test('SE14 a cloud outage is logged at its first occurrence and at recovery, not at every tool call (D14)', async () => {
  let down: RegExp | null = null;
  const real = fetch;
  const h = await harness({
    deps: {
      fetch: async (input, init) => {
        if (down !== null && down.test(String(input))) throw new TypeError('fetch failed');
        return real(input, init);
      },
    },
  });
  try {
    await signIn(h);
    down = /registerPersonKey/;
    const from = h.lines.length;
    const s = h.newSession();
    await s.resume();
    for (let i = 0; i < 3; i++) assert.equal((await s.gate()).ok, true);
    const count = (re: RegExp): number => h.lines.slice(from).filter((l) => re.test(l)).length;
    assert.equal(count(/registerPersonKey: no answer/), 1);
    assert.equal(count(/label_max_bytes not set/), 1);
    down = null;
    await s.gate();
    assert.equal(s.key.registered, true);
    assert.equal(count(/completed again/), 1, 'the recovery is logged');
    const n = h.lines.length;
    await s.gate();
    assert.equal(h.lines.length, n, 'nothing more once recovered');
  } finally {
    await h.stop();
  }
});
