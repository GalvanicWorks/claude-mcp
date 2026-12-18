// Doc 0132 §6.3 the message tools (W3 C5): message_define, message_speak,
// message_list, message_delete, say_now. Each call opens one session on the
// path C4 chooses (on board, else the relay), signs as the app's WriteSigner
// (listed key only, src/write/signer.ts) and answers what the Voice answered.
//
// The boat's language: the master's retained library index carries it as
// boat_lang (W3 F4, firmware node_wire.h index_json). A Define with no lang
// uses it; absent, the Define is in English and the result says so.
//
// say_now (Doc §6.3, §7.5): Define with expires_ms = now + say_now_expiry_ms,
// wait until every addressed Voice holds the clip, then Speak with
// require_held (the master refuses not_held unless every Voice it resolves
// holds it); never a partial Speak. It refuses until say_now_expiry_ms and audio_max_bytes are
// set (src/config.ts).
//
// Author: Piero Zucchelli

import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';

import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod';

import type { Session } from '../auth/session.js';
import { NodeWriter, type NodeOutcome } from '../node/client.js';
import { resolveTargets, voiceNodes } from '../node/target.js';
import { LIBRARY_TOPIC, type LibraryIndex, parseIndex, RESP_FILTER, STORAGE_TOPIC } from '../node/wire.js';
import { HeldRecord } from '../signing/record.js';
import { targetCheck, textCheck } from '../text/plain.js';
import type { LiveMessage, SessionIo } from '../transport/relay.js';
import { WRITE_ACK_WAIT_MS } from '../write/send.js';
import { REFUSAL_FILTER, refusalJson, signContext, signWithRetry } from './commands.js';
import { withFields } from './read.js';
import { failure, ok, relayFailure } from './result.js';

/** The language a Define carries when none is given and the Voice publishes none. */
export const FALLBACK_LANG = 'en';
export const LANG_NOTE = "the Voice speaks the entry in the boat's language";

const severity = z.enum(['caution', 'warning']).optional();
const audio = {
  audio_path: z.string().min(1).optional(),
  audio_base64: z.string().min(1).optional(),
};

type Fail = { reason: string; body?: unknown };
const isFail = (x: unknown): x is Fail => x !== null && typeof x === 'object' && 'reason' in x;

/** Exactly one source; the bytes, their sha256 and count; the cap when set. */
async function clip(session: Session, a: { audio_path?: string | undefined; audio_base64?: string | undefined }): Promise<{ bytes: Buffer; sha: string } | Fail> {
  if ((a.audio_path === undefined) === (a.audio_base64 === undefined)) {
    return { reason: 'bad_audio_input', body: 'exactly one of audio_path and audio_base64' };
  }
  const cap = session.runtime.audioMaxBytes;
  let bytes: Buffer;
  if (a.audio_path !== undefined) {
    try {
      // stat first: a FIFO or a device is never opened, and a file over the cap is never read.
      const st = await stat(a.audio_path);
      if (!st.isFile()) return { reason: 'bad_audio_input', body: 'audio_path is not a regular file' };
      if (cap !== null && st.size > cap) return { reason: 'audio_too_large', body: { bytes: st.size, audio_max_bytes: cap } };
      bytes = await readFile(a.audio_path);
    } catch (e) {
      return { reason: 'bad_audio_input', body: (e as Error).message };
    }
  } else {
    const b64 = a.audio_base64!.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) return { reason: 'bad_audio_input', body: 'audio_base64 is not base64' };
    bytes = Buffer.from(b64, 'base64');
  }
  if (bytes.length === 0) return { reason: 'bad_audio_input', body: 'the clip is empty' };
  if (cap === null) session.logOnce('audio_max_bytes not set: clip size not checked');
  else if (bytes.length > cap) return { reason: 'audio_too_large', body: { bytes: bytes.length, audio_max_bytes: cap } };
  return { bytes, sha: createHash('sha256').update(bytes).digest('hex') };
}

