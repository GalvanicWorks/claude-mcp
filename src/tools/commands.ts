// Doc 0132 §6.4 the owner's commands ashore, through the relay (WP-C6). One
// handler for every catalogue row (src/commands/catalogue.ts):
//
//   1. session.gate(): signed out, withdrawn or no boat answer with no network;
//   2. the selected boat's Boat Record (getBoatRecord), parsed;
//   3. one relay session (read() with `session`), filters: the Voices'
//      refusal topic, for fleet_config_set gw/v1/config/fleet, and the app's
//      filters for the row's reply (catalogue `reply`, W4 P1), subscribed
//      before the publish;
//   4. in it: build the bytes the app's publisher writes, sign them as the
//      app's WriteSigner does (listed key only), publish (MQTT) or write (REST
//      to the master); then wait, as the app, for the Voice's reply
//      (catalogue `reply`, its bound) or its refusal, one wait
//      (src/write/answer.ts). voice_param_set and set_volume repeat the send
//      on the app's held-write schedule. A row with no reply: a signed MQTT
//      write waits WRITE_ACK_WAIT_MS for the Voice's refusal of it;
//   5. the result: {topic|path, sent, signed, unsigned_why?, refusal, reply?,
//      attempts?}; not sent → failure sign_not_ready / blocked; a refusal →
//      failure refused; no reply within the bound → failure no_reply, the same
//      body with the parts received. A relay failure after a held send left →
//      the relay's failure, its body {topic, sent, signed, attempts,
//      may_have_been_applied: true, relay_body?} (W4 review m1).
//
// A U-door write without a U-proof, or a write with no target Voice known yet
// (no live master /status in this session), asks the Voice for publish_status
// (the app's requestStatus) and is signed again once, after a live /status of
// it within WRITE_ACK_WAIT_MS. No other retry.
//
// Author: Piero Zucchelli

import { randomUUID } from 'node:crypto';

import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';

import type { Session } from '../auth/session.js';
import { decodePayload, topicMatches } from '../boat/cache.js';
import {
  type BuildCtx,
  CATALOGUE,
  HELD_MAX_ATTEMPTS,
  heldBackoffMs,
  isRefused,
  liveVolatile,
  type MqttOut,
  type Refused,
  type Reply,
  type RestOut,
  type Row,
} from '../commands/catalogue.js';
import { SignFacts, StatusObservation } from '../signing/gate.js';
import { HeldRecord } from '../signing/record.js';
import type { LiveMessage, RelayFailure, SessionIo } from '../transport/relay.js';
import { type Answer, awaitAnswer, type Own, type ReplyWait } from '../write/answer.js';
import { onOwnRefusal, parseRefusal, type Refusal } from '../write/refusal.js';
import { WRITE_ACK_WAIT_MS } from '../write/send.js';
import { type SignContext, type SignOutcome, signMqtt, signRest } from '../write/signer.js';
import { failure, ok, relayFailure } from './result.js';

export const REFUSAL_FILTER = 'gw/v1/galvanicvoice/+/authz/refusal';
export const FLEET_TOPIC = 'gw/v1/config/fleet';

const isMap = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function enforces(status: Record<string, unknown>): boolean {
  const ar = status['app_requires'];
  const sw = isMap(ar) ? ar['signed_writes'] : undefined;
  return typeof sw === 'number' && Number.isInteger(sw) && sw >= 1;
}

/** The SignContext of this session, read live from its /status observations (also C5's, messages.ts). */
export function signContext(
  io: SessionIo,
  boat: string,
  record: HeldRecord | null,
  w: Awaited<ReturnType<Session['writer']>>,
): SignContext {
  const voices = (): ReturnType<SessionIo['voices']> => io.voices();
  const has = 'key' in w;
  return {
    boat,
    record,
    key: has ? w.key : null,
    store: has ? w.store : null,
    registered: has ? w.registered : false,
    facts: (id) => {
      const v = voices().get(id.toLowerCase());
      if (v === undefined) return null;
      return SignFacts.fromObservation(
        new StatusObservation({ status: v.status, retained: v.retained, fromSession: true, sessionBrokerCpu: null, connectGeneration: io.connectGeneration }),
      );
    },
    connectGeneration: io.connectGeneration,
    get sessionHost(): string | null {
      // The app's _relayMasterId: the master a LIVE /status names (mqtt_service.dart:1884-1892).
      for (const v of voices().values()) if (v.is_master === true && !v.retained) return v.id;
      return null;
    },
    get authority(): string | null {
      return io.masterId;
    },
    get enforcedBySession(): boolean {
      for (const v of voices().values()) if (enforces(v.status)) return true;
      return false;
    },
  };
}

