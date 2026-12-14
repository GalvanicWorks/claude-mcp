// Doc 0132 §4.1.2 step 6, §4.2.2, §8.1 (WP-C4): the connector's local
// certificate. A P-256 key made on this computer (never sent), a CSR signed
// by it, and the leaves the cloud's Node Local CA(s) issue for it
// (issueNodeLocalCertificate, K2). Key and leaves are stored in the
// account's session rows in one transaction and read in one, so they always
// pair. Asked for when none is stored, when the stored leaves are of another
// kid, when a leaf has a finite not_after (renewed at every online start),
// and once per stored set after a Voice refused every leaf of it.
//
// Author: Piero Zucchelli

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, X509Certificate } from 'node:crypto';

import type { NodeLeaf } from '../cloud/functions.js';
import { buildCsrPem } from '../x509/csr.js';
import type { SqliteSession } from './store.js';

/** galvanic functions/src/node/localCa.ts:27 / x509.ts NO_EXPIRY: 9999-12-31T23:59:59Z. */
export const NO_EXPIRY_S = 253402300799;

export interface StoredLocalCert {
  keyPem: string;
  kid: string;
  leaves: NodeLeaf[];
}

export function setFingerprint(leaves: readonly NodeLeaf[]): string {
  return createHash('sha256').update(leaves.map((l) => l.certificate_pem).join('\n')).digest('hex');
}

export function needsRequest(s: StoredLocalCert | null, kid: string, refusedFp: string | null, reRequested: ReadonlySet<string>): boolean {
  if (s === null || s.leaves.length === 0 || s.kid !== kid) return true;
  if (s.leaves.some((l) => l.not_after !== NO_EXPIRY_S)) return true;
  const fp = setFingerprint(s.leaves);
  return refusedFp === fp && !reRequested.has(fp);
}

/** Every leaf must be for this key, verify under its chain, and carry an integer not_after; else nothing is kept. */
export function validateAnswer(leaves: readonly NodeLeaf[], privateKey: KeyObject): NodeLeaf[] | { reason: 'bad_answer' } {
  if (leaves.length === 0) return { reason: 'bad_answer' };
  try {
    for (const l of leaves) {
      const cert = new X509Certificate(l.certificate_pem);
      if (!cert.checkPrivateKey(privateKey)) return { reason: 'bad_answer' };
      if (!cert.verify(new X509Certificate(l.chain_pem).publicKey)) return { reason: 'bad_answer' };
      if (!Number.isSafeInteger(l.not_after)) return { reason: 'bad_answer' };
    }
  } catch {
    return { reason: 'bad_answer' };
  }
  return [...leaves];
}

export async function loadLocalCert(session: SqliteSession): Promise<{ cert: StoredLocalCert | null; refusedFp: string | null }> {
  const rows = await session.all();
  const refusedFp = rows.node_refused_set ?? null;
  if (rows.node_key_pem === undefined || rows.node_cert_kid === undefined || rows.node_leaves === undefined) return { cert: null, refusedFp };
  try {
    const leaves = JSON.parse(rows.node_leaves) as NodeLeaf[];
    if (!Array.isArray(leaves)) return { cert: null, refusedFp };
    return { cert: { keyPem: rows.node_key_pem, kid: rows.node_cert_kid, leaves }, refusedFp };
  } catch {
    return { cert: null, refusedFp };
  }
}

export type IssueCall = (d: { csr_pem: string; kid: string }) => Promise<NodeLeaf[]>;

/**
 * One confirmation: asks K2 when needsRequest, validates, stores key and
 * leaves together. A failure keeps what was stored. The reason of a
 * refusal is the caller's (the callable's reason word).
 */
export async function confirmLocalCert(
  session: SqliteSession,
  kid: string,
  reRequested: Set<string>,
  issue: IssueCall,
): Promise<{ ok: true; requested: boolean } | { ok: false; reason: string }> {
  const { cert, refusedFp } = await loadLocalCert(session);
  if (!needsRequest(cert, kid, refusedFp, reRequested)) return { ok: true, requested: false };
  if (cert !== null && refusedFp !== null && refusedFp === setFingerprint(cert.leaves)) reRequested.add(refusedFp);
  let privateKey: KeyObject;
  let keyPem: string;
  if (cert !== null && cert.kid === kid) {
    keyPem = cert.keyPem;
    privateKey = createPrivateKey(keyPem);
  } else {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    privateKey = pair.privateKey;
    keyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  }
  const csr = buildCsrPem({ privateKey, publicKey: createPublicKey(privateKey) }, kid);
  const leaves = await issue({ csr_pem: csr, kid });
  const v = validateAnswer(leaves, privateKey);
  if (!Array.isArray(v)) return { ok: false, reason: v.reason };
  await session.set({ node_key_pem: keyPem, node_cert_kid: kid, node_leaves: JSON.stringify(v), node_refused_set: null });
  return { ok: true, requested: true };
}