function index(io: SessionIo, m: LiveMessage | null = io.last(LIBRARY_TOPIC)): LibraryIndex | null {
  return m === null ? null : parseIndex(m.payload.toString('utf8'));
}

/** The Define's language: given, else the boat's, else English (reported). */
function langOf(given: string | undefined, idx: LibraryIndex | null): { lang: string; lang_source: 'given' | 'boat_lang' | 'fallback_en' } {
  if (given !== undefined) return { lang: given, lang_source: 'given' };
  if (idx?.boat_lang) return { lang: idx.boat_lang, lang_source: 'boat_lang' };
  return { lang: FALLBACK_LANG, lang_source: 'fallback_en' };
}

/** The Voice's reply; an own shadow refusal seen with it is reported as shadow_refusal, with its reason. */
const reply = (o: NodeOutcome): unknown =>
  o.kind === 'reply'
    ? o.shadow === undefined
      ? o.reply
      : { ...o.reply, shadow_refusal: refusalJson(o.shadow) }
    : o.kind === 'no_reply'
      ? { r: 'no_reply', op: o.op }
      : null;

/** A step that did not end applied/unchanged, as a failure result; null when it did. */
function notDone(o: NodeOutcome, body: Record<string, unknown>): CallToolResult | null {
  switch (o.kind) {
    case 'reply':
      return o.reply.r === 'applied' || o.reply.r === 'unchanged' ? null : failure({ reason: o.reply.why ?? o.reply.r, body: { ...body, reply: reply(o) } });
    case 'no_reply':
      return failure({ reason: 'no_reply', body: { ...body, op: o.op } });
    case 'refused':
      return failure({ reason: 'refused', body: { ...body, refusal: refusalJson(o.refusal) } });
    case 'not_sent':
      return failure({ reason: o.reason, body: o.body === undefined ? body : { ...body, why: o.body } });
    case 'relay':
      return relayFailure(o.failure);
  }
}

/** The langs the index holds for id, for the unknown_id note. */
function langsOf(idx: LibraryIndex | null, id: string): string[] {
  return idx === null ? [] : idx.entries.filter((e) => e.id === id).map((e) => e.lang);
}

/** One write session on the chosen path: the gate, the record, the signer, then fn. */
async function writeSession(
  session: Session,
  signal: AbortSignal,
  filters: string[],
  fn: (io: SessionIo, w: NodeWriter) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  const g = await session.gateSession();
  if (!g.ok) return failure({ reason: g.reason });
  const boat = session.selectedBoat;
  if (boat === null) return failure({ reason: 'no_boat_selected' });
  let recordText: string | null;
  try {
    recordText = await session.boatRecord(boat);
  } catch (e) {
    return failure({ reason: 'boat_record_unavailable', body: e instanceof Error ? e.message : String(e) });
  }
  const record = HeldRecord.parse(recordText);
  const wr = await session.writer();
  const waitMs = session.deps.writeAckWaitMs ?? WRITE_ACK_WAIT_MS;
  const r = await session.readBoat<CallToolResult>({
    filters: [RESP_FILTER, REFUSAL_FILTER, ...filters],
    signal,
    session: async (io) => {
      const ctx = signContext(io, boat, record, wr);
      return fn(io, NodeWriter.over(io, ctx, waitMs, (sign) => signWithRetry(io, ctx, sign)));
    },
  });
  if (!r.ok) return r.kind === 'gate' ? failure({ reason: r.reason }) : relayFailure(r);
  return r.rest ?? failure({ reason: 'network', body: 'no result' });
}

interface DefineArgs {
  id: string;
  lang?: string | undefined;
  text: string;
  severity?: 'caution' | 'warning' | undefined;
  target?: string | undefined;
  expires_ms?: number | undefined;
  audio_path?: string | undefined;
  audio_base64?: string | undefined;
}

/** The local checks of a Define (the Voice checks again). */
async function prepare(session: Session, a: DefineArgs): Promise<{ text: string; bytes: Buffer; sha: string } | Fail> {
  const t = textCheck(a.text);
  if (!t.ok) return { reason: t.why };
  if (a.target !== undefined && targetCheck(a.target) !== null) return { reason: 'bad_target' };
  const c = await clip(session, a);
  if (isFail(c)) return c;
  return { text: t.text, ...c };
}

