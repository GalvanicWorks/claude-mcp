// WP-C4: the connector's CSR meets the cloud parser's rules
// (galvanic functions/src/node/csr.ts:21-86).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { buildCsrPem } from '../src/x509/csr.js';
import { OID, oid } from '../src/x509/der.js';
import { children, pemBody, readTlv } from './helpers/der_read.js';

const pair = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

test('CSR1 shape: one PEM block; CRI version 0, CN, the SPKI, [0]; ecdsa-with-SHA256 without parameters; signature over the CRI', () => {
  const p = pair();
  const text = buildCsrPem(p, 'kid-1');
  assert.equal((text.match(/-----BEGIN /g) ?? []).length, 1);
  assert.match(text, /^-----BEGIN CERTIFICATE REQUEST-----\n([A-Za-z0-9+/=]{1,64}\n)+-----END CERTIFICATE REQUEST-----\n$/);
  const der = pemBody(text);
  const top = readTlv(der);
  assert.equal(top.end, der.length);
  const [cri, alg, sig] = children(top);
  assert.equal(children(top).length, 3);
  const parts = children(cri!);
  assert.equal(parts.length, 4);
  assert.deepEqual(parts[0]!.raw, Buffer.from([0x02, 0x01, 0x00]));
  assert.equal(parts[1]!.tag, 0x30);
  assert.match(parts[1]!.raw.toString('latin1'), /kid-1/);
  assert.deepEqual(parts[2]!.raw, p.publicKey.export({ type: 'spki', format: 'der' }));
  assert.deepEqual(parts[3]!.raw, Buffer.from([0xa0, 0x00]));
  assert.deepEqual(alg!.raw, Buffer.concat([Buffer.from([0x30, 0x0a]), oid(OID.ecdsaWithSha256)]));
  assert.equal(sig!.tag, 0x03);
  assert.equal(sig!.content[0], 0);
  assert.ok(verify('sha256', cri!.raw, { key: p.publicKey, dsaEncoding: 'der' }, sig!.content.subarray(1)));
});

test('CSR2 strict DER: long-form lengths for a 200-byte CN; every length minimal', () => {
  const der = pemBody(buildCsrPem(pair(), 'k'.repeat(200)));
  const walk = (b: Buffer): void => {
    for (let at = 0; at < b.length; ) {
      const n = readTlv(b, at);
      const lenBytes = n.raw.length - n.content.length - 1;
      if (n.content.length < 0x80) assert.equal(lenBytes, 1);
      else assert.equal(lenBytes, 1 + Math.ceil(Math.log2(n.content.length + 1) / 8));
      if (n.tag & 0x20) walk(n.content);
      at = n.end;
    }
  };
  walk(der);
});

test('CSR3 openssl req -verify accepts it (an independent parser)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gw-csr-'));
  try {
    const f = path.join(dir, 'c.pem');
    writeFileSync(f, buildCsrPem(pair(), 'kid-2'));
    execFileSync('openssl', ['req', '-verify', '-noout', '-in', f], { stdio: 'pipe' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
