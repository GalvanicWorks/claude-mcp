// The session state machine (W2 design §1.10, D7-D9, as amended: label
// "MCP connector" + OS name, mayRegisterKey).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { uidOfIdToken } from '../src/auth/firebase.js';
import { accountKeyFile, readAccountPointer, sha256hex } from '../src/auth/paths.js';
import { KEY_APP_NAME, mayRegisterKey, TOKEN_LEAD_S } from '../src/auth/session.js';
import { SqliteKeySlots, SqliteSession } from '../src/auth/store.js';
import { CLOUD_WAIT_MS } from '../src/cloud/callable.js';
import { PersonKeyStore } from '../src/signing/key_store.js';
import { dataOf } from './helpers/fake_cloud.js';
import { BOAT, harness, type Harness, signIn } from './helpers/harness.js';

const KID_REMOVED = { error: { status: 'FAILED_PRECONDITION', message: 'removed', details: { reason: 'kid_removed' } } };

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** The user_id of the bearer ID token a request carries (the fake's ID tokens carry it), or null. */
function bearerUid(init?: RequestInit): string | null {
  const a = new Headers(init?.headers).get('authorization');
  return a === null ? null : uidOfIdToken(a.replace(/^Bearer /, ''));
}

/** Resolves once the log has text in a line from index from on; throws after CLOUD_WAIT_MS. */
async function untilLine(h: Harness, from: number, text: string): Promise<void> {
  const end = Date.now() + CLOUD_WAIT_MS;
  while (!h.lines.slice(from).includes(text)) {
    if (Date.now() > end) throw new Error(`no log line "${text}"`);
    await new Promise(setImmediate);
  }
}

/** The second account of the race tests (SE2's user_uuid). */
function toSecondAccount(h: Harness): void {
  h.cloud.uid = 'uid-2';
  h.cloud.userUuid = '99999999-2222-3333-4444-555555555555';
}

interface Held {
  /** Resolves when the held request (or response) reached the wrapper. */
  seen: Promise<void>;
  release(): void;
}

/**
 * A fetch wrapper for the race tests: holds the next request (before the
 * real fetch) or response (after it) whose URL matches, runs an optional
 * wait before chosen requests, and records every callable in send order
 * with the uid of its bearer token.
 */
function gatedFetch(): {
  fetch: typeof fetch;
  hold(re: RegExp, at: 'request' | 'response'): Held;
  waitBefore: ((url: string, init?: RequestInit) => Promise<void> | null) | null;
  sent: { name: string; uid: string | null }[];
} {
  const real = fetch;
  const holds: { re: RegExp; at: 'request' | 'response'; seen: () => void; gate: Promise<void> }[] = [];
  const take = (url: string, at: 'request' | 'response'): { seen: () => void; gate: Promise<void> } | undefined => {
    const i = holds.findIndex((x) => x.at === at && x.re.test(url));
    return i < 0 ? undefined : holds.splice(i, 1)[0];
  };
  const g = {
    sent: [] as { name: string; uid: string | null }[],
    waitBefore: null as ((url: string, init?: RequestInit) => Promise<void> | null) | null,
    hold(re: RegExp, at: 'request' | 'response'): Held {
      const seen = deferred();
      const gate = deferred();
      holds.push({ re, at, seen: () => seen.resolve(), gate: gate.promise });
      return { seen: seen.promise, release: () => gate.resolve() };
    },
    fetch: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const fn = url.indexOf('/fn/');
      if (fn >= 0) g.sent.push({ name: url.slice(fn + 4), uid: bearerUid(init) });
      const before = take(url, 'request');
      if (before !== undefined) {
        before.seen();
        await before.gate;
      }
      const w = g.waitBefore?.(url, init);
      if (w) await w;
      const res = await real(input, init);
      const after = take(url, 'response');
      if (after !== undefined) {
        after.seen();
        await after.gate;
      }
      return res;
    }) as typeof fetch,
  };
  return g;
}

async function rowsOf(dir: string, uid: string): Promise<Partial<Record<string, string>>> {
  const s = await SqliteSession.open(accountKeyFile(dir, uid));
  const rows = await s.all();
  s.close();
  return rows;
}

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

