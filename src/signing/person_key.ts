// Doc 3321 §3.2: the person key, a P-256 keypair generated on this computer,
// its private key never leaving it. Port of
// galvanic/packages/gw_signed_write/lib/src/person_key.dart.
//
//   pub  = base64url of the SPKI DER (§12a S1.2)
//   kid  = base64url of SHA-256 of the SPKI DER (§12a S1.4), 43 characters
//   pop  = raw r||s over "GW-PERSON-KEY-v1\0" || user_uuid || "\0" || kid
//          (functions/src/records/personKeys.ts:26-31)
//
// Signing: @noble/curves p256 (pinned), RFC 6979 deterministic nonce, raw
// r||s, s NOT normalised to the low half (lowS: false), so the bytes equal
// OpenSSL's and pointycastle's (the vectors' generator and the Dart package).
//
// Author: Piero Zucchelli

import { createHash } from 'node:crypto';
import { p256 } from '@noble/curves/nist.js';

import { b64url } from './encoding.js';

/** functions/src/records/personKeys.ts PERSON_KEY_POP_DOMAIN. */
export const PERSON_KEY_POP_DOMAIN = 'GW-PERSON-KEY-v1\u0000';

/**
 * SPKI DER header of an uncompressed P-256 public key (id-ecPublicKey,
 * prime256v1, BIT STRING of 65 bytes): 26 bytes, then 0x04 || X || Y.
 */
export const SPKI_P256_PREFIX: Uint8Array = Uint8Array.from([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
  0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
]);

const N: bigint = p256.Point.CURVE().n;
const utf8 = new TextEncoder();

export function sha256(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(bytes).digest());
}

/** §12a S1.4: the key id of an SPKI DER. */
export function kidOf(spkiDer: Uint8Array): string {
  return b64url(sha256(spkiDer));
}

function be32(v: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let x = v;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

export class PersonKey {
  readonly spki: Uint8Array;
  readonly kid: string;
  readonly #d: bigint;

  private constructor(d: bigint, spki: Uint8Array) {
    this.#d = d;
    this.spki = spki;
    this.kid = kidOf(spki);
  }

  /** The key of private scalar d; throws RangeError outside [1, n-1]. */
  static fromD(d: bigint): PersonKey {
    if (d < 1n || d >= N) throw new RangeError('not a P-256 private scalar');
    const pub = p256.getPublicKey(be32(d), false);
    const spki = new Uint8Array(SPKI_P256_PREFIX.length + pub.length);
    spki.set(SPKI_P256_PREFIX, 0);
    spki.set(pub, SPKI_P256_PREFIX.length);
    return new PersonKey(d, spki);
  }

  /** A new key from the platform CSPRNG (noble keygen). */
  static generate(): PersonKey {
    const { secretKey } = p256.keygen();
    return PersonKey.fromD(BigInt('0x' + Buffer.from(secretKey).toString('hex')));
  }

  get pubB64url(): string {
    return b64url(this.spki);
  }

  /** The private scalar in hexadecimal, unpadded: the stored form of the key. */
  get dHex(): string {
    return this.#d.toString(16);
  }

  /** ECDSA P-256 with SHA-256, deterministic nonce (RFC 6979), raw r||s. */
  sign(message: Uint8Array): Uint8Array {
    const rs = p256.sign(message, be32(this.#d), { prehash: true, lowS: false, format: 'compact' });
    if (rs.length !== 64) throw new Error('signature is not raw r||s of 64 bytes');
    return rs;
  }

  /** The registration message (personKeys.ts:26-31). */
  popMessage(userUuid: string): Uint8Array {
    return utf8.encode(`${PERSON_KEY_POP_DOMAIN}${userUuid}\u0000${this.kid}`);
  }

  popFor(userUuid: string): Uint8Array {
    return this.sign(this.popMessage(userUuid));
  }
}
