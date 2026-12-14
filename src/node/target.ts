// Which Voices a node message target addresses, as the master resolves it.
// Port of galvanicvoice-firmware 5088de177
// include/galvanicvoice/node/node_target.h `resolve_targets` and of the
// feature test boat_wifi_order.h `voice_status_map_has` (an integer >= 1).
//
// Author: Piero Zucchelli

import type { VoiceStatus } from '../transport/relay.js';

/** features.node_messages is an integer >= 1 in this /status. */
export function hasNodeMessages(status: Record<string, unknown> | null | undefined): boolean {
  const f = status?.['features'];
  if (f === null || typeof f !== 'object' || Array.isArray(f)) return false;
  const v = (f as Record<string, unknown>)['node_messages'];
  return typeof v === 'number' && Number.isInteger(v) && v >= 1;
}

export interface VoiceNode {
  deviceId: string;
  nodeMessages: boolean;
  location: string;
}

export function voiceNodes(voices: ReadonlyMap<string, VoiceStatus>): VoiceNode[] {
  return [...voices.values()].map((v) => ({ deviceId: v.id, nodeMessages: hasNodeMessages(v.status), location: v.location ?? '' }));
}

/**
 * "all" → every Voice with the feature. Equal (ASCII case-insensitive) to a
 * Voice's id → that Voice if it has the feature, else nobody. Otherwise every
 * Voice with the feature whose location equals the target byte for byte.
 */
export function resolveTargets(target: string, voices: readonly VoiceNode[]): string[] {
  if (target === 'all') return voices.filter((v) => v.nodeMessages).map((v) => v.deviceId);
  const want = asciiLower(target);
  for (const v of voices) {
    if (v.deviceId !== '' && asciiLower(v.deviceId) === want) return v.nodeMessages ? [v.deviceId] : [];
  }
  return voices.filter((v) => v.nodeMessages && v.location === target).map((v) => v.deviceId);
}

/** std::tolower in the C locale: A-Z only. */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}
