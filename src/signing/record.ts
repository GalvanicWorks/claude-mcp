// Doc 3321 §12a S1.1-S1.2: what a held Boat Record tells a signer — the
// boat_uuid (a_boat), the Voices it lists and the key ids of its members
// (gate (d), Q6). Field names as functions/src/records/serialise.ts. Port of
// galvanic/packages/gw_signed_write/lib/src/record.dart.
//
// Author: Piero Zucchelli

import { canonicalSerial } from './serial.js';

function isMap(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export class HeldRecord {
  readonly boatUuid: string;
  /** The listed Voices, canonical (S1.3). */
  readonly devices: ReadonlySet<string>;
  readonly kids: ReadonlySet<string>;
  /** The record's enforcement: "on" once the cloud enforces the boat; any other value, or none, is off. */
  readonly enforcement: string;
  /** The kids of the members whose role is owner (design B3). */
  readonly ownerKids: ReadonlySet<string>;
  /** The record issuer's kid (design B1). */
  readonly issuerKid: string;
  /** Doc 0132 WP-C4: each listed Voice's server-certificate CN (records/serialise.ts devices[].cn), lowercase, by canonical serial. */
  readonly deviceCns: ReadonlyMap<string, string>;

  constructor(o: {
    boatUuid: string;
    devices: ReadonlySet<string>;
    kids: ReadonlySet<string>;
    enforcement?: string;
    ownerKids?: ReadonlySet<string>;
    issuerKid?: string;
    deviceCns?: ReadonlyMap<string, string>;
  }) {
    this.boatUuid = o.boatUuid;
    this.devices = o.devices;
    this.kids = o.kids;
    this.enforcement = o.enforcement ?? 'off';
    this.ownerKids = o.ownerKids ?? new Set();
    this.issuerKid = o.issuerKid ?? '';
    this.deviceCns = o.deviceCns ?? new Map();
  }

  /** The boat refuses unsigned owner, captain and self doors (design A1, C1). */
  get enforced(): boolean {
    return this.enforcement === 'on';
  }

  /** Null when payload is not a record (no members list). */
  static parse(payload: string | null | undefined): HeldRecord | null {
    if (payload === null || payload === undefined || payload.length === 0) return null;
    let j: unknown;
    try {
      j = JSON.parse(payload);
    } catch {
      return null;
    }
    if (!isMap(j) || !Array.isArray(j['members'])) return null;
    const kids = new Set<string>();
    const ownerKids = new Set<string>();
    for (const m of j['members'] as unknown[]) {
      if (!isMap(m) || !Array.isArray(m['keys'])) continue;
      for (const k of m['keys'] as unknown[]) {
        if (isMap(k) && typeof k['kid'] === 'string') {
          kids.add(k['kid']);
          if (m['role'] === 'owner') ownerKids.add(k['kid']);
        }
      }
    }
    const devices = new Set<string>();
    const deviceCns = new Map<string, string>();
    if (Array.isArray(j['devices'])) {
      for (const d of j['devices'] as unknown[]) {
        const s = isMap(d) && typeof d['serial'] === 'string' ? canonicalSerial(d['serial']) : '';
        if (s.length > 0) devices.add(s);
        if (s.length > 0 && isMap(d) && typeof d['cn'] === 'string' && d['cn'].length > 0) deviceCns.set(s, d['cn'].toLowerCase());
      }
    }
    const boat = j['boat_uuid'];
    const enforcement = j['enforcement'];
    const issuer = j['issuer_kid'];
    return new HeldRecord({
      boatUuid: typeof boat === 'string' ? boat : '',
      devices,
      kids,
      enforcement: typeof enforcement === 'string' ? enforcement : 'off',
      ownerKids,
      issuerKid: typeof issuer === 'string' ? issuer : '',
      deviceCns,
    });
  }

  /** The CN of serial's server certificate as the record lists it, or null. */
  cnOf(serial: string): string | null {
    return this.deviceCns.get(canonicalSerial(serial)) ?? null;
  }

  listsDevice(serial: string): boolean {
    const s = canonicalSerial(serial);
    return s.length > 0 && this.devices.has(s);
  }
}

/** The key ids the record lists, or null when the payload is not a record. */
export function recordKids(payload: string | null | undefined): ReadonlySet<string> | null {
  return HeldRecord.parse(payload)?.kids ?? null;
}

/**
 * The registrar's record trigger, as a transition (Doc 3321 Q6): a newly held
 * record of a boat stops listing kid that the previous record of that boat
 * listed. A kid not yet listed does not trigger.
 */
export function recordDroppedKid(a: {
  before: ReadonlySet<string> | null;
  after: ReadonlySet<string> | null;
  kid: string;
}): boolean {
  return a.before !== null && a.after !== null && a.before.has(a.kid) && !a.after.has(a.kid);
}