async function defineIn(
  io: SessionIo,
  w: NodeWriter,
  a: DefineArgs,
  p: { text: string; bytes: Buffer; sha: string },
): Promise<{ bad: CallToolResult | null; body: Record<string, unknown> }> {
  const idx = index(io);
  const l = langOf(a.lang, idx);
  const fields = {
    id: a.id,
    lang: l.lang,
    text: p.text,
    ...(a.severity !== undefined ? { severity: a.severity } : {}),
    ...(a.target !== undefined ? { target: a.target } : {}),
    ...(a.expires_ms !== undefined ? { expires_ms: a.expires_ms } : {}),
    audio_sha256: p.sha,
    audio_bytes: p.bytes.length,
  };
  const out = await w.define(fields, p.bytes);
  const body: Record<string, unknown> = { id: a.id, ...l, boat_lang: idx?.boat_lang ?? null, audio_sha256: p.sha, audio_bytes: p.bytes.length };
  if (l.lang_source === 'fallback_en') body['lang_note'] = 'the Voice published no boat language; the entry is defined in English';
  // awaiting_audio is the Define's step, not its end: the audio reply is.
  const bad = out.audio === null ? notDone(out.define, body) : notDone(out.audio, { ...body, define: reply(out.define) });
  return { bad, body: { ...body, define: reply(out.define), audio: out.audio === null ? null : reply(out.audio) } };
}

export async function messageDefine(session: Session, a: DefineArgs, signal: AbortSignal): Promise<CallToolResult> {
  const p = await prepare(session, a);
  if (isFail(p)) return failure(p);
  return writeSession(session, signal, [LIBRARY_TOPIC], async (io, w) => {
    const d = await defineIn(io, w, a, p);
    return d.bad ?? ok(d.body);
  });
}

function speakResult(o: NodeOutcome, id: string, idx: LibraryIndex | null, extra: Record<string, unknown> = {}): CallToolResult {
  const body: Record<string, unknown> = { id, ...extra };
  if (o.kind === 'reply' && o.reply.why === 'unknown_id') {
    body['langs'] = langsOf(idx, id);
    body['boat_lang'] = idx?.boat_lang ?? null;
    body['note'] = LANG_NOTE;
  }
  return notDone(o, body) ?? ok({ ...body, speak: reply(o) });
}

interface SpeakArgs {
  id?: string | undefined;
  target?: string | undefined;
  parts?: { id: string; target?: string | undefined }[] | undefined;
  chime?: boolean | undefined;
}

/**
 * One stored message, or several parts started at the same instant on their own Voices
 * (one Speak: one floor admission, one start_at). chime false plays no chime. parts and
 * chime false are sent only to a master whose library index announces them
 * (speak_options): an older master would speak one part, or chime, and say nothing.
 */
export async function messageSpeak(session: Session, a: SpeakArgs, signal: AbortSignal): Promise<CallToolResult> {
  const multi = a.parts !== undefined;
  if (multi === (a.id !== undefined) || (multi && a.target !== undefined) || (multi && a.parts!.length === 0)) {
    return failure({ reason: 'bad_speak_input', body: 'either id (with an optional target) or a non-empty parts' });
  }
  const needs = [...(multi ? ['parts'] : []), ...(a.chime === false ? ['chime'] : [])];
  return writeSession(session, signal, [LIBRARY_TOPIC], async (io, w) => {
    const idx = index(io);
    const announced = idx?.speak_options ?? [];
    const missing = needs.filter((n) => !announced.includes(n));
    if (missing.length > 0) return failure({ reason: 'speak_option_needs_update', body: { missing, speak_options: announced } });
    const opts = a.chime === false ? { chime: false as const } : {};
    if (multi) {
      // The Voice names no part in a refusal: the body is the parts as asked.
      const o = await w.speak({ parts: a.parts!, ...opts });
      return notDone(o, { parts: a.parts }) ?? ok({ parts: a.parts, speak: reply(o) });
    }
    const o = await w.speak({ ...(a.target === undefined ? { id: a.id! } : { id: a.id!, target: a.target }), ...opts });
    return speakResult(o, a.id!, idx);
  });
}

