// The fake cloud's K2 (WP-C4): a leaf per Node Local CA for the CSR's key,
// as galvanic functions/src/node/localCa.ts answers (first, then others).
//
// Author: Piero Zucchelli

import { NO_EXPIRY_S } from '../../src/auth/local_cert.js';
import type { Answer, FakeCloud } from './fake_cloud.js';
import { children, pemBody, readTlv } from './der_read.js';
import { type Issued, nodeLeafPem } from './mini_ca.js';

export function csrSpki(csrPem: string): Buffer {
  const [cri] = children(readTlv(pemBody(csrPem)));
  return children(cri!)[2]!.raw;
}

export function serveK2(cloud: FakeCloud, cas: Issued[], notAfter = NO_EXPIRY_S): { calls: unknown[] } {
  const calls: unknown[] = [];
  cloud.handlers.set('issueNodeLocalCertificate', (data): Answer => {
    calls.push(data);
    const d = data as { csr_pem: string };
    const spki = csrSpki(d.csr_pem);
    const leaves = cas.map((ca) => ({ certificate_pem: nodeLeafPem(ca, spki), chain_pem: ca.certPem, not_after: notAfter }));
    const [first, ...others] = leaves;
    return { result: others.length > 0 ? { ...first, others } : { ...first } };
  });
  return { calls };
}
