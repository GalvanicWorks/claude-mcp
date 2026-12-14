// Doc 3321 §12a S2.6: the signed write, format v1 (design Q1). Port of
// galvanic/packages/gw_signed_write/lib/src/format.dart.
//
// gw_auth members, in this fixed order: a_target, a_boat, a_kid, a_ctr,
// a_epoch; REST adds a_body last. sig is raw r||s, 64 bytes, 86 characters of
// unpadded base64url, and is the last member.
//
// MQTT: the payload is the body's compact JSON object with its final '}'
// removed, then ,"gw_auth":{...},"sig":"..."}; the body {} becomes
// {"gw_auth":{...},"sig":"..."}. Signed bytes = domain || topic || 0x00 ||
// the payload bytes before ,"sig":" (firmware lib/authz/shadow.cpp:414-457
// `parse_envelope`, :459-465 `signed_write_message`).
//
// REST: header X-GW-Auth = {"gw_auth":{the five,"a_body":b64url(SHA-256(the
// exact body bytes))},"sig":"..."}. Signed bytes = domain || METHOD || ' ' ||
// the Voice-side path, then '?' and the query only when one is present ||
// 0x00 || the value's bytes before ,"sig":".
//
// Member values are escaped with JSON.stringify, one string at a time. The
// Voice JSON-decodes every gw_auth member and compares the decoded strings
// (shadow.cpp:429-443, :715-722) while the signature covers the bytes as sent
// (:459-465), so any valid JSON escaping verifies.
//
// Author: Piero Zucchelli

import { b64url } from './encoding.js';
import { PersonKey, sha256 } from './person_key.js';

/** galvanicvoice-firmware include/galvanicvoice/authz/record.h:48. */
export const SIGNED_WRITE_DOMAIN = 'GW-SIGNED-WRITE-v1\u0000';

/** §12a S2.6; matched ignoring case by the Voice. */
export const AUTH_HEADER = 'X-GW-Auth';

/** §12a S2.6: a_ctr is a JSON integer from 1 to 2^53-1. */
export const MAX_COUNTER = Number.MAX_SAFE_INTEGER;

/** The five gw_auth members (§12a S2.6). */
export interface SignedWriteAuth {
  /** a_target as sent; senders pass canonicalSerial(target) (Q1). */
  target: string;
  /** a_boat: the held record's boat_uuid. */
  boat: string;
  kid: string;
  /** a_ctr, 1 to MAX_COUNTER. */
  counter: number;
  /** a_epoch: the target's /status boot_epoch, verbatim. */
  epoch: string;
}

/** The auth, checked: throws RangeError unless counter is an integer in 1 .. 2^53-1. */
export function signedWriteAuth(a: SignedWriteAuth): SignedWriteAuth {
  if (!Number.isSafeInteger(a.counter) || a.counter < 1) {
    throw new RangeError(`counter ${a.counter} outside 1 .. 2^53-1 (S2.6)`);
  }
  return { target: a.target, boat: a.boat, kid: a.kid, counter: a.counter, epoch: a.epoch };
}

/** The members, built by hand so the order is fixed; each string escaped by JSON.stringify. */
export function authMembers(a: SignedWriteAuth): string {
  const c = signedWriteAuth(a);
  return (
    `"a_target":${JSON.stringify(c.target)},` +
    `"a_boat":${JSON.stringify(c.boat)},` +
    `"a_kid":${JSON.stringify(c.kid)},` +
    `"a_ctr":${c.counter},` +
    `"a_epoch":${JSON.stringify(c.epoch)}`
  );
}

/** A write before its signature: the bytes sent before ,"sig":" and the bytes the key signs. */
export class UnsignedWrite {
  constructor(
    readonly prefix: string,
    readonly message: Uint8Array,
  ) {}

  /** The payload (MQTT) or header value (REST) carrying rs. */
  withSignature(rs: Uint8Array): string {
    if (rs.length !== 64) throw new RangeError('signature must be raw r||s, 64 bytes');
    return `${this.prefix},"sig":"${b64url(rs)}"}`;
  }

  signWith(key: PersonKey): string {
    return this.withSignature(key.sign(this.message));
  }
}

const utf8 = new TextEncoder();

function message(channel: string, prefix: string): Uint8Array {
  const d = utf8.encode(SIGNED_WRITE_DOMAIN);
  const c = utf8.encode(channel);
  const p = utf8.encode(prefix);
  const out = new Uint8Array(d.length + c.length + 1 + p.length);
  out.set(d, 0);
  out.set(c, d.length);
  out[d.length + c.length] = 0;
  out.set(p, d.length + c.length + 1);
  return out;
}

/**
 * Whether body may carry the envelope: a JSON object, written from its first
 * to its last byte as '{' ... '}', with no top-level gw_auth or sig (Q1).
 */
export function isSignableBody(body: string): boolean {
  if (body.length < 2 || !body.startsWith('{') || !body.endsWith('}')) return false;
  let j: unknown;
  try {
    j = JSON.parse(body);
  } catch {
    return false;
  }
  if (j === null || typeof j !== 'object' || Array.isArray(j)) return false;
  const o = j as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(o, 'gw_auth') || Object.prototype.hasOwnProperty.call(o, 'sig')) {
    return false;
  }
  // An empty object is signed only as written '{}' (the builder joins with no comma there).
  return Object.keys(o).length > 0 || body === '{}';
}

/** The MQTT write on topic, or null when body is not signable (Q1). */
export function mqttUnsigned(a: { topic: string; body: string; auth: SignedWriteAuth }): UnsignedWrite | null {
  const members = authMembers(a.auth);
  if (!isSignableBody(a.body)) return null;
  const head = a.body.substring(0, a.body.length - 1);
  const prefix = `${head}${a.body === '{}' ? '' : ','}"gw_auth":{${members}}`;
  return new UnsignedWrite(prefix, message(a.topic, prefix));
}

/**
 * Doc 3321 Q1 path rule: a REST path is signed only when every byte is in
 * [A-Za-z0-9-._~] or is '/'.
 */
export function restPathSignable(path: string): boolean {
  for (const b of utf8.encode(path)) {
    const ok =
      (b >= 0x30 && b <= 0x39) ||
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      b === 0x2d ||
      b === 0x2e ||
      b === 0x5f ||
      b === 0x7e ||
      b === 0x2f;
    if (!ok) return false;
  }
  return true;
}

/**
 * The X-GW-Auth value of a REST write, or null when path fails the path rule
 * (the write is then sent unsigned). path is the Voice-side path
 * (/api/v1/...), never the relay's /device/<id>/... (Q1). query is signed
 * after '?' when it is non-empty.
 */
export function restUnsigned(a: {
  method: string;
  path: string;
  query?: string | null;
  body: Uint8Array;
  auth: SignedWriteAuth;
}): UnsignedWrite | null {
  const members = authMembers(a.auth);
  if (!restPathSignable(a.path)) return null;
  const prefix = `{"gw_auth":{${members},"a_body":"${b64url(sha256(a.body))}"}`;
  const q = a.query ? `?${a.query}` : '';
  return new UnsignedWrite(prefix, message(`${a.method.toUpperCase()} ${a.path}${q}`, prefix));
}
