// A DER encoder for the connector's CSR (Doc 0132 §4.1.2 step 6) and the
// test PKI: definite, minimal lengths only. The one thing read from DER is a
// certificate's UTF8String extension (certExtensionUtf8), which node:crypto
// X509Certificate does not expose: the Voice leaf's serial.
//
// Author: Piero Zucchelli

export function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

export function tlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), len(content.length), content]);
}

export const seq = (...parts: Buffer[]): Buffer => tlv(0x30, Buffer.concat(parts));
export const set = (...parts: Buffer[]): Buffer => tlv(0x31, Buffer.concat(parts));

/** INTEGER: minimal two's complement of a non-negative value. */
export function int(n: number | Buffer): Buffer {
  let b: Buffer;
  if (typeof n === 'number') {
    const bytes: number[] = [];
    for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
    b = Buffer.from(bytes.length === 0 ? [0] : bytes);
  } else {
    let i = 0;
    while (i < n.length - 1 && n[i] === 0) i++;
    b = n.subarray(i);
  }
  if ((b[0] ?? 0) & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}

export function oid(dotted: string): Buffer {
  const p = dotted.split('.').map(Number);
  const out: number[] = [40 * (p[0] ?? 0) + (p[1] ?? 0)];
  for (const v of p.slice(2)) {
    const groups: number[] = [];
    let x = v;
    do {
      groups.unshift(x & 0x7f);
      x = Math.floor(x / 128);
    } while (x > 0);
    for (let i = 0; i < groups.length - 1; i++) groups[i]! |= 0x80;
    out.push(...groups);
  }
  return tlv(0x06, Buffer.from(out));
}

export const utf8 = (s: string): Buffer => tlv(0x0c, Buffer.from(s, 'utf8'));
export const printable = (s: string): Buffer => tlv(0x13, Buffer.from(s, 'ascii'));
export const bitString = (content: Buffer): Buffer => tlv(0x03, Buffer.concat([Buffer.from([0]), content]));
export const octetString = (content: Buffer): Buffer => tlv(0x04, content);
export const bool = (v: boolean): Buffer => tlv(0x01, Buffer.from([v ? 0xff : 0]));
/** Context-specific [n]. */
export const ctx = (n: number, constructed: boolean, content: Buffer): Buffer => tlv((constructed ? 0xa0 : 0x80) | n, content);

export const OID = {
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  organizationalUnit: '2.5.4.11',
} as const;

/** One PEM block, 64-column base64, \n line ends. */
export function pem(label: string, der: Buffer): string {
  const b = der.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b.length; i += 64) lines.push(b.slice(i, i + 64));
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

/** One TLV at b[at]: tag, content bounds, end; null when it does not fit (definite lengths only). */
function readTlv(b: Buffer, at: number): { tag: number; start: number; end: number } | null {
  if (at + 2 > b.length) return null;
  const tag = b[at]!;
  let n = b[at + 1]!;
  let start = at + 2;
  if (n & 0x80) {
    const k = n & 0x7f;
    if (k === 0 || k > 4 || start + k > b.length) return null;
    n = 0;
    for (let i = 0; i < k; i++) n = n * 256 + b[start + i]!;
    start += k;
  }
  const end = start + n;
  return end > b.length ? null : { tag, start, end };
}

function childrenOf(b: Buffer, node: { start: number; end: number }): { tag: number; start: number; end: number }[] | null {
  const out = [];
  for (let at = node.start; at < node.end; ) {
    const c = readTlv(b, at);
    if (c === null || c.end > node.end) return null;
    out.push(c);
    at = c.end;
  }
  return out;
}

/**
 * The UTF8String value of extension oidDotted in a certificate (DER), or null:
 * Certificate → tbsCertificate → [3] → Extensions → {extnID, critical?, extnValue OCTET STRING{UTF8String}}
 * (the form of galvanic functions/src/records/deviceLeaf.ts leafExtensionStrings).
 */
export function certExtensionUtf8(cert: Buffer, oidDotted: string): string | null {
  const w = oid(oidDotted);
  const wt = readTlv(w, 0)!;
  const want = w.subarray(wt.start, wt.end);
  const top = readTlv(cert, 0);
  if (top === null || top.tag !== 0x30) return null;
  const tbs = childrenOf(cert, top)?.[0];
  if (tbs === undefined || tbs.tag !== 0x30) return null;
  const ext3 = childrenOf(cert, tbs)?.find((n) => n.tag === 0xa3);
  if (ext3 === undefined) return null;
  const list = childrenOf(cert, ext3)?.[0];
  if (list === undefined || list.tag !== 0x30) return null;
  for (const e of childrenOf(cert, list) ?? []) {
    const parts = childrenOf(cert, e);
    if (parts === null || parts.length < 2) continue;
    const id = parts[0]!;
    if (id.tag !== 0x06 || !cert.subarray(id.start, id.end).equals(want)) continue;
    const octet = parts[parts.length - 1]!;
    if (octet.tag !== 0x04) return null;
    const inner = readTlv(cert, octet.start);
    if (inner === null || inner.tag !== 0x0c || inner.end !== octet.end) return null;
    return cert.subarray(inner.start, inner.end).toString('utf8');
  }
  return null;
}