test('SE12 concurrent tool calls share one load and one online pass: no throw, one token refresh, one key confirmation, one registration attempt', async () => {
  let down: RegExp | null = null;
  let registerAttempts = 0;
  const real = fetch;
  const h = await harness({
    deps: {
      fetch: async (input, init) => {
        if (/registerPersonKey/.test(String(input))) registerAttempts++;
        if (down !== null && down.test(String(input))) throw new TypeError('fetch failed');
        return real(input, init);
      },
    },
  });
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
    // Parallel tool calls with no resume(), registration unreachable (keptForRetry:
    // every pass not shared would confirm the key again).
    down = /registerPersonKey/;
    const st = (): number => h.cloud.requests.filter((q) => q.path === '/st/token').length;
    const st0 = st();
    const keys0 = h.cloud.calls('listMyPersonKeys').length;
    const reg0 = registerAttempts;
    const s = h.newSession();
    const gs = await Promise.all([s.gate(), s.gate(), s.gate()]);
    for (const g of gs) assert.equal(g.ok, true);
    assert.equal(st() - st0, 1, 'one ID-token refresh');
    assert.equal(h.cloud.calls('listMyPersonKeys').length - keys0, 1, 'one key confirmation');
    assert.equal(registerAttempts - reg0, 1, 'one registration attempt');
    // As main.ts: resume() not awaited, then parallel tool calls.
    const st1 = st();
    const s2 = h.newSession();
    void s2.resume();
    for (const g of await Promise.all([s2.gate(), s2.gate(), s2.gate()])) assert.equal(g.ok, true);
    assert.equal(st() - st1, 1, 'one ID-token refresh after a resume not awaited');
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

test('SE15 tool calls during the browser wait of a sign-in answer for the account signed in', { timeout: CLOUD_WAIT_MS }, async () => {
  const g = gatedFetch();
  const h = await harness({ deps: { fetch: g.fetch } });
  try {
    await signIn(h);
    const exchange = g.hold(/nodeSignInExchange/, 'request');
    const p = signIn(h);
    await exchange.seen;
    const n = h.cloud.requests.length;
    const gate = await h.session.gate();
    await h.session.localView();
    assert.equal(gate.ok, true);
    if (gate.ok) assert.equal(gate.boat, BOAT);
    assert.equal(h.session.userUuid, '11111111-2222-3333-4444-555555555555');
    assert.equal(h.session.state, 'signedIn');
    assert.equal(h.cloud.requests.length, n, 'no cloud request during the wait');
    toSecondAccount(h);
    exchange.release();
    assert.deepEqual(await p, { signed_in: true });
    assert.equal(readAccountPointer(h.dir), sha256hex('uid-2'));
    assert.equal(h.session.userUuid, '99999999-2222-3333-4444-555555555555');
  } finally {
    await h.stop();
  }
});

test('SE16 a tool call during the switch of a sign-in waits for it: one online pass, the boat chosen', async () => {
  const g = gatedFetch();
  const h = await harness({ deps: { fetch: g.fetch } });
  try {
    const jwt = g.hold(/issueGwJwt/, 'request');
    const p = signIn(h);
    await jwt.seen;
    const gate = h.session.gate();
    jwt.release();
    const [answer, r] = await Promise.all([p, gate]);
    assert.deepEqual(answer, { signed_in: true });
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.boat, BOAT);
    assert.deepEqual(h.cloud.callableNames(), ['nodeSignInExchange', 'issueGwJwt', 'listUserBoats', 'listMyPersonKeys', 'registerPersonKey', 'issueNodeLocalCertificate']);
  } finally {
    await h.stop();
  }
});

test('SE17 switching to a second account while an online pass of the first is in flight: the first writes nothing into the second', { timeout: CLOUD_WAIT_MS }, async () => {
  const g = gatedFetch();
  const h = await harness({ deps: { fetch: g.fetch } });
  try {
    await signIn(h);
    const t = h.newSession();
    const exchange = g.hold(/nodeSignInExchange/, 'request');
    const p = signIn(h, t);
    await exchange.seen;
    const token = g.hold(/\/st\/token/, 'response');
    const gOld = t.gateSession();
    const oldSettled = gOld.then(
      () => undefined,
      () => undefined,
    );
    await token.seen;
    // The second account's GwJwt request waits until the first account's pass settled.
    g.waitBefore = (url, init) => (/issueGwJwt/.test(url) && bearerUid(init) === 'uid-2' ? oldSettled : null);
    const from = h.lines.length;
    toSecondAccount(h);
    exchange.release();
    await untilLine(h, from, 'sign-in: signed in');
    await new Promise(setImmediate);
    token.release();
    const [answer] = await Promise.all([p, gOld]);
    // (a) no request with the first account's token after the first with the second's.
    const firstB = g.sent.findIndex((x) => x.uid === 'uid-2');
    assert.ok(firstB >= 0);
    assert.deepEqual(g.sent.slice(firstB).filter((x) => x.uid === 'uid-1'), []);
    // (b)
    assert.deepEqual(answer, { signed_in: true });
    assert.equal(t.state, 'signedIn');
    assert.equal(t.userUuid, '99999999-2222-3333-4444-555555555555');
    assert.equal(readAccountPointer(h.dir), sha256hex('uid-2'));
    // (c)
    const b = await rowsOf(h.dir, 'uid-2');
    assert.equal(b.firebase_uid, 'uid-2');
    assert.equal(b.refresh_token, 'refresh-2');
    const a = await rowsOf(h.dir, 'uid-1');
    assert.equal(a.firebase_uid, 'uid-1');
    assert.equal(a.refresh_token, 'refresh-1');
    // (d) no reload, no second online pass.
    const n = h.cloud.requests.length;
    assert.deepEqual(await t.gateSession(), { ok: true });
    assert.equal(h.cloud.requests.length, n);
  } finally {
    await h.stop();
  }
});

test('SE18 sign-out during an online pass: signed out, nothing left, no Firebase refusal logged', async () => {
  const g = gatedFetch();
  const h = await harness({ deps: { fetch: g.fetch } });
  try {
    await signIn(h);
    const t = h.newSession();
    const token = g.hold(/\/st\/token/, 'response');
    const gs = t.gateSession();
    await token.seen;
    const from = h.lines.length;
    const so = t.signOut();
    // A tool call arriving while the sign-out is queued runs after it, never inside it.
    const g2 = t.gateSession();
    await new Promise(setImmediate);
    token.release();
    const [, , r2] = await Promise.all([gs, so, g2]);
    assert.deepEqual(r2, { ok: false, reason: 'not_signed_in' });
    assert.equal(t.state, 'signedOut');
    assert.equal(t.lastReason, null);
    assert.deepEqual(h.lines.slice(from).filter((l) => /Firebase refused/.test(l)), []);
    assert.equal(readAccountPointer(h.dir), null);
    assert.deepEqual(await rowsOf(h.dir, h.cloud.uid), {});
    assert.equal((await slotsOf(h.dir, h.cloud.uid)).has('kid'), false);
    const n = h.cloud.requests.length;
    assert.deepEqual(await t.gate(), { ok: false, reason: 'not_signed_in' });
    assert.equal(h.cloud.requests.length, n);
  } finally {
    await h.stop();
  }
});

test('SE19 a GwJwt issued for one account while another signs in is never written into the new account\'s file', async () => {
  const g = gatedFetch();
  const h = await harness({ deps: { fetch: g.fetch } });
  try {
    await signIn(h);
    // Both tokens 299 s from expiry: the gate's own gwJwt() issues a new GwJwt, outside any turn.
    h.clock.ms += (3600 - TOKEN_LEAD_S + 1) * 1000;
    const jwt = g.hold(/issueGwJwt/, 'response');
    const gate = h.session.gate();
    await jwt.seen;
    toSecondAccount(h);
    assert.deepEqual(await signIn(h), { signed_in: true });
    jwt.release();
    const r = await gate;
    const b = await rowsOf(h.dir, 'uid-2');
    assert.equal(b.user_uuid, '99999999-2222-3333-4444-555555555555');
    const sub = (JSON.parse(Buffer.from(b.gwjwt!.split('.')[1]!, 'base64url').toString('utf8')) as { sub: string }).sub;
    assert.equal(sub, '99999999-2222-3333-4444-555555555555');
    assert.equal(h.session.userUuid, '99999999-2222-3333-4444-555555555555');
    // The call that began on the first account fails, as a closed handle does.
    assert.deepEqual(r, { ok: false, reason: 'network' });
  } finally {
    await h.stop();
  }
});

test('SE20 an ID token refreshed for one account while another signs in is never taken into the new account\'s state', async () => {
  const g = gatedFetch();
  const h = await harness({ deps: { fetch: g.fetch } });
  try {
    await signIn(h);
    // ID token and GwJwt 299 s from expiry: the gate's own gwJwt() refreshes the ID token, outside any turn.
    h.clock.ms += (3600 - TOKEN_LEAD_S + 1) * 1000;
    const token = g.hold(/\/st\/token/, 'response');
    const gate = h.session.gate();
    await token.seen;
    toSecondAccount(h);
    assert.deepEqual(await signIn(h), { signed_in: true });
    const after = g.sent.length;
    token.release();
    const r = await gate;
    // The call that began on the first account fails, as a closed handle does.
    assert.deepEqual(r, { ok: false, reason: 'network' });
    assert.equal(uidOfIdToken(await h.session.idToken()), 'uid-2');
    assert.deepEqual(g.sent.slice(after).filter((x) => x.uid !== 'uid-2'), []);
    // No reload from a wrong loaded refresh token, no second online pass.
    const n = h.cloud.requests.length;
    assert.deepEqual(await h.session.gateSession(), { ok: true });
    assert.equal(h.cloud.requests.length, n);
    const b = await rowsOf(h.dir, 'uid-2');
    assert.equal(b.refresh_token, 'refresh-2');
    assert.equal(h.session.userUuid, '99999999-2222-3333-4444-555555555555');
  } finally {
    await h.stop();
  }
});
