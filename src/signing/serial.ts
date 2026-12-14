// Doc 3321 §12a S1.3: the canonical serial gw-gv-DDDD-DDDD.
// Port of galvanic/packages/gw_signed_write/lib/src/serial.dart.
//
// Author: Piero Zucchelli

const VOICE_SERIAL = /^gw-gv-[0-9]{4}-[0-9]{4}$/;

/**
 * canonical_serial: trim ASCII whitespace, lowercase ASCII, prefix `gw-` when
 * missing, then exactly `gw-gv-` + 4 digits + `-` + 4 digits; '' when the
 * input does not reduce to that form (the Dart package's refusal; the cloud's
 * canonicalSerial returns null). Same rule as the firmware
 * (galvanicvoice-firmware lib/authz/record.cpp canonical_serial) and the cloud
 * (functions/src/records/canonical.ts canonicalSerial). ASCII only, as the
 * firmware's std::tolower / std::isdigit.
 */
export function canonicalSerial(input: string): string {
  let s = trimAscii(input);
  let lower = '';
  for (let i = 0; i < s.length; i++) {
    const u = s.charCodeAt(i);
    lower += String.fromCharCode(u >= 0x41 && u <= 0x5a ? u + 0x20 : u);
  }
  s = lower;
  if (!s.startsWith('gw-')) s = `gw-${s}`;
  return VOICE_SERIAL.test(s) ? s : '';
}

/**
 * is_voice_serial: the canonical form exactly as sent (a set_channel copy's
 * a_target must be in this form, Doc 3321 Q3 widened copy shape).
 */
export function isVoiceSerial(s: string): boolean {
  return VOICE_SERIAL.test(s);
}

// record.cpp trim(): " \t\n\v\f\r".
function trimAscii(s: string): string {
  const ws = (u: number): boolean => u === 0x20 || (u >= 0x09 && u <= 0x0d);
  let a = 0;
  let b = s.length;
  while (a < b && ws(s.charCodeAt(a))) a++;
  while (b > a && ws(s.charCodeAt(b - 1))) b--;
  return s.substring(a, b);
}
