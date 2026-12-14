// Doc 0132 §5.2: the node library's three signed writes, through one session
// (W3 C5). A Define is published, its reply awaited on the master's
// node/resp; on awaiting_audio the clip's raw bytes go to node/audio/<sha>
// and the audio reply (it carries the Define's rid, firmware
// node_service.cpp) is awaited. Speak and Delete: publish, await the reply.
// Every publish is QoS 1, not retained (Doc §5.2).
//
// One slot per signer kid on the Voice: a second Define replaces the first
// slot and the first clip is then dropped with no reply (node_service.cpp).
// So the Defines of one kid run one after the other in this process: a
// Define's turn ends with its audio reply, or with no reply in time.
//
// Author: Piero Zucchelli

import { randomUUID } from 'node:crypto';

import type { RelayFailure, SessionIo } from '../transport/relay.js';
import { matchesOwn, onOwnRefusal, parseRefusal, type Refusal, refusalTopicSerial } from '../write/refusal.js';
import { type SignContext, type SignOutcome, signMqtt } from '../write/signer.js';
import { hasNodeMessages } from './target.js';
import { audioTopic, defineBody, type DefineFields, deleteBody, parseReply, type Reply, respTopic, speakBody, defineTopic, speakTopic, deleteTopic } from './wire.js';

export type NodeOutcome =
  /** shadow: an own shadow:true refusal of the write seen before the reply (Doc 3321 §3.4: judged, not refused). */
  | { kind: 'reply'; reply: Reply; signed: boolean; shadow?: Refusal }
  | { kind: 'no_reply'; op: string }
  | { kind: 'refused'; refusal: Refusal }
  | { kind: 'not_sent'; reason: string; body?: unknown }
  | { kind: 'relay'; failure: RelayFailure };

const chains = new Map<string, Promise<unknown>>();

/** Runs fn after every earlier turn of key in this process. */
function inTurn<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  chains.set(key, tail);
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
}

export class NodeWriter {
  constructor(
    private readonly io: SessionIo,
    private readonly ctx: SignContext,
    private readonly o: {
      waitMs: number;
      sign: (topic: string, payload: string) => Promise<SignOutcome>;
    },
  ) {}

  static over(io: SessionIo, ctx: SignContext, waitMs: number, retry: (sign: () => Promise<SignOutcome>) => Promise<SignOutcome>): NodeWriter {
    return new NodeWriter(io, ctx, { waitMs, sign: (t, p) => retry(() => signMqtt(ctx, t, p)) });
  }

  /** The master this session reports, if its /status lists node_messages; else why not. */
  master(): { ok: true; id: string } | { ok: false; reason: string } {
    const m = this.io.masterId;
    if (m === null) return { ok: false, reason: 'no_master_status' };
    for (const v of this.io.voices().values()) {
      if (v.id.toLowerCase() === m.toLowerCase()) {
        return hasNodeMessages(v.status) ? { ok: true, id: v.id } : { ok: false, reason: 'node_needs_update' };
      }
    }
    return { ok: false, reason: 'node_needs_update' };
  }

  define(d: Omit<DefineFields, 'rid'>, audio: Buffer): Promise<{ define: NodeOutcome; audio: NodeOutcome | null }> {
    return inTurn(this.#kid(), async () => {
      const m = this.master();
      if (!m.ok) return { define: { kind: 'not_sent', reason: m.reason }, audio: null };
      const rid = randomUUID();
      const first = await this.#write(defineTopic(m.id), defineBody({ rid, ...d }), m.id, rid, 'define');
      if (first.kind !== 'reply' || first.reply.r !== 'awaiting_audio') return { define: first, audio: null };
      const sent = await this.io.publish(audioTopic(m.id, d.audio_sha256), audio, { qos: 1, retain: false });
      if (!sent.ok) return { define: first, audio: { kind: 'relay', failure: sent } };
      return { define: first, audio: await this.#await(m.id, rid, 'audio', null) };
    });
  }

  async speak(s: { id: string; target?: string; require_held?: true }): Promise<NodeOutcome> {
    const m = this.master();
    if (!m.ok) return { kind: 'not_sent', reason: m.reason };
    const rid = randomUUID();
    return this.#write(speakTopic(m.id), speakBody({ rid, ...s }), m.id, rid, 'speak');
  }

  async del(d: { id: string; lang?: string }): Promise<NodeOutcome> {
    const m = this.master();
    if (!m.ok) return { kind: 'not_sent', reason: m.reason };
    const rid = randomUUID();
    return this.#write(deleteTopic(m.id), deleteBody({ rid, ...d }), m.id, rid, 'delete');
  }

  #kid(): string {
    return this.ctx.key?.kid ?? '';
  }

  async #write(topic: string, body: string, master: string, rid: string, op: string): Promise<NodeOutcome> {
    const s = await this.o.sign(topic, body);
    if (s.kind === 'notNow') return { kind: 'not_sent', reason: 'sign_not_ready', body: s.why };
    if (s.kind === 'blocked') return { kind: 'not_sent', reason: 'blocked', body: s.why };
    if (s.kind === 'signedRest') return { kind: 'not_sent', reason: 'sign_not_ready', body: 'a REST signature for an MQTT write' };
    const payload = s.kind === 'signed' ? s.payload : body;
    const sent = await this.io.publish(topic, Buffer.from(payload, 'utf8'), { qos: 1, retain: false });
    if (!sent.ok) return { kind: 'relay', failure: sent };
    const own = s.kind === 'signed' ? { kid: s.kid, ctr: s.ctr, door: s.door, target: s.target } : null;
    const out = await this.#await(master, rid, op, own);
    return out.kind === 'reply' ? { ...out, signed: s.kind === 'signed' } : out;
  }

  /** The Voice's reply to rid/op, or an own non-shadow refusal of the write, within the wait. */
  async #await(master: string, rid: string, op: string, own: { kid: string; ctr: number; door: string; target: string } | null): Promise<NodeOutcome> {
    const resp = respTopic(master).toLowerCase();
    let found: NodeOutcome | null = null;
    const refusals: Refusal[] = [];
    const m = await this.io.next((x) => {
      if (x.topic.toLowerCase() === resp) {
        const r = parseReply(x.payload.toString('utf8'));
        if (r !== null && r.rid === rid && r.op === op) {
          found = { kind: 'reply', reply: r, signed: false };
          return true;
        }
        return false;
      }
      if (own === null) return false;
      const serial = refusalTopicSerial(x.topic);
      const r = serial === null ? null : parseRefusal(serial, x.payload.toString('utf8'));
      if (r === null || !matchesOwn(r, own)) return false;
      refusals.push(r);
      if (r.shadow) return false;
      found = { kind: 'refused', refusal: r };
      return true;
    }, this.o.waitMs);
    if (this.ctx.store !== null) for (const r of refusals) await onOwnRefusal(r, this.ctx.store);
    if (m === null || found === null) return { kind: 'no_reply', op };
    const out = found as NodeOutcome;
    const shadow = refusals.find((r) => r.shadow);
    return out.kind === 'reply' && shadow !== undefined ? { ...out, shadow } : out;
  }
}