/** The app's requestStatus (mqtt_device_commands.dart:258-262), then a live /status of id within the wait. */
async function askStatus(io: SessionIo, id: string): Promise<boolean> {
  const sent = await io.publish(`gw/v1/galvanicvoice/${id}/cmd`, Buffer.from('{"command":"publish_status"}'), { qos: 1, retain: false });
  if (!sent.ok) return false;
  const topic = `gw/v1/galvanicvoice/${id}/status`;
  return (await io.next((m) => m.topic === topic && !m.retained, WRITE_ACK_WAIT_MS)) !== null;
}

/** Sign once; on a transient cause that a live /status can lift, ask for it and sign once more. */
export async function signWithRetry(io: SessionIo, ctx: SignContext, sign: () => Promise<SignOutcome>): Promise<SignOutcome> {
  const first = await sign();
  if (first.kind !== 'notNow') return first;
  const ask = first.requestStatusOf ?? (first.why === 'no target Voice yet' ? ctx.authority : null);
  if (ask === null || !(await askStatus(io, ask))) return first;
  return sign();
}

export const refusalJson = (r: Refusal): Record<string, unknown> => ({
  voice: r.deviceId,
  door: r.door,
  reason: r.reason,
  kid: r.kid,
  ctr: r.ctr,
  hw: r.hw,
  shadow: r.shadow,
});

/** A refusal of this write: a non-shadow one fails the call; a shadow one is reported (the write was acted on). */
function withRefusal(base: Record<string, unknown>, r: Refusal | null): CallToolResult {
  if (r === null) return ok({ ...base, refusal: null });
  if (r.shadow) return ok({ ...base, refusal: { ...refusalJson(r), shadow_refusal: true } });
  return failure({ reason: 'refused', body: { ...base, refusal: refusalJson(r) } });
}

/** The read tools' value shape (Doc 0132 §6.2): one message of the reply as received. */
const view = (m: LiveMessage): Record<string, unknown> => ({
  topic: m.topic,
  received_ms: m.received_ms,
  retained: m.retained,
  payload: decodePayload(m.payload),
});

/**
 * The catalogue's reply rule over the session's messages (payloads decoded as the read tools do).
 * The app's matcher sees only what its subscription delivers: a message off the rule's filters
 * (another reply row's answer, a refusal) is never its reply.
 */
function adapt(rule: Reply): ReplyWait {
  const done = rule.done ?? ((): boolean => true);
  const part = rule.part;
  return {
    ours: (m) => rule.filters.some((f) => topicMatches(f, m.topic)) && rule.ours({ topic: m.topic, payload: decodePayload(m.payload) }),
    done: (ps) => done(ps.map((p) => decodePayload(p.payload))),
    ...(part === undefined ? {} : { part: (m: LiveMessage) => part(decodePayload(m.payload)) ?? null }),
  };
}

/** The sends of a held write made so far: base once one send left, publishes issued. */
interface HeldSends {
  base: Record<string, unknown> | null;
  publishes: number;
}

/**
 * A relay failure; after a held send left, with the sends made (W4 review m1): each may have
 * reached the Voice and been applied. The relay drops the session's own result on a link failure
 * (relay.ts `until`), so runCommand reads the sends from here.
 */
function failureAfterSends(f: RelayFailure, held: HeldSends): CallToolResult {
  const r = relayFailure(f);
  if (held.base === null) return r;
  const { body, ...rest } = r.structuredContent as { reason: string; body?: unknown };
  const b: Record<string, unknown> = { ...held.base, attempts: held.publishes, may_have_been_applied: true };
  if (body !== undefined) b['relay_body'] = body;
  return failure({ ...rest, body: b });
}

