// Firebase Auth without the Firebase SDK (W2 design D3, §1.8): the web API
// key read from the hosting's init.json, as the sign-in page reads it
// (galvanic hosting/mcp-signin/app.mjs:51); custom-token sign-in and ID-token
// refresh through the public Identity Toolkit and Secure Token REST
// endpoints. No key is committed. Every request is bounded by CLOUD_WAIT_MS.
//
// Author: Piero Zucchelli

import { boundedSignal, CLOUD_WAIT_MS } from '../cloud/callable.js';

/** A refusal answered by Firebase Auth (error.message, e.g. TOKEN_EXPIRED), or web_config_missing. */
export class FirebaseRefusal extends Error {
  constructor(readonly reason: string) {
    super(`firebase refused: ${reason}`);
    this.name = 'FirebaseRefusal';
  }
}

export interface RestOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface FirebaseTokens {
  idToken: string;
  refreshToken: string;
  /** Seconds, as Firebase answers it. */
  expiresIn: number;
  uid: string;
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return JSON.parse(await res.text());
  } catch {
    return null;
  }
}

export async function fetchWebConfig(url: string, o: RestOptions = {}): Promise<{ apiKey: string }> {
  const res = await (o.fetch ?? fetch)(url, { signal: boundedSignal(o.timeoutMs ?? CLOUD_WAIT_MS, o.signal) });
  const body = await readJson(res);
  const k = body !== null && typeof body === 'object' ? (body as Record<string, unknown>)['apiKey'] : undefined;
  if (res.status !== 200 || typeof k !== 'string' || k.length === 0) throw new FirebaseRefusal('web_config_missing');
  return { apiKey: k };
}

/** The user_id of an ID token's payload, decoded, not verified (it came over TLS from Google). */
export function uidOfIdToken(idToken: string): string | null {
  const p = idToken.split('.')[1];
  if (p === undefined) return null;
  try {
    const o = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as Record<string, unknown>;
    return typeof o['user_id'] === 'string' ? o['user_id'] : null;
  } catch {
    return null;
  }
}

/** Firebase Auth's rate-limit error message: not a refusal of the token. */
const TRY_LATER = 'TOO_MANY_ATTEMPTS_TRY_LATER';

function refusalOf(body: unknown, status: number): FirebaseRefusal | Error {
  const err = body !== null && typeof body === 'object' ? (body as Record<string, unknown>)['error'] : undefined;
  if (err !== null && typeof err === 'object' && typeof (err as Record<string, unknown>)['message'] === 'string') {
    return new FirebaseRefusal((err as Record<string, unknown>)['message'] as string);
  }
  return new Error(`firebase auth: HTTP ${status}`);
}

function tokens(idToken: unknown, refreshToken: unknown, expiresIn: unknown, status: number): FirebaseTokens {
  if (typeof idToken !== 'string' || typeof refreshToken !== 'string') throw new Error(`firebase auth: HTTP ${status} without tokens`);
  const uid = uidOfIdToken(idToken);
  if (uid === null) throw new Error('firebase auth: the ID token carries no user_id');
  const n = typeof expiresIn === 'string' ? Number(expiresIn) : typeof expiresIn === 'number' ? expiresIn : NaN;
  if (!Number.isFinite(n)) throw new Error('firebase auth: no expiresIn');
  return { idToken, refreshToken, expiresIn: n, uid };
}

export async function signInWithCustomToken(
  base: string,
  apiKey: string,
  customToken: string,
  o: RestOptions = {},
): Promise<FirebaseTokens> {
  const res = await (o.fetch ?? fetch)(`${base}accounts:signInWithCustomToken?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    signal: boundedSignal(o.timeoutMs ?? CLOUD_WAIT_MS, o.signal),
  });
  const body = await readJson(res);
  if (res.status !== 200) throw refusalOf(body, res.status);
  const b = (body ?? {}) as Record<string, unknown>;
  return tokens(b['idToken'], b['refreshToken'], b['expiresIn'], res.status);
}

export async function refreshIdToken(
  base: string,
  apiKey: string,
  refreshToken: string,
  o: RestOptions = {},
): Promise<FirebaseTokens> {
  const res = await (o.fetch ?? fetch)(`${base}token?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString(),
    signal: boundedSignal(o.timeoutMs ?? CLOUD_WAIT_MS, o.signal),
  });
  const body = await readJson(res);
  if (res.status !== 200) {
    const r = refusalOf(body, res.status);
    // Only a 400 refuses the stored refresh token. 5xx, 429 and
    // TOO_MANY_ATTEMPTS_TRY_LATER are Firebase answers in the same shape that
    // refuse nothing: the session counts them as unreachable (design §1.10).
    if (r instanceof FirebaseRefusal && (res.status !== 400 || r.reason.startsWith(TRY_LATER))) {
      throw new Error(`firebase auth: HTTP ${res.status} ${r.reason}`);
    }
    throw r;
  }
  const b = (body ?? {}) as Record<string, unknown>;
  return tokens(b['id_token'], b['refresh_token'], b['expires_in'], res.status);
}
