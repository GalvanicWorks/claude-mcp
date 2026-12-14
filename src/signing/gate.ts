// Doc 3321 Q3, Q6 SIGNING GATE, Q8 SIGN FACTS (lead decisions D1, D2). Port
// of galvanic/packages/gw_signed_write/lib/src/gate.dart, line for line.
//
// G-status: the target's /status, retained or live, lists
// features.signed_write_verify >= 1 and carries boot_epoch.
//
// U-proof (U-doors only): the Voice whose handler acts runs the firmware that
// sent the facts. Either (A) own broker: the /status came on the session
// connection and its cpu_id equals the cpu id of the mTLS leaf CN that
// connection accepted, or (B) live: the /status came on the session
// connection with RETAIN clear. A proof is tied to the connection that
// produced it: it carries the session's connect generation and is void when
// the generation changes.
//
// Author: Piero Zucchelli

import { DoorClass } from './doors.js';
import { isUuidForm } from './encoding.js';
import { canonicalSerial, isVoiceSerial } from './serial.js';

function isMap(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function intOrNull(m: Record<string, unknown>, key: string): number | null {
  const v = Object.prototype.hasOwnProperty.call(m, key) ? m[key] : undefined;
  return typeof v === 'number' && Number.isInteger(v) ? v : null;
}

/**
 * Whether status is the broker host's own /status: its cpu_id equals the cpu
 * id of the leaf CN the connection accepted. False when leafCpuId is null
 * (the relay: WSS has no leaf pin).
 */
export function ownBrokerStatus(status: Record<string, unknown>, leafCpuId: string | null): boolean {
  const cpu = status['cpu_id'];
  return (
    leafCpuId !== null &&
    leafCpuId.length > 0 &&
    typeof cpu === 'string' &&
    cpu.toLowerCase() === leafCpuId.toLowerCase()
  );
}

/** One /status of a Voice as received (Q8). */
export class StatusObservation {
  readonly status: Record<string, unknown>;
  readonly retained: boolean;
  /** Delivered on the session connection. */
  readonly fromSession: boolean;
  /** The cpu id of the session's accepted leaf CN, null over the relay. */
  readonly sessionBrokerCpu: string | null;
  /** The session's connect generation when this arrived. */
  readonly connectGeneration: number;

  constructor(o: {
    status: Record<string, unknown>;
    retained: boolean;
    fromSession: boolean;
    sessionBrokerCpu: string | null;
    connectGeneration: number;
  }) {
    this.status = o.status;
    this.retained = o.retained;
    this.fromSession = o.fromSession;
    this.sessionBrokerCpu = o.sessionBrokerCpu;
    this.connectGeneration = o.connectGeneration;
  }

  /** Q8: a U-proof comes only from a session event that is live or is the broker host's own /status. */
  get givesUProof(): boolean {
    return this.fromSession && (!this.retained || ownBrokerStatus(this.status, this.sessionBrokerCpu));
  }
}

/** What a sender knows about one Voice for signing (Q8 signFacts). */
export class SignFacts {
  readonly bootEpoch: string | null;
  /** features.signed_write_verify; 0 when absent. */
  readonly signedWriteVerify: number;
  /** features.crew_keys; 0 when absent. */
  readonly crewKeys: number;
  readonly isMaster: boolean;
  /** app_requires.signed_writes >= 1 in the same /status (design C10). */
  readonly enforces: boolean;
  /** The connect generation of the session that gave the U-proof, or null. */
  readonly uProofGeneration: number | null;

  constructor(
    o: {
      bootEpoch?: string | null;
      signedWriteVerify?: number;
      crewKeys?: number;
      isMaster?: boolean;
      enforces?: boolean;
      uProofGeneration?: number | null;
    } = {},
  ) {
    this.bootEpoch = o.bootEpoch ?? null;
    this.signedWriteVerify = o.signedWriteVerify ?? 0;
    this.crewKeys = o.crewKeys ?? 0;
    this.isMaster = o.isMaster ?? false;
    this.enforces = o.enforces ?? false;
    this.uProofGeneration = o.uProofGeneration ?? null;
  }

  /** G-status (Q3). */
  get gStatus(): boolean {
    return this.signedWriteVerify >= 1 && (this.bootEpoch?.length ?? 0) > 0;
  }

  /** The U-proof holds on the session of connectGeneration. */
  uProofOn(connectGeneration: number): boolean {
    return this.uProofGeneration === connectGeneration;
  }

  /**
   * The facts after obs, the newest /status of this Voice, retained or live
   * (Q8). A U-proof is set from an observation that gives one; an observation
   * that gives none keeps an earlier proof only while it reports the same
   * boot_epoch and signed_write_verify.
   */
  observe(obs: StatusObservation): SignFacts {
    const s = obs.status;
    const epoch = typeof s['boot_epoch'] === 'string' ? (s['boot_epoch'] as string) : null;
    const f = s['features'];
    const v = isMap(f) ? (intOrNull(f, 'signed_write_verify') ?? 0) : 0;
    const ck = isMap(f) ? (intOrNull(f, 'crew_keys') ?? 0) : 0;
    const master = s['is_master'] === true;
    const ar = s['app_requires'];
    const sw = isMap(ar) ? intOrNull(ar, 'signed_writes') : null;
    const enforces = sw !== null && sw >= 1;
    let proof: number | null = null;
    if (obs.givesUProof) {
      proof = obs.connectGeneration;
    } else if (epoch === this.bootEpoch && v === this.signedWriteVerify) {
      proof = this.uProofGeneration;
    }
    return new SignFacts({
      bootEpoch: epoch,
      signedWriteVerify: v,
      crewKeys: ck,
      isMaster: master,
      enforces,
      uProofGeneration: proof,
    });
  }

  static fromObservation(obs: StatusObservation): SignFacts {
    return new SignFacts().observe(obs);
  }
}

export class GateVerdict {
  private constructor(
    readonly sign: boolean,
    /** A short reason for the debug line. */
    readonly why: string,
    /** A U-door write found G-status but no U-proof: hold it and ask the acting Voice for publish_status. */
    readonly uProofMissing: boolean = false,
    /** The cause passes by itself: hold the write and try again, never send it unsigned for it. */
    readonly transient: boolean = false,
    /** The target does not list signed_write_verify >= 1: older firmware, today's bytes. */
    readonly targetDoesNotVerify: boolean = false,
  ) {}

  static readonly signIt = new GateVerdict(true, 'signed');

  static unsigned(
    why: string,
    o: { uProofMissing?: boolean; transient?: boolean; targetDoesNotVerify?: boolean } = {},
  ): GateVerdict {
    return new GateVerdict(false, why, o.uProofMissing ?? false, o.transient ?? false, o.targetDoesNotVerify ?? false);
  }

  /** The gate does not hold and will not by itself. */
  get permanent(): boolean {
    return !this.sign && !this.transient;
  }
}

/**
 * Design B3: the key a write is signed with — listed (the account's person
 * key, listed in the held record), attested (listed by the account's GW
 * person-key attestation), crewLocal (this computer's crew-local key).
 */
export type KeyKind = 'listed' | 'attested' | 'crewLocal';
export const KEY_KINDS: readonly KeyKind[] = ['listed', 'attested', 'crewLocal'];

/**
 * Doc 3321 Q6 SIGNING GATE: a write is signed only when (a) the current kid
 * is registered, (b) the Q3 gate holds — G-status of target, plus for a
 * U-door a U-proof on connectGeneration (and, for sail_inventory, the target
 * is the session broker's host and its own /status says is_master) — (c) the
 * session boat is the held record's boat, and (d) the kid is in the held
 * record's keys. The target serial must be in the record's devices.
 */
export function signingGate(a: {
  door: DoorClass;
  keyRegistered: boolean;
  target: SignFacts | null;
  connectGeneration: number;
  onHeldBoat: boolean;
  kidListed: boolean;
  targetListed: boolean;
  targetIsSessionHost?: boolean;
  onHeldBoatTransient?: boolean;
  keyKind?: KeyKind;
}): GateVerdict {
  const keyKind = a.keyKind ?? 'listed';
  const listed = keyKind === 'listed';
  const target = a.target;
  if (!a.door.signed) return GateVerdict.unsigned('not a signed door');
  if (target !== null && target.signedWriteVerify < 1) {
    return GateVerdict.unsigned('target without signed_write_verify', { targetDoesNotVerify: true });
  }
  if (keyKind !== 'crewLocal' && !a.keyRegistered) return GateVerdict.unsigned('key not registered');
  if (!a.onHeldBoat) {
    return a.onHeldBoatTransient
      ? GateVerdict.unsigned('session boat not known yet', { transient: true })
      : GateVerdict.unsigned("not on the held record's boat");
  }
  if (listed && !a.kidListed) return GateVerdict.unsigned('kid not in the held record');
  if (listed && !a.targetListed) return GateVerdict.unsigned('target not in the held record');
  if (target === null) return GateVerdict.unsigned('no facts for the target', { transient: true });
  if (!target.gStatus) return GateVerdict.unsigned('target without boot_epoch', { transient: true });
  if (!listed && target.crewKeys < 1) {
    return GateVerdict.unsigned('target without crew_keys (an attested or crew-local key is not known there)');
  }
  switch (a.door.udoor) {
    case null:
      return GateVerdict.signIt;
    case 'sailInventory':
      if (!(a.targetIsSessionHost ?? false) || !target.isMaster) {
        return GateVerdict.unsigned('sail_inventory toward a host that is not master');
      }
      break;
    case 'setChannel':
      break;
  }
  if (!target.uProofOn(a.connectGeneration)) {
    return GateVerdict.unsigned('U-door without a U-proof', { uProofMissing: true, transient: true });
  }
  return GateVerdict.signIt;
}

/** Q3: a set_channel copy is signed only inside a signed outer command, and only when the copy's own target passes G-status. */
export function signCopy(a: { outerSigned: boolean; copyTarget: SignFacts | null }): boolean {
  return a.outerSigned && (a.copyTarget?.gStatus ?? false);
}

const KID43 = /^[A-Za-z0-9_-]{43}$/;

/**
 * Q3 widened copy shape, sender side: a_target in canonical form and equal to
 * the copy's device_id, a_boat and a_epoch in UUID form, a_kid 43 base64url
 * characters (set_channel_decision.h `copy_envelope_is_bounded`).
 */
export function copyAuthAdmissible(a: {
  deviceId: string;
  target: string;
  boat: string;
  kid: string;
  epoch: string;
}): boolean {
  return (
    isVoiceSerial(a.deviceId) &&
    isVoiceSerial(a.target) &&
    canonicalSerial(a.target) === a.deviceId &&
    isUuidForm(a.boat) &&
    isUuidForm(a.epoch) &&
    KID43.test(a.kid)
  );
}
