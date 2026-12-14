// The person key against the referee vectors, the cloud's verifier and
// RFC 6979 A.2.5.
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { test } from 'node:test';
import { p256 } from '@noble/curves/nist.js';

import { b64url } from '../src/signing/encoding.js';
import { SIGNED_WRITE_DOMAIN } from '../src/signing/format.js';
import { MemoryKeySlots, PersonKeyStore } from '../src/signing/key_store.js';
import { PERSON_KEY_POP_DOMAIN, PersonKey, kidOf } from '../src/signing/person_key.js';
import { hex, keyByName, loadVectors } from './helpers/vectors.js';

const utf8 = new TextEncoder();
const N = p256.Point.CURVE().n;
const v = loadVectors();
const keys = keyByName();

function spkiKey(spki: Uint8Array) {
  return createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' });
}

test('K1 domain bytes', () => {
  assert.equal(hex(utf8.encode(SIGNED_WRITE_DOMAIN)), v.domain_hex);
  assert.equal(hex(utf8.encode(PERSON_KEY_POP_DOMAIN)), v.pop_domain_hex);
});

test('K2 every key: pub, kid, pop_message and pop byte for byte', () => {
  for (const row of v.keys) {
    const k = PersonKey.fromD(BigInt('0x' + row.d_hex));
    assert.equal(k.pubB64url, row.pub, row.name);
    assert.equal(k.kid, row.kid, row.name);
    assert.equal(k.kid.length, 43);
    assert.equal(kidOf(k.spki), row.kid);
    assert.equal(hex(k.popMessage(row.user_uuid)), row.pop_message_hex, row.name);
    assert.equal(b64url(k.popFor(row.user_uuid)), row.pop, row.name);
  }
});

test('K3 the cloud verifies the pop as it does', () => {
  for (const row of v.keys) {
    const k = keys.get(row.name)!;
    const ok = verify(
      'sha256',
      k.popMessage(row.user_uuid),
      { key: spkiKey(k.spki), dsaEncoding: 'ieee-p1363' },
      k.popFor(row.user_uuid),
    );
    assert.ok(ok, row.name);
  }
});

test('K4 SPKI re-exports canonically', () => {
  for (const k of [...keys.values(), PersonKey.generate()]) {
    const der = spkiKey(k.spki).export({ type: 'spki', format: 'der' });
    assert.equal(hex(new Uint8Array(der)), hex(k.spki));
  }
});

test('K5 RFC 6979 A.2.5, SHA-256, message "sample"', () => {
  // RFC 6979 §A.2.5, NIST P-256: private key x, and r, s "With SHA-256, message = sample".
  const x = BigInt('0xC9AFA9D845BA75166B5C215767B1D6934E50C3DB36E89B127B8A622B120F6721');
  const r = 'EFD48B2AACB6A8FD1140DD9CD45E81D69D2C877B56AAF991C34D0EA84EAF3716';
  const s = 'F7CB1C942D657C41D436C7A1B6E29F65F3E900DBB9AFF4064DC4AB2F843ACDA8';
  const owner = v.keys.find((k: { name: string }) => k.name === 'owner');
  assert.equal(BigInt('0x' + owner.d_hex), x, "the fixture's owner key is RFC 6979 A.2.5's");
  assert.ok(BigInt('0x' + s) > N / 2n, 's is in the high half: lowS must be off');
  const rs = PersonKey.fromD(x).sign(utf8.encode('sample'));
  assert.equal(hex(rs), (r + s).toLowerCase());
});

test('K6 fromD refuses 0 and n, accepts 1 and n-1', () => {
  assert.throws(() => PersonKey.fromD(0n), RangeError);
  assert.throws(() => PersonKey.fromD(N), RangeError);
  assert.equal(PersonKey.fromD(1n).kid.length, 43);
  assert.equal(PersonKey.fromD(N - 1n).kid.length, 43);
});

test('K7 generate gives distinct keys whose kid is 43 characters', () => {
  const kids = new Set<string>();
  for (let i = 0; i < 8; i++) {
    const k = PersonKey.generate();
    assert.equal(k.kid.length, 43);
    kids.add(k.kid);
  }
  assert.equal(kids.size, 8);
});

test('K8 dHex is unpadded and round-trips', async () => {
  assert.equal(PersonKey.fromD(1n).dHex, '1');
  for (const k of keys.values()) assert.equal(PersonKey.fromD(BigInt('0x' + k.dHex)).kid, k.kid);
  // The store reads a 64-character padded d_hex to the same kid.
  const padded = '0'.repeat(63) + '1';
  const slots = new MemoryKeySlots();
  slots.values.set('galvanic_mcp_person_key_d_u', padded);
  const s = new PersonKeyStore({ slots, prefix: PersonKeyStore.mcpPrefix });
  assert.equal((await s.existingKey('u'))!.kid, PersonKey.fromD(1n).kid);
});