/**
 * Sign, publish and wait (step 4). rule null: today's refusal-only wait of a signed write. A held
 * rule: up to HELD_MAX_ATTEMPTS sends, each signed again with the same body, each followed by its
 * backoff; a send that cannot be signed after the first waits its backoff for an earlier send's reply.
 */
async function runMqtt(
  io: SessionIo,
  ctx: SignContext,
  out: MqttOut,
  rule: Reply | null,
  waitOf: (appMs: number) => number,
  sends: HeldSends,
): Promise<CallToolResult> {
  const held = rule !== null && rule.wait === 'held';
  const attempts = held ? HELD_MAX_ATTEMPTS : 1;
  const own: Own[] = [];
  let base: Record<string, unknown> | null = null;
  let last: Answer = { kind: 'none', parts: [], shadow: null };
  let n = 0;
  while (n < attempts) {
    n++;
    const s = await signWithRetry(io, ctx, () => signMqtt(ctx, out.topic, out.payload));
    const sendable = s.kind === 'signed' || s.kind === 'unsignedAllowed';
    if (!sendable && n === 1) {
      if (s.kind === 'notNow') return failure({ reason: 'sign_not_ready', body: s.why });
      if (s.kind === 'blocked') return failure({ reason: 'blocked', body: s.why });
      return failure({ reason: 'sign_not_ready', body: 'a REST signature for an MQTT write' });
    }
    if (sendable) {
      const payload = s.kind === 'signed' ? s.payload : out.payload;
      if (held) sends.publishes++;
      const sent = await io.publish(out.topic, Buffer.from(payload, 'utf8'), { qos: out.qos, retain: out.retain });
      if (!sent.ok) return failureAfterSends(sent, sends);
      base = { topic: out.topic, sent: true, signed: s.kind === 'signed' };
      if (held && sends.base === null) sends.base = base;
      if (s.kind === 'unsignedAllowed') {
        base['unsigned_why'] = s.why;
        if (rule === null) return ok({ ...base, refusal: null });
      } else {
        own.push({ kid: s.kid, ctr: s.ctr, door: s.door, target: s.target });
      }
    }
    const appMs = rule === null ? WRITE_ACK_WAIT_MS : rule.wait === 'held' ? heldBackoffMs(n) : rule.wait.ms;
    last = await awaitAnswer(io, { reply: rule === null ? null : adapt(rule), own, waitMs: waitOf(appMs), store: ctx.store });
    if (last.kind !== 'none') break;
  }
  // base is set: the first attempt either sent or returned.
  const sentBase = base!;
  if (rule === null) return withRefusal(sentBase, last.kind === 'refused' ? last.refusal : last.shadow);
  if (last.kind === 'refused') return withRefusal(sentBase, last.refusal);
  const shadow = last.shadow === null ? null : { ...refusalJson(last.shadow), shadow_refusal: true };
  const body: Record<string, unknown> = { ...sentBase, refusal: shadow, reply: last.parts.map(view) };
  if (held) body['attempts'] = n;
  return last.kind === 'reply' ? ok(body) : failure({ reason: 'no_reply', body });
}

async function runRest(io: SessionIo, ctx: SignContext, out: RestOut): Promise<CallToolResult> {
  const master = io.masterId;
  if (master === null) return failure({ reason: 'no_master_status' });
  const body = out.body === null ? null : Buffer.from(out.body, 'utf8');
  const s = await signWithRetry(io, ctx, () =>
    signRest(ctx, { method: out.method, path: out.path, query: out.query, body: body ?? new Uint8Array(0), targetId: master }),
  );
  if (s.kind === 'notNow') return failure({ reason: 'sign_not_ready', body: s.why });
  if (s.kind === 'blocked') return failure({ reason: 'blocked', body: s.why });
  if (s.kind === 'signed') return failure({ reason: 'sign_not_ready', body: 'an MQTT signature for a REST write' });
  const a = await io.write({
    method: out.method,
    voiceId: master,
    path: out.path,
    query: out.query,
    body,
    auth: s.kind === 'signedRest' ? s.header : null,
  });
  const base: Record<string, unknown> = { path: out.path, sent: true, signed: s.kind === 'signedRest' };
  if (s.kind === 'unsignedAllowed') base['unsigned_why'] = s.why;
  if (a.ok) return ok({ ...base, status: a.status, body: a.body, refusal: null });
  if (a.kind === 'http' && a.status === 403) {
    // The Voice's refusal body (firmware https_server.cpp route_request): the answer to this request.
    const r = parseRefusal(master, a.body);
    if (r !== null) {
      if (s.kind === 'signedRest' && ctx.store !== null && r.kid === s.kid) await onOwnRefusal(r, ctx.store);
      return withRefusal(base, r);
    }
  }
  return relayFailure(a);
}

