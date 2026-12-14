// Doc 0132 §4.1.1, §8.4: the Voice's text and target filters, checked before
// anything is sent so a refused text costs no publish (courtesy only: the
// Voice checks again and its answer is the one that counts). Port of
// galvanicvoice-firmware 5088de177 include/galvanicvoice/node/node_message.h
// `plain_text_ok`, `text_check`, `target_check`; the bounds are the firmware's
// (kTextMaxBytes = RenderCommand::tts_message - 1 = 255, kTargetMaxBytes =
// RenderCommand::target - 1 = 23, pinned by test_node_message.cpp).
//
// Author: Piero Zucchelli

export const TEXT_MAX_BYTES = 255;
export const TARGET_MAX_BYTES = 23;

/** Valid UTF-8 and none of the refused code points, bytes or markers. */
export function plainTextOk(b: Uint8Array): boolean {
  const n = b.length;
  let i = 0;
  while (i < n) {
    const c = b[i]!;
    if (c < 0x80) {
      if (c < 0x20 || c === 0x7f) return false;
      // " \ < > [ ] |
      if (c === 0x22 || c === 0x5c || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7c) return false;
      // %D %s %d; a bare % passes.
      if (c === 0x25 && i + 1 < n && (b[i + 1] === 0x44 || b[i + 1] === 0x73 || b[i + 1] === 0x64)) return false;
      i++;
      continue;
    }
    let len: number;
    let cp: number;
    if (c >= 0xc2 && c <= 0xdf) {
      len = 2;
      cp = c & 0x1f;
    } else if (c >= 0xe0 && c <= 0xef) {
      len = 3;
      cp = c & 0x0f;
    } else if (c >= 0xf0 && c <= 0xf4) {
      len = 4;
      cp = c & 0x07;
    } else return false;
    if (i + len > n) return false;
    for (let k = 1; k < len; k++) {
      const cc = b[i + k]!;
      if ((cc & 0xc0) !== 0x80) return false;
      cp = (cp << 6) | (cc & 0x3f);
    }
    if (len === 3 && (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff))) return false;
    if (len === 4 && (cp < 0x10000 || cp > 0x10ffff)) return false;
    i += len;
  }
  return true;
}

const bytesOf = (s: string | Uint8Array): Uint8Array => (typeof s === 'string' ? Buffer.from(s, 'utf8') : s);

/** Leading and trailing ASCII spaces removed, then the filter and the bound. */
export function textCheck(raw: string | Uint8Array): { ok: true; text: string } | { ok: false; why: 'bad_text' | 'text_too_long' } {
  const b = bytesOf(raw);
  let s = 0;
  let e = b.length;
  while (s < e && b[s] === 0x20) s++;
  while (e > s && b[e - 1] === 0x20) e--;
  const t = b.subarray(s, e);
  if (t.length === 0 || !plainTextOk(t)) return { ok: false, why: 'bad_text' };
  if (t.length > TEXT_MAX_BYTES) return { ok: false, why: 'text_too_long' };
  return { ok: true, text: Buffer.from(t).toString('utf8') };
}

/** 1..23 bytes, the text's character rules. */
export function targetCheck(t: string | Uint8Array): 'bad_target' | null {
  const b = bytesOf(t);
  if (b.length === 0 || b.length > TARGET_MAX_BYTES || !plainTextOk(b)) return 'bad_target';
  return null;
}
