// Reads the vendored referee vectors (test/fixtures/signed_write_vectors.json,
// an exact copy: see test/fixtures/PROVENANCE.md).
//
// Author: Piero Zucchelli

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { PersonKey } from '../../src/signing/person_key.js';
import type { SignedWriteAuth } from '../../src/signing/format.js';

// Compiled to dist-test/test/helpers/vectors.js: the repository root is three levels up.
export const FIXTURE_URL = new URL('../../../test/fixtures/signed_write_vectors.json', import.meta.url);
export const PROVENANCE_URL = new URL('../../../test/fixtures/PROVENANCE.md', import.meta.url);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export function fixtureBytes(): Buffer {
  return readFileSync(fileURLToPath(FIXTURE_URL));
}

let cached: Json | null = null;
export function loadVectors(): Json {
  if (cached === null) cached = JSON.parse(fixtureBytes().toString('utf8'));
  return cached;
}

export function hex(b: Uint8Array): string {
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex');
}

export function unhex(h: string): Uint8Array {
  return new Uint8Array(Buffer.from(h, 'hex'));
}

/** The fixture's keys by name. */
export function keyByName(): Map<string, PersonKey> {
  const m = new Map<string, PersonKey>();
  for (const k of loadVectors().keys) m.set(k.name, PersonKey.fromD(BigInt('0x' + k.d_hex)));
  return m;
}

/** The auth of a gw_auth object as the referee wrote it. */
export function authOf(gwAuth: Json): SignedWriteAuth {
  return {
    target: gwAuth.a_target,
    boat: gwAuth.a_boat,
    kid: gwAuth.a_kid,
    counter: gwAuth.a_ctr,
    epoch: gwAuth.a_epoch,
  };
}

/** The auth of a context of the fixture, for one key and one counter. */
export function contextAuth(ctx: string, keyName: string, counter: number): SignedWriteAuth {
  const v = loadVectors();
  const c = v.contexts[ctx];
  const key = v.keys.find((k: Json) => k.name === keyName);
  return { target: c.own_serial, boat: c.record.boat_uuid, kid: key.kid, counter, epoch: c.boot_epoch };
}
