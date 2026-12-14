// Doc 0132 WP-C6: a Voice's refusal of a write (Doc 3321 §3.4 C10), on
// gw/v1/galvanicvoice/<serial>/authz/refusal or as a REST 403 body:
// {"door","reason","kid","ctr","hw","shadow"} (firmware shadow.h
// refusal_message; the app's AuthzRefusal.parse, write_signer.dart:241-262).
// A counter refusal of this connector's own write raises its counter to the
// Voice's high-water, so the next write uses hw + 1 (WriteSigner.onRefusal,
// write_signer.dart:1117-1150).
//
// Author: Piero Zucchelli

import type { PersonKeyStore } from '../signing/key_store.js';

export interface Refusal {
  deviceId: string;
  door: string;
  reason: string;
  kid: string;
  ctr: number | null;
  hw: number | null;
  /** Nothing was refused: the write was only judged (a boat not enforced). */
  shadow: boolean;
}

/** Null when data is not a refusal object. */
export function parseRefusal(deviceId: string, data: string): Refusal | null {
  let j: unknown;
  try {
    j = JSON.parse(data);
  } catch {
    return null;
  }
  if (j === null || typeof j !== 'object' || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  if (typeof o['reason'] !== 'string') return null;
  const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
  return {
    deviceId: deviceId.toLowerCase(),
    door: typeof o['door'] === 'string' ? o['door'] : '',
    reason: o['reason'],
    kid: typeof o['kid'] === 'string' ? o['kid'] : '',
    ctr: int(o['ctr']),
    hw: int(o['hw']),
    shadow: o['shadow'] === true,
  };
}

/** The serial of a refusal topic, or null. */
export function refusalTopicSerial(topic: string): string | null {
  const p = topic.split('/');
  const ok = p.length === 6 && p[0] === 'gw' && p[1] === 'v1' && p[2] === 'galvanicvoice' && p[4] === 'authz' && p[5] === 'refusal';
  return ok ? (p[3] ?? '').toLowerCase() : null;
}

/** The refusal is of this write: its kid, counter, door and refusing Voice. */
export function matchesOwn(r: Refusal, own: { kid: string; ctr: number; door: string; target: string }): boolean {
  return r.kid === own.kid && r.ctr === own.ctr && r.door === own.door && r.deviceId === own.target.toLowerCase();
}

/** A counter refusal of an own write: the local counter goes to hw (next = hw + 1). */
export async function onOwnRefusal(r: Refusal, store: PersonKeyStore): Promise<void> {
  if (r.reason !== 'counter' || r.ctr === null || r.hw === null) return;
  await store.raiseCounter(r.kid, r.hw);
}
