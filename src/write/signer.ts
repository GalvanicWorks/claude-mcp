// Doc 0132 WP-C6: the connector's signed writes (Doc 3321), the listed-key
// path of the app's WriteSigner (galvanic lib/core/services/signing/
// write_signer.dart: signMqtt / _signMqtt :654-780, _signCopies :834-864,
// restHeader :875-950, _target :620-630, _enforced / _targetEnforced /
// _judgedAlone :405-428, _permanent :444-451, isCrewPhoneReset :271-289).
//
// Not ported, because the connector holds no such key: crew-local and
// attested keys (_choose kinds other than listed), the holder_pub / key_att /
// crew_pub members, _signCrewAdd. The account's person key signs every
// write it signs, as the app's listed key does.
//
// Author: Piero Zucchelli

import { classifyMqtt, classifyRest, DoorClass } from '../signing/doors.js';
import { copyAuthAdmissible, signCopy, type SignFacts, signingGate } from '../signing/gate.js';
import { CounterExhausted, type PersonKeyStore } from '../signing/key_store.js';
import type { PersonKey } from '../signing/person_key.js';
import type { HeldRecord } from '../signing/record.js';
import { mqttUnsigned, restUnsigned } from '../signing/format.js';
import { canonicalSerial } from '../signing/serial.js';
import { type DartValue, dartJsonDecode, dartJsonEncode } from './dart_json.js';

export type SignOutcome =
  | { kind: 'signed'; payload: string; kid: string; ctr: number; door: string; target: string }
  | { kind: 'signedRest'; header: string; kid: string; ctr: number; door: string; target: string }
  /** The body goes as built (MQTT) or without a header (REST). */
  | { kind: 'unsignedAllowed'; why: string }
  /** Nothing goes now (a transient cause). */
  | { kind: 'notNow'; why: string; requestStatusOf?: string }
  /** Nothing goes: the Voices that judge the write enforce and the gate fails for good. */
  | { kind: 'blocked'; why: string };

export interface SignContext {
  /** The selected boat (the relay session's boat). */
  boat: string;
  /** getBoatRecord, parsed. */
  record: HeldRecord | null;
  /** The account's person key on this computer; null when none is made yet. */
  key: PersonKey | null;
  store: PersonKeyStore | null;
  registered: boolean;
  /** The facts of a Voice (lowercase id) from this session's /status observations. */
  facts(voiceId: string): SignFacts | null;
  connectGeneration: number;
  /** The master a LIVE /status of this session names (the app's _relayMasterId, mqtt_service.dart:1884-1892). */
  sessionHost: string | null;
  /** The boat's authority: the master of the session (retained or live). */
  authority: string | null;
  /** Some Voice of the session reports app_requires.signed_writes >= 1. */
  enforcedBySession: boolean;
}

/** write_signer.dart:265: the crew upsert topic. */
export const CREW_ADD_TOPIC = 'gw/v1/crew/add';

/** write_signer.dart:273: a crew/add with crew_pub "" is signed as the captain's door. */
export const CREW_PHONE_RESET_DOOR = new DoorClass({ door: 'crew/add', need: 'captain' });

/** write_signer.dart:276-286. */
export function isCrewPhoneReset(topic: string, payload: string): boolean {
  if (topic !== CREW_ADD_TOPIC) return false;
  try {
    const j: unknown = JSON.parse(payload);
    const m = j !== null && typeof j === 'object' ? (j as Record<string, unknown>)['member'] : undefined;
    return m !== null && typeof m === 'object' && !Array.isArray(m) && (m as Record<string, unknown>)['crew_pub'] === '';
  } catch {
    return false;
  }
}

/** The door of an MQTT write as the signer judges it. */
export function mqttDoor(topic: string, payload: string): DoorClass {
  return isCrewPhoneReset(topic, payload) ? CREW_PHONE_RESET_DOOR : classifyMqtt(topic, payload);
}

/** write_signer.dart:611-618 _namedVoice. */
function namedVoice(p: string[]): string | null {
  if (p.length >= 4 && p[0] === 'gw' && p[1] === 'v1' && p[2] === 'galvanicvoice') {
    return p[3] === 'local' ? null : (p[3] ?? '').toLowerCase();
  }
  if (p.length === 4 && p[0] === 'galvanicvoice') return (p[1] ?? '').toLowerCase();
  return null;
}

const isLocal = (p: string[]): boolean => p.length >= 4 && p[0] === 'gw' && p[1] === 'v1' && p[2] === 'galvanicvoice' && p[3] === 'local';