export async function messageDelete(session: Session, a: { id: string; lang?: string | undefined }, signal: AbortSignal): Promise<CallToolResult> {
  return writeSession(session, signal, [], async (_io, w) => {
    const o = await w.del(a.lang === undefined ? { id: a.id } : { id: a.id, lang: a.lang });
    return notDone(o, { id: a.id }) ?? ok({ id: a.id, delete: reply(o) });
  });
}

const asReceived = (m: LiveMessage | null): unknown => {
  if (m === null) return null;
  const t = m.payload.toString('utf8');
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
};

export async function messageList(session: Session, signal: AbortSignal): Promise<CallToolResult> {
  const r = await session.readBoat<CallToolResult>({
    filters: [LIBRARY_TOPIC, STORAGE_TOPIC],
    signal,
    session: async (io) => ok({ library: asReceived(io.last(LIBRARY_TOPIC)), storage: asReceived(io.last(STORAGE_TOPIC)) }),
  });
  if (!r.ok) return r.kind === 'gate' ? failure({ reason: r.reason }) : relayFailure(r);
  return r.rest ?? failure({ reason: 'network', body: 'no result' });
}

/** Every addressed Voice is in the entry's held_by (ASCII case-insensitive). */
function heldBy(idx: LibraryIndex | null, id: string, lang: string): string[] {
  const e = idx?.entries.find((x) => x.id === id && x.lang === lang);
  return e === undefined ? [] : e.held_by;
}
const missingOf = (addressed: string[], held: string[]): string[] => {
  const h = new Set(held.map((x) => x.toLowerCase()));
  return addressed.filter((a) => !h.has(a.toLowerCase()));
};

