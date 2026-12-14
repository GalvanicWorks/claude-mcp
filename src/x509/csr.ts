// The connector's CSR for its local certificate (Doc 0132 §4.1.2 step 6,
// §4.2.2): PKCS#10 over P-256, signed ecdsa-with-SHA256. It meets the cloud
// parser's rules (galvanic functions/src/node/csr.ts:21-86: one PEM block,
// strict DER, CRI version 0, a SEQUENCE subject, the SPKI, [0] attributes,
// the algorithm without parameters, the signature over the exact CRI). The
// subject is CN = the kid; the cloud ignores it (csr.ts:2-4).
//
// Author: Piero Zucchelli

import { type KeyObject, sign } from 'node:crypto';

import { bitString, ctx, int, OID, oid, pem, seq, set, utf8 } from './der.js';

export function csrDer(pair: { privateKey: KeyObject; publicKey: KeyObject }, cn: string): Buffer {
  const spki = pair.publicKey.export({ type: 'spki', format: 'der' });
  const subject = seq(set(seq(oid(OID.commonName), utf8(cn))));
  const cri = seq(int(0), subject, spki, ctx(0, true, Buffer.alloc(0)));
  const sig = sign('sha256', cri, { key: pair.privateKey, dsaEncoding: 'der' });
  return seq(cri, seq(oid(OID.ecdsaWithSha256)), bitString(sig));
}

export function buildCsrPem(pair: { privateKey: KeyObject; publicKey: KeyObject }, cn: string): string {
  return pem('CERTIFICATE REQUEST', csrDer(pair, cn));
}
