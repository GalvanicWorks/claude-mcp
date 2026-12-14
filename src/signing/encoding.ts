// Doc 3321 §12a S1.2 "Encodings": every binary value is unpadded base64url.
// Port of galvanic/packages/gw_signed_write/lib/src/encoding.dart.
//
// Author: Piero Zucchelli

/** The text is not unpadded base64url (Dart base64Url.decode's FormatException). */
export class FormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FormatError';
  }
}

/** Unpadded base64url (§12a S1.2), as functions/src/records/canonical.ts b64url. */
export function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

/**
 * The bytes of an unpadded base64url text; throws {@link FormatError}. Node's
 * decoder is lenient (it drops characters outside the alphabet), so the
 * alphabet and the length are checked first, as Dart's decoder refuses them.
 */
export function b64urlDecode(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) {
    throw new FormatError('not unpadded base64url');
  }
  return new Uint8Array(Buffer.from(text, 'base64url'));
}

const UUID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

/**
 * The 8-4-4-4-12 hexadecimal UUID form, either case (§12a S2.6: a_boat is
 * compared ignoring ASCII case when both values have this form; a copy's
 * a_boat and a_epoch must have it, set_channel_decision.h copy shape).
 */
export function isUuidForm(s: string): boolean {
  return UUID.test(s);
}
