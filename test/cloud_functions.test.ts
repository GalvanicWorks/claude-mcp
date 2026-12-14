// The callable protocol and the wrappers (W2 design §1.6, §1.7; Doc 0132
// §10.1 connector row: no X-Firebase-AppCheck).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CallableError, CLOUD_WAIT_MS, callCallable } from '../src/cloud/callable.js';
import { issueGwJwt, registerCall } from '../src/cloud/functions.js';
import { FakeCloud } from './helpers/fake_cloud.js';

test('(F) CF1 issueGwJwt: body exactly {"data":{}}, Authorization Bearer <id token>, no X-Firebase-AppCheck', async () => {
  const c = await new FakeCloud().start();
  try {
    const a = await issueGwJwt({ base: `${c.base}/fn/` }, 'ID-TOKEN');
    assert.equal(a.user_uuid, c.userUuid);
    const [r] = c.calls('issueGwJwt');
    assert.equal(r!.method, 'POST');
    assert.equal(r!.body, '{"data":{}}');
    assert.equal(r!.headers['authorization'], 'Bearer ID-TOKEN');
    assert.equal(r!.headers['content-type'], 'application/json');
    assert.equal(r!.headers['x-firebase-appcheck'], undefined);
    for (const k of Object.keys(r!.headers)) assert.ok(!k.toLowerCase().includes('appcheck'), k);
  } finally {
    await c.stop();
  }
});

test('CF2 errors: status and details.reason; a 200 without an object result; a 404 without error JSON', async () => {
  const c = await new FakeCloud().start();
  try {
    const o = { base: `${c.base}/fn/`, idToken: null };
    c.script('a', [{ error: { status: 'FAILED_PRECONDITION', message: 'x', details: { reason: 'expired' } } }]);
    await assert.rejects(callCallable('a', {}, o), (e: unknown) => {
      assert.ok(e instanceof CallableError);
      assert.equal(e.status, 'FAILED_PRECONDITION');
      assert.equal(e.reason, 'expired');
      assert.equal(e.httpStatus, 400);
      return true;
    });
    c.script('b', [{ raw: 200, body: '{"result":[1]}' }]);
    await assert.rejects(callCallable('b', {}, o), (e: unknown) => e instanceof CallableError && e.status === 'INTERNAL');
    c.script('c', [{ raw: 404, body: '<html>not found</html>' }]);
    await assert.rejects(callCallable('c', {}, o), (e: unknown) => {
      assert.ok(e instanceof CallableError);
      assert.equal(e.httpStatus, 404);
      assert.equal(e.reason, null);
      assert.equal(e.status, null);
      return true;
    });
    assert.deepEqual(await callCallable('listUserBoats', {}, o), {
      boats: [{ boat_uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', name: 'Andrew', role: 'owner', remote_access: true, stay_connected: false }],
    });
  } finally {
    await c.stop();
  }
});

test('CF3 registerCall: accepted → null; kid_removed → "kid_removed"; a network throw propagates', async () => {
  const c = await new FakeCloud().start();
  try {
    const call = registerCall({ base: `${c.base}/fn/` }, async () => 'T');
    assert.equal(await call({ pub: 'p', label: 'l', pop: 'q' }), null);
    assert.deepEqual(JSON.parse(c.calls('registerPersonKey')[0]!.body), { data: { pub: 'p', label: 'l', pop: 'q' } });
    c.script('registerPersonKey', [{ error: { status: 'FAILED_PRECONDITION', message: 'x', details: { reason: 'kid_removed' } } }]);
    assert.equal(await call({ pub: 'p', label: 'l', pop: 'q' }), 'kid_removed');
    const dead = registerCall({ base: 'http://127.0.0.1:1/fn/' }, async () => 'T');
    await assert.rejects(dead({ pub: 'p', label: 'l', pop: 'q' }), (e: unknown) => !(e instanceof CallableError));
  } finally {
    await c.stop();
  }
});

test('CF4 every callable is bounded: CLOUD_WAIT_MS is the app kCloudWaitLimit, and a silent cloud ends at the bound', async () => {
  assert.equal(CLOUD_WAIT_MS, 10_000);
  const c = await new FakeCloud().start();
  try {
    c.script('slow', ['hang']);
    const t0 = Date.now();
    await assert.rejects(callCallable('slow', {}, { base: `${c.base}/fn/`, idToken: null, timeoutMs: 150 }), (e: unknown) => {
      return (e as Error).name === 'TimeoutError';
    });
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    await c.stop();
  }
});