export async function sayNow(
  session: Session,
  a: Omit<DefineArgs, 'id' | 'expires_ms'>,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const missingKeys = [
    ...(session.runtime.sayNowExpiryMs === null ? ['say_now_expiry_ms'] : []),
    ...(session.runtime.audioMaxBytes === null ? ['audio_max_bytes'] : []),
  ];
  if (missingKeys.length > 0) return failure({ reason: 'say_now_not_configured', body: missingKeys });
  const expiry = session.runtime.sayNowExpiryMs!;
  const now = session.deps.now ?? Date.now;
  const id = `say_now_${randomUUID().replaceAll('-', '')}`;
  const args: DefineArgs = { ...a, id };
  const p = await prepare(session, args);
  if (isFail(p)) return failure(p);
  return writeSession(session, signal, [LIBRARY_TOPIC], async (io, w) => {
    // The addressed set is resolved again from the live roster at every step, as the master resolves
    // it at Speak time (node_service.cpp speak → resolve_targets over its roster); the Voices a
    // master refusal names as lacking stay in it.
    const lacking = new Set<string>();
    const target = a.target ?? 'all';
    const resolve = (): string[] => {
      const r = resolveTargets(target, voiceNodes(io.voices()));
      for (const l of lacking) if (!r.some((x) => x.toLowerCase() === l)) r.push(l);
      return r;
    };
    let addressed = resolve();
    if (addressed.length === 0) return failure({ reason: 'no_target', body: { target } });
    const expires_ms = now() + expiry;
    const d = await defineIn(io, w, { ...args, expires_ms }, p);
    if (d.bad !== null) return d.bad;
    const lang = d.body['lang'] as string;
    let idx = index(io);
    let held = heldBy(idx, id, lang);
    // One abort listener for the whole wait, removed at its end.
    let onAbort = (): void => undefined;
    const aborted = new Promise<null>((r) => {
      onAbort = () => r(null);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      for (;;) {
        addressed = resolve();
        if (signal.aborted) break;
        if (missingOf(addressed, held).length === 0) {
          // require_held: the master speaks only when every Voice it resolves holds the clip (W3 F4).
          const o = await w.speak({ id, require_held: true });
          if (!(o.kind === 'reply' && o.reply.why === 'not_held')) {
            return speakResult(o, id, idx, { id, expires_ms, addressed, held_by: held, ...d.body });
          }
          for (const l of o.reply.lacking ?? []) lacking.add(l.toLowerCase());
        }
        const left = expires_ms - now();
        if (left <= 0) break;
        const m = await Promise.race([io.next((x) => x.topic === LIBRARY_TOPIC, left), aborted]);
        if (m === null) break;
        idx = index(io, m) ?? idx;
        held = heldBy(idx, id, lang);
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    addressed = resolve();
    const missing = missingOf(addressed, held);
    const base = { id, expires_ms, addressed, held_by: held, ...d.body };
    return failure({ reason: signal.aborted ? 'cancelled' : 'not_held_in_time', body: { ...base, missing } });
  });
}

export function registerMessageTools(server: McpServer, session: Session): void {
  const defineShape = {
    id: z.string().regex(/^[a-z0-9_]+$/),
    lang: z.string().min(1).optional(),
    text: z.string(),
    severity,
    target: z.string().optional(),
    expires_ms: z.number().int().nonnegative().optional(),
    ...audio,
  };
  server.registerTool(
    'message_define',
    {
      description:
        "Stores a message (text and its MP3 clip) in the boat's library under id and language; the master Voice copies it to " +
        'the other Voices. lang defaults to the boat language the Voice publishes, else English. Owner only.',
      inputSchema: z.object(defineShape),
    },
    async (a, ctx: ServerContext) => messageDefine(session, a, ctx.mcpReq.signal),
  );
  server.registerTool(
    'message_speak',
    {
      description:
        "Speaks a stored message on the Voices of its target (or the given one), in the boat's language. " +
        'Or, with parts instead of id, speaks several stored messages at the same instant, each on its own Voices ' +
        '(target per part; one Voice in two parts is refused). chime false plays no chime before the clips. ' +
        'parts and chime need a Voice that announces them. Owner only.',
      inputSchema: z.object({
        id: z.string().regex(/^[a-z0-9_]+$/).optional(),
        target: z.string().optional(),
        parts: z.array(z.object({ id: z.string().regex(/^[a-z0-9_]+$/), target: z.string().optional() })).optional(),
        chime: z.boolean().optional(),
      }),
    },
    async (a, ctx: ServerContext) => messageSpeak(session, a, ctx.mcpReq.signal),
  );
  server.registerTool(
    'message_list',
    {
      description: withFields(
        "The boat's message library index and its storage notice, as the master Voice publishes them. " +
          'library {v, entries[], boat_lang?}. Each entry: id, lang, text, severity, target; expires_ms (epoch ms); bytes, ' +
          'audio_sha256; defined_ms; kid, the signer, or "unsigned"; held_by[] (the Voices that hold the clip). ' +
          'storage: library_bytes, entries; cap_bytes and warn_percent, only when set; near_full, full.',
      ),
      inputSchema: z.object({}),
    },
    async (_a, ctx: ServerContext) => messageList(session, ctx.mcpReq.signal),
  );
  server.registerTool(
    'message_delete',
    {
      description: 'Deletes a stored message: one language, or every language of the id. Owner only.',
      inputSchema: z.object({ id: z.string().regex(/^[a-z0-9_]+$/), lang: z.string().min(1).optional() }),
    },
    async (a, ctx: ServerContext) => messageDelete(session, a, ctx.mcpReq.signal),
  );
  server.registerTool(
    'say_now',
    {
      description:
        'Defines a one-off message with an expiry and speaks it once every addressed Voice holds the clip; never a partial ' +
        'Speak. Needs say_now_expiry_ms and audio_max_bytes in config.json. Owner only.',
      inputSchema: z.object({ text: z.string(), lang: z.string().min(1).optional(), severity, target: z.string().optional(), ...audio }),
    },
    async (a, ctx: ServerContext) => sayNow(session, a, ctx.mcpReq.signal),
  );
}
