// The callables the connector uses (W2 design §1.7). createUserRecord is not
// called (design D4: K1 admits only accounts that already have a row, and
// issueGwJwt returns the user_uuid). getBoatRecord is the command tools'
// (WP-C6): the held record of the selected boat, read once per write call.
// issueNodeLocalCertificate is the local certificate's (WP-C4).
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

/**
 * galvanic functions/src/records/index.ts getBoatRecord{boat_uuid}: the boat's
 * latest record as its exact text, or null when none is issued or the value is
 * not base64url of UTF-8 (the app's recordOfB64url, gw_api_client.dart:111-118).
 * A caller that is not an active member gets permission-denied (CallableError).
 */
export async function getBoatRecord(c: CloudOptions, idToken: string, boatUuid: string): Promise<string | null> {
  const r = await callCallable('getBoatRecord', { boat_uuid: boatUuid }, { ...c, idToken });
  const b = r['record_b64url'];
  if (typeof b !== 'string' || b.length === 0 || !/^[A-Za-z0-9_-]*={0,2}$/.test(b)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(b, 'base64url'));
  } catch {
    return null;
  }
}

/** One leaf of issueNodeLocalCertificate (galvanic functions/src/node/localCa.ts IssuedLeaf). */
export interface NodeLeaf {
  certificate_pem: string;
  chain_pem: string;
  /** notAfter in epoch seconds; 253402300799 = no expiry. */
  not_after: number;
}

function nodeLeaf(v: unknown): NodeLeaf {
  const o = (v ?? {}) as Record<string, unknown>;
  if (typeof o['certificate_pem'] !== 'string' || typeof o['chain_pem'] !== 'string' || typeof o['not_after'] !== 'number') {
    throw new CallableError('INTERNAL', 200, null, null, 'issueNodeLocalCertificate: malformed leaf');
  }
  return { certificate_pem: o['certificate_pem'], chain_pem: o['chain_pem'], not_after: o['not_after'] };
}

/**
 * Doc 0132 §4.2.2 K2 issueNodeLocalCertificate{csr_pem, kid}: one leaf per
 * configured Node Local CA, the first and then `others` (localCa.ts:31-33,
 * :122-123), in that order.
 */
export async function issueNodeLocalCertificate(c: CloudOptions, idToken: string, d: { csr_pem: string; kid: string }): Promise<NodeLeaf[]> {
  const r = await callCallable('issueNodeLocalCertificate', { csr_pem: d.csr_pem, kid: d.kid }, { ...c, idToken });
  const others = Array.isArray(r['others']) ? (r['others'] as unknown[]) : [];
  return [nodeLeaf(r), ...others.map(nodeLeaf)];
}
