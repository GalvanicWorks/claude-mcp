// The connector's desktop sign-in (Doc 0132 §4.1.2, §4.2.1 K1; W2 design
// §1.9, D6). An RFC 7636 verifier stays in this function's memory and is sent
// only to nodeSignInExchange; the browser gets the challenge alone. The wait
// polls nodeSignInExchange every signin_poll_seconds while the cloud answers
// unknown_or_used, and ends on any other answer, on success, or when the MCP
// request is cancelled. The connector has no wait limit of its own: the
// cloud ends the wait with "expired" once its lifetime param is set.
//
// Author: Piero Zucchelli

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';

import type { Endpoints } from '../endpoints.js';
import { CallableError, callableReason } from '../cloud/callable.js';
import { nodeSignInExchange } from '../cloud/functions.js';
import { FirebaseRefusal, fetchWebConfig, signInWithCustomToken } from './firebase.js';

/** galvanic functions/src/node/signin.ts:25 (RFC 7636 §4.1). */
export const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

/** 32 random bytes, base64url: 43 characters. */
export function makeVerifier(): string {
  return randomBytes(32).toString('base64url');
}

/** RFC 7636 S256, identical to galvanic functions/src/node/signin.ts:29-31. */
export function challengeOf(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function signInUrl(page: string, challenge: string): string {
  return `${page}?c=${challenge}`;
}

/** The command that opens url in the default browser; no shell, the URL one argv element. */
export function browserCommand(platform: NodeJS.Platform, url: string): { cmd: string; args: string[] } {
  if (platform === 'darwin') return { cmd: 'open', args: [url] };
  if (platform === 'win32') return { cmd: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] };
  return { cmd: 'xdg-open', args: [url] };
}

/** Opens url, detached; an error is logged, never thrown (the URL is also given to the user). */
export function openBrowser(url: string, log: (l: string) => void): void {
  const { cmd, args } = browserCommand(process.platform, url);
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', shell: false });
    child.on('error', (e) => log(`browser not opened (${cmd}): ${e.message}`));
    child.unref();
  } catch (e) {
    log(`browser not opened (${cmd}): ${String(e)}`);
  }
}

export type SignInOutcome =
  | { signedIn: true; uid: string; refreshToken: string; idToken: string; expiresIn: number; apiKey: string }
  | { signedIn: false; reason: string };

/** Resolves after ms, or at once when signal aborts. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

export interface SignInOptions {
  endpoints: Endpoints;
  pollSeconds: number;
  signal: AbortSignal;
  announce: (url: string, challenge: string) => void | Promise<void>;
  log: (l: string) => void;
  fetch?: typeof fetch;
  timeoutMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  openBrowser?: (url: string) => void;
}

export async function runSignIn(o: SignInOptions): Promise<SignInOutcome> {
  const rest = { ...(o.fetch ? { fetch: o.fetch } : {}), ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) };
  const sleep = o.sleep ?? abortableSleep;
  let apiKey: string;
  try {
    apiKey = (await fetchWebConfig(o.endpoints.webConfig, { ...rest, signal: o.signal })).apiKey;
  } catch (e) {
    if (o.signal.aborted) return { signedIn: false, reason: 'cancelled' };
    const reason = e instanceof FirebaseRefusal ? e.reason : 'network';
    o.log(`sign-in: web config not read (${reason})`);
    return { signedIn: false, reason };
  }
  const verifier = makeVerifier();
  const challenge = challengeOf(verifier);
  const url = signInUrl(o.endpoints.signinPage, challenge);
  await o.announce(url, challenge);
  (o.openBrowser ?? ((u: string) => openBrowser(u, o.log)))(url);

  let customToken: string | null = null;
  let failing = false;
  while (customToken === null) {
    if (o.signal.aborted) return { signedIn: false, reason: 'cancelled' };
    try {
      customToken = await nodeSignInExchange({ base: o.endpoints.functionsBase, ...rest }, verifier, o.signal);
      if (failing) o.log('sign-in: the cloud answers again');
      break;
    } catch (e) {
      if (o.signal.aborted) return { signedIn: false, reason: 'cancelled' };
      if (e instanceof CallableError) {
        if (failing) {
          o.log('sign-in: the cloud answers again');
          failing = false;
        }
        if (e.reason !== 'unknown_or_used') {
          const reason = callableReason(e);
          o.log(`sign-in ended: ${reason}`);
          return { signedIn: false, reason };
        }
      } else if (!failing) {
        failing = true;
        o.log(`sign-in: the cloud did not answer (${String(e)}); polling goes on`);
      }
    }
    await sleep(o.pollSeconds * 1000, o.signal);
  }
  try {
    const t = await signInWithCustomToken(o.endpoints.identityToolkit, apiKey, customToken, { ...rest, signal: o.signal });
    o.log('sign-in: signed in');
    return { signedIn: true, uid: t.uid, refreshToken: t.refreshToken, idToken: t.idToken, expiresIn: t.expiresIn, apiKey };
  } catch (e) {
    if (o.signal.aborted) return { signedIn: false, reason: 'cancelled' };
    const reason = e instanceof FirebaseRefusal ? e.reason : 'network';
    o.log(`sign-in: custom-token sign-in failed (${reason})`);
    return { signedIn: false, reason };
  }
}