/** write_signer.dart:620-630 _target. */
function targetOf(ctx: SignContext, topic: string, door: DoorClass): string | null {
  const p = topic.split('/');
  const host = ctx.sessionHost;
  if (isLocal(p)) return host;
  const named = namedVoice(p);
  if (named !== null) return named;
  if (door.udoor === 'sailInventory') return host;
  if (topic === 'gw/v1/config/fleet') return host ?? ctx.authority;
  return ctx.authority;
}

const onBoat = (ctx: SignContext, boat: string): boolean => boat === ctx.boat;

/** write_signer.dart:405-406 _enforced. */
function enforcedBoat(ctx: SignContext): boolean {
  const r = ctx.record;
  return ctx.enforcedBySession || (r !== null && r.enforced && onBoat(ctx, r.boatUuid));
}

/** write_signer.dart:412-414 _targetEnforced. */
function targetEnforced(ctx: SignContext, target: string, f: SignFacts | null): boolean {
  const r = ctx.record;
  return (f?.enforces ?? false) || (r !== null && r.enforced && onBoat(ctx, r.boatUuid) && r.listsDevice(target));
}

/** write_signer.dart:419-424 _judgedAlone. */
function judgedAlone(topic: string, f: SignFacts | null): boolean {
  const p = topic.split('/');
  if (namedVoice(p) !== null) return true;
  return isLocal(p) && !(f?.isMaster ?? false);
}

/** write_signer.dart:444-451 _permanent. */
function permanent(why: string, enforced: boolean): SignOutcome {
  return enforced ? { kind: 'blocked', why } : { kind: 'unsignedAllowed', why };
}

/** write_signer.dart:654-667 signMqtt: an onlyWhenEnforced door is never held on a boat that is not enforced. */
export async function signMqtt(ctx: SignContext, topic: string, payload: string): Promise<SignOutcome> {
  const out = await signMqttInner(ctx, topic, payload);
  if (out.kind !== 'notNow' || !classifyMqtt(topic, payload).onlyWhenEnforced) return out;
  if (enforcedBoat(ctx)) return out;
  return { kind: 'unsignedAllowed', why: `a door only on an enforced boat: ${out.why}` };
}

async function signMqttInner(ctx: SignContext, topic: string, payload: string): Promise<SignOutcome> {
  let enforced = ctx.enforcedBySession;
  try {
    const door = mqttDoor(topic, payload);
    // A crew/add that is not a reset: the app's _signCrewAdd needs a crew-local key (not held here).
    if (!door.signed) return { kind: 'unsignedAllowed', why: 'not a signed door' };
    const target = targetOf(ctx, topic, door);
    const tf = target === null ? null : ctx.facts(target);
    const record = ctx.record;
    enforced = enforcedBoat(ctx);
    const alone = judgedAlone(topic, tf);
    if (alone && target !== null) enforced = targetEnforced(ctx, target, tf);
    if (target === null) {
      // write_signer.dart:683-694: a sail_inventory with no session Voice yet asks the authority.
      return door.udoor === 'sailInventory' && ctx.authority !== null
        ? { kind: 'notNow', why: 'no target Voice yet', requestStatusOf: ctx.authority }
        : { kind: 'notNow', why: 'no target Voice yet' };
    }
    if (tf === null) return { kind: 'notNow', why: 'no facts for the target yet' };
    if (ctx.boat.length === 0) return { kind: 'notNow', why: 'session boat not known yet' };
    if (tf.signedWriteVerify < 1) return { kind: 'unsignedAllowed', why: 'target does not verify' };
    const key = ctx.key;
    const store = ctx.store;
    // write_signer.dart:717-721 / :905-908: no key on this computer.
    if (key === null || store === null) return permanent('no key on this handset', enforced);
    const verdict = signingGate({
      door,
      keyRegistered: ctx.registered,
      target: tf,
      connectGeneration: ctx.connectGeneration,
      onHeldBoat: record !== null && onBoat(ctx, record.boatUuid),
      onHeldBoatTransient: false,
      kidListed: record?.kids.has(key.kid) ?? false,
      targetListed: (record?.listsDevice(target) ?? false) || (!alone && enforced && !tf.enforces),
      targetIsSessionHost: ctx.sessionHost !== null && target === ctx.sessionHost,
      keyKind: 'listed',
    });
    if (!verdict.sign || record === null) {
      if (verdict.targetDoesNotVerify) return { kind: 'unsignedAllowed', why: verdict.why };
      if (verdict.transient) {
        return verdict.uProofMissing ? { kind: 'notNow', why: verdict.why, requestStatusOf: target } : { kind: 'notNow', why: verdict.why };
      }
      return permanent(verdict.why, enforced);
    }
    // The outer counter first, then each copy's (write_signer.dart:755-763).
    const ctr = await store.nextCounter(key.kid);
    let body = payload;
    if (door.udoor === 'setChannel') body = await signCopies(ctx, store, body, key, record);
    const u = mqttUnsigned({
      topic,
      body,
      auth: { target: canonicalSerial(target), boat: record.boatUuid, kid: key.kid, counter: ctr, epoch: tf.bootEpoch ?? '' },
    });
    if (u === null) return permanent('the body cannot carry a signature', enforced);
    return { kind: 'signed', payload: u.signWith(key), kid: key.kid, ctr, door: door.door ?? '', target };
  } catch (e) {
    if (e instanceof CounterExhausted) return permanent('key rotation needed', enforced);
    return permanent(`signing failed: ${String(e)}`, enforced);
  }
}

