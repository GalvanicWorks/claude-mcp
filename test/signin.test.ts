// The desktop sign-in (Doc 0132 §4.1.2, §4.2.1 K1; W2 design §1.9, D6).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { browserCommand, challengeOf, makeVerifier, runSignIn, type SignInOptions, VERIFIER_RE } from '../src/auth/signin.js';
import { DEFAULT_SIGNIN_POLL_SECONDS } from '../src/config.js';
import { dataOf, FakeCloud } from './helpers/fake_cloud.js';

const UNKNOWN = { error: { status: 'NOT_FOUND', message: 'Unknown or already used sign-in', details: { reason: 'unknown_or_used' } }, http: 404 };
const refused = (reason: string) => ({ error: { status: 'FAILED_PRECONDITION', message: reason, details: { reason } } });

async function run(c: FakeCloud, o: Partial<SignInOptions> = {}) {
  const sleeps: number[] = [];
  const announced: string[] = [];
  const opened: string[] = [];
  const lines: string[] = [];
  const out = await runSignIn({
    endpoints: c.endpoints(),
    pollSeconds: DEFAULT_SIGNIN_POLL_SECONDS,
    signal: new AbortController().signal,
    announce: (url, ch) => {
      announced.push(url, ch);
    },
    log: (l) => lines.push(l),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    openBrowser: (u) => opened.push(u),
    ...o,
  });
  return { out, sleeps, announced, opened, lines };
}

test('SI1 challengeOf matches RFC 7636 Appendix B; makeVerifier is 43 characters of VERIFIER_RE', () => {
  assert.equal(challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  for (let i = 0; i < 50; i++) {
    const v = makeVerifier();
    assert.equal(v.length, 43);
    assert.match(v, VERIFIER_RE);
  }
});

test('(F) SI2 the URL carries the challenge only; the verifier goes to nodeSignInExchange and nowhere else', async () => {
  const c = await new FakeCloud().start();
  try {
    const r = await run(c);
    assert.equal(r.out.signedIn, true);
    const ex = c.calls('nodeSignInExchange');
    assert.equal(ex.length, 1);
    const verifier = (dataOf(ex[0]!) as { verifier: string }).verifier;
    assert.match(verifier, VERIFIER_RE);
    const challenge = challengeOf(verifier);
    assert.equal(r.opened[0], `${c.endpoints().signinPage}?c=${challenge}`);
    assert.deepEqual(r.announced, [r.opened[0], challenge]);
    for (const q of c.requests) {
      if (q.path === '/fn/nodeSignInExchange') continue;
      assert.ok(!q.body.includes(verifier) && !q.path.includes(verifier), q.path);
      assert.ok(!JSON.stringify(q.headers).includes(verifier), q.path);
    }
    for (const s of [...r.announced, ...r.opened, ...r.lines]) assert.ok(!s.includes(verifier), s);
    assert.ok(!JSON.stringify(r.out).includes(verifier));
  } finally {
    await c.stop();
  }
});

test('(F) SI3 unknown_or_used twice then the token: three exchanges, two sleeps of signin_poll_seconds (5 absent, 7 set)', async () => {
  for (const poll of [DEFAULT_SIGNIN_POLL_SECONDS, 7]) {
    const c = await new FakeCloud().start();
    try {
      c.script('nodeSignInExchange', [UNKNOWN, UNKNOWN, { result: { custom_token: 'CT' } }]);
      const r = await run(c, { pollSeconds: poll });
      assert.equal(r.out.signedIn, true);
      assert.equal(c.calls('nodeSignInExchange').length, 3);
      assert.deepEqual(r.sleeps, [poll * 1000, poll * 1000]);
      const v = c.calls('nodeSignInExchange').map((q) => (dataOf(q) as { verifier: string }).verifier);
      assert.equal(new Set(v).size, 1, 'one verifier for the whole wait');
    } finally {
      await c.stop();
    }
  }
  assert.equal(DEFAULT_SIGNIN_POLL_SECONDS, 5);
});

test('(F) SI4 each terminal answer ends the wait with its reason and no further exchange', async () => {
  const cases: [unknown, string][] = [
    [refused('expired'), 'expired'],
    [refused('no_account'), 'no_account'],
    [refused('rate_limited'), 'rate_limited'],
    [refused('bad_verifier'), 'bad_verifier'],
    [{ error: { status: 'INTERNAL', message: 'x', details: { reason: 'mint_failed' } }, http: 500 }, 'mint_failed'],
    [{ raw: 404, body: '<html>Not Found</html>' }, 'http_404'],
  ];
  for (const [answer, reason] of cases) {
    const c = await new FakeCloud().start();
    try {
      c.script('nodeSignInExchange', [UNKNOWN, answer as never, { result: { custom_token: 'CT' } }]);
      const r = await run(c);
      assert.deepEqual(r.out, { signedIn: false, reason });
      assert.equal(c.calls('nodeSignInExchange').length, 2, reason);
      assert.equal(c.requests.filter((q) => q.path.startsWith('/itk/')).length, 0);
    } finally {
      await c.stop();
    }
  }
});

test('(F) SI5 abort during a sleep → cancelled; no exchange after the abort', async () => {
  const c = await new FakeCloud().start();
  try {
    c.script('nodeSignInExchange', [UNKNOWN]);
    const ac = new AbortController();
    const r = await run(c, {
      signal: ac.signal,
      sleep: async () => {
        ac.abort();
      },
    });
    assert.deepEqual(r.out, { signedIn: false, reason: 'cancelled' });
    assert.equal(c.calls('nodeSignInExchange').length, 1);
  } finally {
    await c.stop();
  }
});

test('SI6 a network error is logged once, polling goes on, recovery is logged once', async () => {
  const c = await new FakeCloud().start();
  try {
    const real = fetch;
    let n = 0;
    const flaky: typeof fetch = async (input, init) => {
      if (String(input).includes('nodeSignInExchange') && n++ < 3) throw new TypeError('fetch failed');
      return real(input, init);
    };
    const r = await run(c, { fetch: flaky });
    assert.equal(r.out.signedIn, true);
    assert.equal(r.sleeps.length, 3);
    assert.equal(r.lines.filter((l) => l.includes('did not answer')).length, 1);
    assert.equal(r.lines.filter((l) => l.includes('answers again')).length, 1);
  } finally {
    await c.stop();
  }
});

test('SI7 web config missing → web_config_missing; no browser opened, no exchange', async () => {
  const c = await new FakeCloud().start();
  try {
    c.webConfig = { status: 404, body: 'no' };
    const r = await run(c);
    assert.deepEqual(r.out, { signedIn: false, reason: 'web_config_missing' });
    assert.deepEqual(r.opened, []);
    assert.deepEqual(r.announced, []);
    assert.equal(c.calls('nodeSignInExchange').length, 0);
  } finally {
    await c.stop();
  }
});

test('SI8 browserCommand per platform: no shell, the URL one argv element', () => {
  const url = 'https://x/mcp-signin?c=abc&d=e f;rm -rf';
  assert.deepEqual(browserCommand('linux', url), { cmd: 'xdg-open', args: [url] });
  assert.deepEqual(browserCommand('darwin', url), { cmd: 'open', args: [url] });
  assert.deepEqual(browserCommand('win32', url), { cmd: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] });
});
