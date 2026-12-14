// The callables the connector uses (W2 design §1.7). createUserRecord is not
// called (design D4: K1 admits only accounts that already have a row, and
// issueGwJwt returns the user_uuid). The local certificate is C4's.
//
// Author: Piero Zucchelli

import type { RegisterCall, RemoveCall } from '../signing/registrar.js';
import { CallableError, callCallable } from './callable.js';

export interface CloudOptions {
  base: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** galvanic functions/src/node/signin.ts nodeSignInExchangeCore: unauthenticated. */
export async function nodeSignInExchange(c: CloudOptions, verifier: string, signal?: AbortSignal): Promise<string> {
  const r = await callCallable('nodeSignInExchange', { verifier }, { ...c, idToken: null, ...(signal ? { signal } : {}) });
  const t = r['custom_token'];
  if (typeof t !== 'string' || t.length === 0) throw new CallableError('INTERNAL', 200, null, null, 'no custom_token');
  return t;
}

export interface GwJwtAnswer {
  token: string;
  expires_at: number;
  user_uuid: string;
  boats: string[];
  boats_ro: string[];
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/** galvanic functions/src/index.ts issueGwJwt: data is exactly {} (Doc 0132 §4.2.4 "no input"). */
export async function issueGwJwt(c: CloudOptions, idToken: string): Promise<GwJwtAnswer> {
  const r = await callCallable('issueGwJwt', {}, { ...c, idToken });
  const token = r['token'];
  const exp = r['expires_at'];
  const uu = r['user_uuid'];
  if (typeof token !== 'string' || typeof exp !== 'number' || typeof uu !== 'string') {
    throw new CallableError('INTERNAL', 200, null, null, 'issueGwJwt: unexpected answer');
  }
  return { token, expires_at: exp, user_uuid: uu, boats: strings(r['boats']), boats_ro: strings(r['boats_ro']) };
}

export interface BoatEntry {
  boat_uuid: string;
  name: string | null;
  role: string | null;
  remote_access: boolean | null;
  stay_connected: boolean | null;
  via_hat?: boolean;
}

/** galvanic functions/src/index.ts listUserBoats. */
export async function listUserBoats(c: CloudOptions, idToken: string): Promise<BoatEntry[]> {
  const r = await callCallable('listUserBoats', {}, { ...c, idToken });
  const boats = Array.isArray(r['boats']) ? r['boats'] : [];
  const out: BoatEntry[] = [];
  for (const b of boats) {
    if (b === null || typeof b !== 'object') continue;
    const o = b as Record<string, unknown>;
    if (typeof o['boat_uuid'] !== 'string') continue;
    const e: BoatEntry = {
      boat_uuid: o['boat_uuid'],
      name: typeof o['name'] === 'string' ? o['name'] : null,
      role: typeof o['role'] === 'string' ? o['role'] : null,
      remote_access: typeof o['remote_access'] === 'boolean' ? o['remote_access'] : null,
      stay_connected: typeof o['stay_connected'] === 'boolean' ? o['stay_connected'] : null,
    };
    if (typeof o['via_hat'] === 'boolean') e.via_hat = o['via_hat'];
    out.push(e);
  }
  return out;
}

/** One of the caller's person keys, removed ones included (galvanic functions/src/records/personKeys.ts listMyPersonKeysCore). */
export interface MyPersonKey {
  kid: string;
  label: string;
  removed_at: number | null;
}

/** galvanic functions/src/records/index.ts listMyPersonKeys: the signed-in account's own keys. */
export async function listMyPersonKeys(c: CloudOptions, idToken: string): Promise<MyPersonKey[]> {
  const r = await callCallable('listMyPersonKeys', {}, { ...c, idToken });
  const keys = Array.isArray(r['keys']) ? r['keys'] : [];
  const out: MyPersonKey[] = [];
  for (const k of keys) {
    if (k === null || typeof k !== 'object') continue;
    const o = k as Record<string, unknown>;
    if (typeof o['kid'] !== 'string') continue;
    out.push({
      kid: o['kid'],
      label: typeof o['label'] === 'string' ? o['label'] : '',
      removed_at: typeof o['removed_at'] === 'number' ? o['removed_at'] : null,
    });
  }
  return out;
}

/** registerPersonKey{pub,label,pop}: accepted → null; a refusal with a reason → that reason; any other throw propagates (unreachable). */
export function registerCall(c: CloudOptions, idToken: () => Promise<string>): RegisterCall {
  return async (a) => {
    try {
      await callCallable('registerPersonKey', { pub: a.pub, label: a.label, pop: a.pop }, { ...c, idToken: await idToken() });
      return null;
    } catch (e) {
      if (e instanceof CallableError && e.reason !== null) return e.reason;
      throw e;
    }
  };
}

/** removePersonKey{kid}. */
export function removeCall(c: CloudOptions, idToken: () => Promise<string>): RemoveCall {
  return async (kid) => {
    await callCallable('removePersonKey', { kid }, { ...c, idToken: await idToken() });
  };
}
