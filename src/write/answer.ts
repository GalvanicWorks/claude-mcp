// The wait after a write (W2 C5 NodeWriter.#await, shared with the command tools, W4 P1): ONE
// io.next whose matcher takes the Voice's reply to this request or an own refusal of the write.
// A non-shadow refusal ends the wait (refused). A shadow refusal (Doc 3321 §3.4: judged, not
// refused) ends it only when no reply is expected; otherwise it is kept and the wait goes on.
// A reply may come in parts (logs_tail chunks): every part is kept until `done` says the answer
// is complete; a reply with `part` keeps one part per key, a later one replacing the earlier in its
// place (the app's logs chunks[seq]). io.next tests queued messages again at each arrival
// (relay.ts:470-498), so parts and refusals are kept once per message per wait: a held write's
// next wait sees a queued shadow refusal again, and onOwnRefusal is idempotent (refusal.ts:60-63).
//
// Author: Piero Zucchelli

import type { PersonKeyStore } from '../signing/key_store.js';
import type { LiveMessage, SessionIo } from '../transport/relay.js';
import { matchesOwn, onOwnRefusal, parseRefusal, type Refusal, refusalTopicSerial } from './refusal.js';

/** A signed write of this call: its kid, counter, door and target Voice. */
export interface Own {
  kid: string;
  ctr: number;
  door: string;
  target: string;
}

export interface ReplyWait {
  /** This message is the reply, or a part of it, to this request. */
  ours(m: LiveMessage): boolean;
  /** The parts so far are the whole reply. */
  done(parts: readonly LiveMessage[]): boolean;
  /** The part's key: one part per key; null = a part of its own. Absent = every message its own part. */
  part?(m: LiveMessage): unknown;
}

export type Answer =
  | { kind: 'reply'; parts: LiveMessage[]; shadow: Refusal | null }
  | { kind: 'refused'; refusal: Refusal }
  | { kind: 'none'; parts: LiveMessage[]; shadow: Refusal | null };

export async function awaitAnswer(
  io: SessionIo,
  o: { reply: ReplyWait | null; own: readonly Own[]; waitMs: number; store: PersonKeyStore | null },
): Promise<Answer> {
  const parts = new Map<unknown, LiveMessage>();
  const keyOf = (x: LiveMessage): unknown => o.reply?.part?.(x) ?? x;
  const seen = new Set<LiveMessage>();
  const refusals: Refusal[] = [];
  let ended: Answer | null = null;
  const firstShadow = (): Refusal | null => refusals.find((r) => r.shadow) ?? null;
  await io.next((x) => {
    if (o.reply !== null && o.reply.ours(x)) {
      parts.set(keyOf(x), x);
      if (!o.reply.done([...parts.values()])) return false;
      ended = { kind: 'reply', parts: [...parts.values()], shadow: firstShadow() };
      return true;
    }
    const serial = refusalTopicSerial(x.topic);
    const r = serial === null ? null : parseRefusal(serial, x.payload.toString('utf8'));
    if (r === null || !o.own.some((w) => matchesOwn(r, w))) return false;
    if (!seen.has(x)) {
      seen.add(x);
      refusals.push(r);
    }
    if (!r.shadow) {
      ended = { kind: 'refused', refusal: r };
      return true;
    }
    if (o.reply === null) {
      ended = { kind: 'none', parts: [], shadow: r };
      return true;
    }
    return false;
  }, o.waitMs);
  if (o.store !== null) for (const r of refusals) await onOwnRefusal(r, o.store);
  return ended ?? { kind: 'none', parts: [...parts.values()], shadow: firstShadow() };
}
