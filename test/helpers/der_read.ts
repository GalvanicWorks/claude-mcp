// A minimal DER reader for the tests (CSR checks, the fake K2): TLV walk only.
//
// Author: Piero Zucchelli

export interface Node {
  tag: number;
  /** The whole TLV. */
  raw: Buffer;
  content: Buffer;
}

export function readTlv(b: Buffer, at = 0): Node & { end: number } {
  const tag = b[at]!;
  let i = at + 1;
  let n = b[i++]!;
  if (n & 0x80) {
    const k = n & 0x7f;
    if (k === 0 || k > 4) throw new Error('bad length');
    n = 0;
    for (let j = 0; j < k; j++) n = n * 256 + b[i++]!;
  }
  const end = i + n;
  if (end > b.length) throw new Error('truncated');
  return { tag, raw: b.subarray(at, end), content: b.subarray(i, end), end };
}

export function children(n: Node): Node[] {
  const out: Node[] = [];
  for (let at = 0; at < n.content.length; ) {
    const c = readTlv(n.content, at);
    out.push(c);
    at = c.end;
  }
  return out;
}

export function pemBody(pem: string): Buffer {
  const m = /-----BEGIN [^-]+-----([\s\S]*?)-----END [^-]+-----/.exec(pem);
  if (!m) throw new Error('no PEM block');
  return Buffer.from(m[1]!.replace(/\s+/g, ''), 'base64');
}
