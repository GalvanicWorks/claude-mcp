// Firebase Auth over REST (W2 design §1.8).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FirebaseRefusal, fetchWebConfig, refreshIdToken, signInWithCustomToken } from '../src/auth/firebase.js';
import { FakeCloud } from './helpers/fake_cloud.js';

test('FB1 web config without apiKey, or not 200 → web_config_missing', async () => {
  const c = await new FakeCloud().start();
  try {
    const e = c.endpoints();
    assert.deepEqual(await fetchWebConfig(e.webConfig), { apiKey: 'test-api-key' });
    c.webConfig = { status: 200, body: { projectId: 'p' } };
    await assert.rejects(fetchWebConfig(e.webConfig), (x: unknown) => x instanceof FirebaseRefusal && x.reason === 'web_config_missing');
    c.webConfig = { status: 404, body: { apiKey: 'k' } };
    await assert.rejects(fetchWebConfig(e.webConfig), (x: unknown) => x instanceof FirebaseRefusal && x.reason === 'web_config_missing');
  } finally {
    await c.stop();
  }
});

test('FB2 custom-token sign-in: the uid is the ID token user_id; the key is in the query, the token in the body', async () => {
  const c = await new FakeCloud().start();
  try {
    c.uid = 'uid-xyz';
    const t = await signInWithCustomToken(c.endpoints().identityToolkit, 'K', 'CT');
    assert.equal(t.uid, 'uid-xyz');
    assert.equal(t.refreshToken, 'refresh-1');
    assert.equal(t.expiresIn, 3600);
    const r = c.requests.find((q) => q.path === '/itk/accounts:signInWithCustomToken')!;
    assert.deepEqual(JSON.parse(r.body), { token: 'CT', returnSecureToken: true });
  } finally {
    await c.stop();
  }
});

test('FB3 refresh refusal TOKEN_EXPIRED → FirebaseRefusal("TOKEN_EXPIRED"); success gives a new ID token', async () => {
  const c = await new FakeCloud().start();
  try {
    const base = c.endpoints().secureToken;
    const ok = await refreshIdToken(base, 'K', 'R');
    assert.equal(ok.uid, c.uid);
    const r = c.requests.find((q) => q.path === '/st/token')!;
    assert.equal(r.body, 'grant_type=refresh_token&refresh_token=R');
    c.refreshRefusal = 'TOKEN_EXPIRED';
    await assert.rejects(refreshIdToken(base, 'K', 'R'), (e: unknown) => e instanceof FirebaseRefusal && e.reason === 'TOKEN_EXPIRED');
  } finally {
    await c.stop();
  }
});

test('FB4 Secure Token 5xx, 429 and 400 TOO_MANY_ATTEMPTS_TRY_LATER are not a refusal (unreachable); a 400 refusal is', async () => {
  const c = await new FakeCloud().start();
  try {
    const base = c.endpoints().secureToken;
    const notRefusal = (e: unknown): boolean => e instanceof Error && !(e instanceof FirebaseRefusal);
    for (const [status, message] of [
      [503, 'UNAVAILABLE'],
      [500, 'INTERNAL'],
      [429, 'TOO_MANY_ATTEMPTS_TRY_LATER'],
      [400, 'TOO_MANY_ATTEMPTS_TRY_LATER'],
    ] as const) {
      c.refreshRefusal = message;
      c.refreshRefusalStatus = status;
      await assert.rejects(refreshIdToken(base, 'K', 'R'), notRefusal, `${status} ${message}`);
    }
    c.refreshRefusal = 'INVALID_REFRESH_TOKEN';
    c.refreshRefusalStatus = 400;
    await assert.rejects(refreshIdToken(base, 'K', 'R'), (e: unknown) => e instanceof FirebaseRefusal && e.reason === 'INVALID_REFRESH_TOKEN');
  } finally {
    await c.stop();
  }
});