/** One command tool call. */
export async function runCommand(session: Session, row: Row, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
  const g = await session.gate();
  if (!g.ok) return failure({ reason: g.reason });
  let recordText: string | null;
  try {
    recordText = await session.boatRecord(g.boat);
  } catch (e) {
    return failure({ reason: 'boat_record_unavailable', body: e instanceof Error ? e.message : String(e) });
  }
  const record = HeldRecord.parse(recordText);
  const w = await session.writer();
  const now = session.deps.now ?? Date.now;
  const filters = [REFUSAL_FILTER];
  if (row.kind === 'mqtt' && row.fleet === true) filters.push(FLEET_TOPIC);
  if (row.kind === 'mqtt' && row.reads !== undefined) filters.push(...row.reads(args).filter((t) => !filters.includes(t)));
  // The reply's filters are constants or `+` filters of the args, never of the built body.
  if (row.kind === 'mqtt') filters.push(...(row.reply?.(args, null)?.filters ?? []).filter((t) => !filters.includes(t)));
  const waitOf = (appMs: number): number => session.deps.commandWaitMs?.(appMs) ?? appMs;
  const sends: HeldSends = { base: null, publishes: 0 };
  const r = await session.transport.read(g.boat, g.jwt, {
    filters,
    signal,
    session: async (io): Promise<CallToolResult> => {
      const ctx = signContext(io, g.boat, record, w);
      if (row.kind === 'rest') {
        const out = built(() => row.build(args));
        return isRefused(out) ? failure(out) : runRest(io, ctx, out);
      }
      const bc: BuildCtx = {
        v: liveVolatile,
        now,
        uuid: randomUUID,
        record: recordText,
        fleetVersion: fleetVersionAfter(io.last(FLEET_TOPIC)?.payload ?? null),
        last: (topic) => {
          const m = io.last(topic);
          return m === null ? null : { text: m.payload.toString('utf8'), at: m.received_ms };
        },
      };
      const out = built(() => row.build(args, bc));
      if (isRefused(out)) return failure(out);
      const rule = row.reply?.(args, JSON.parse(out.payload) as unknown) ?? null;
      return runMqtt(io, ctx, out, rule, waitOf, sends);
    },
  });
  if (!r.ok) return failureAfterSends(r, sends);
  return r.rest ?? failure({ reason: 'network', body: 'no result' });
}

/** A build; a caller number that is not a Dart int (dart_json.ts intString, DartDouble) answers bad_args. */
function built<T>(b: () => T): T | Refused {
  try {
    return b();
  } catch (e) {
    if (e instanceof RangeError) return { reason: 'bad_args', body: e.message };
    throw e;
  }
}

/** The app's fleet version (mqtt_device_commands.dart:823-831, :855): the received version + 1, else 1. */
export function fleetVersionAfter(retained: Buffer | null): number {
  if (retained === null) return 1;
  try {
    const v = (JSON.parse(retained.toString('utf8')) as Record<string, unknown>)['version'];
    return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v + 1 : 1;
  } catch {
    return 1;
  }
}

export function registerCommandTools(server: McpServer, session: Session): void {
  for (const row of CATALOGUE) {
    server.registerTool(row.tool, { description: row.description, inputSchema: row.input }, async (args: Record<string, unknown>, ctx: ServerContext) =>
      runCommand(session, row, args, ctx.mcpReq.signal),
    );
  }
}
