// Doc 3321 Q6 LABEL, §12a S1.1 / S1.6: the label the owner sees beside a key
// in "Phones and tablets". Port of
// galvanic/packages/gw_signed_write/lib/src/key_label.dart.
//
// No bound constant here: the connector reads its bound from the
// configuration key label_max_bytes (src/config.ts), absent by default, and
// passes null when it is absent (nothing is cut).
//
// Author: Piero Zucchelli

function refused(u: number): boolean {
  return u <= 0x1f || u === 0x22 || u === 0x5c || u === 0x7f;
}

const utf8 = new TextEncoder();

/**
 * appName, a space, deviceModel; every UTF-16 unit the cloud's labelRefusal
 * refuses is deleted (`"`, `\`, U+0000-U+001F, U+007F and lone surrogates;
 * functions/src/records/canonical.ts labelRefusal); spaces are trimmed at both
 * ends; then the label is cut to maxBytes UTF-8 bytes at a code point
 * boundary, the app name first. With maxBytes null nothing is cut.
 */
export function keyLabel(appName: string, deviceModel: string, maxBytes: number | null): string {
  const units = `${appName} ${deviceModel}`;
  const kept: number[] = [];
  for (let i = 0; i < units.length; i++) {
    const u = units.charCodeAt(i);
    if (u >= 0xd800 && u <= 0xdbff && i + 1 < units.length) {
      const n = units.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) {
        kept.push(u, n);
        i++;
        continue;
      }
    }
    if ((u >= 0xd800 && u <= 0xdfff) || refused(u)) continue;
    kept.push(u);
  }
  let s = String.fromCharCode(...kept);
  let a = 0;
  let b = s.length;
  while (a < b && s.charCodeAt(a) === 0x20) a++;
  while (b > a && s.charCodeAt(b - 1) === 0x20) b--;
  s = s.substring(a, b);
  if (maxBytes === null) return s;
  let out = '';
  let used = 0;
  for (const rune of s) {
    const n = utf8.encode(rune).length;
    if (used + n > maxBytes) break;
    out += rune;
    used += n;
  }
  return out;
}