/** write_signer.dart:834-864 _signCopies. */
async function signCopies(ctx: SignContext, store: PersonKeyStore, body: string, key: PersonKey, record: HeldRecord): Promise<string> {
  const j = dartJsonDecode(body);
  if (!(j instanceof Map) || !Array.isArray(j.get('copies'))) return body;
  let changed = false;
  for (const c of j.get('copies') as DartValue[]) {
    if (!(c instanceof Map) || typeof c.get('device_id') !== 'string' || !(c.get('payload') instanceof Map)) continue;
    const id = c.get('device_id') as string;
    const f = ctx.facts(id.toLowerCase());
    if (!signCopy({ outerSigned: true, copyTarget: f }) || !record.listsDevice(id)) continue;
    const target = canonicalSerial(id);
    const epoch = f?.bootEpoch ?? '';
    if (!copyAuthAdmissible({ deviceId: id, target, boat: record.boatUuid, kid: key.kid, epoch })) continue;
    const ctr = await store.nextCounter(key.kid);
    const u = mqttUnsigned({
      topic: `gw/v1/galvanicvoice/${id}/cmd`,
      body: dartJsonEncode(c.get('payload') as DartValue),
      auth: { target, boat: record.boatUuid, kid: key.kid, counter: ctr, epoch },
    });
    if (u === null) continue;
    const signed = u.signWith(key);
    const copy = dartJsonDecode(signed);
    // The outer command carries the copy as a JSON object: its bytes must come back unchanged.
    if (dartJsonEncode(copy) !== signed) continue;
    c.set('payload', copy);
    changed = true;
  }
  return changed ? dartJsonEncode(j) : body;
}

/** write_signer.dart:875-950 restHeader: only the addressed Voice judges a REST write. */
export async function signRest(
  ctx: SignContext,
  a: { method: string; path: string; query: string | null; body: Uint8Array; targetId: string },
): Promise<SignOutcome> {
  let enforced = ctx.enforcedBySession;
  try {
    const door = classifyRest(a.method, a.path);
    if (!door.signed) return { kind: 'unsignedAllowed', why: 'not a signed door' };
    const target = a.targetId.toLowerCase();
    const tf = ctx.facts(target);
    const record = ctx.record;
    enforced = targetEnforced(ctx, target, tf);
    if (tf === null) return { kind: 'notNow', why: 'no facts for the target yet' };
    if (ctx.boat.length === 0) return { kind: 'notNow', why: 'session boat not known yet' };
    if (tf.signedWriteVerify < 1) return { kind: 'unsignedAllowed', why: 'target does not verify' };
    const key = ctx.key;
    const store = ctx.store;
    // write_signer.dart:717-721 / :905-908: no key on this computer.
    if (key === null || store === null) return permanent('no key on this handset', enforced);
    const verdict = signingGate({
      door,
      keyRegistered: ctx.registered,
      target: tf,
      connectGeneration: ctx.connectGeneration,
      onHeldBoat: record !== null && onBoat(ctx, record.boatUuid),
      onHeldBoatTransient: false,
      kidListed: record?.kids.has(key.kid) ?? false,
      targetListed: record?.listsDevice(target) ?? false,
      keyKind: 'listed',
    });
    if (!verdict.sign || record === null) {
      if (verdict.targetDoesNotVerify) return { kind: 'unsignedAllowed', why: verdict.why };
      if (verdict.transient) return { kind: 'notNow', why: verdict.why };
      return permanent(verdict.why, enforced);
    }
    const ctr = await store.nextCounter(key.kid);
    const u = restUnsigned({
      method: a.method,
      path: a.path,
      query: a.query,
      body: a.body,
      auth: { target: canonicalSerial(target), boat: record.boatUuid, kid: key.kid, counter: ctr, epoch: tf.bootEpoch ?? '' },
    });
    if (u === null) return permanent('the request cannot carry a signature', enforced);
    return { kind: 'signedRest', header: u.signWith(key), kid: key.kid, ctr, door: door.door ?? '', target };
  } catch (e) {
    if (e instanceof CounterExhausted) return permanent('key rotation needed', enforced);
    return permanent(`signing failed: ${String(e)}`, enforced);
  }
}
