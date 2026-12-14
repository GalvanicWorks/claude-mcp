// Doc 3321 Q6 REGISTRATION AND RE-CONFIRMATION. Port of
// galvanic/packages/gw_signed_write/lib/src/registrar.dart with one change
// for the connector (Piero, 14 Dec 2026): kid_removed means the owner
// withdrew this connector's key, so the key is NOT rotated. It is kept,
// marked withdrawn and no longer registered; later passes make no cloud call
// and nothing is signed with it (nextCounter throws KeyWithdrawn). The only
// way back is sign-out (PersonKeyStore.discard) and a new sign-in.
//
// kid_taken, bad_pub, bad_pop still rotate. A key whose counter reached
// 2^53-1 is rotated before any call and its old kid removed through the
// injected RemoveCall, best effort, as in the Dart package.
//
// Author: Piero Zucchelli

import { b64url } from './encoding.js';
import { keyLabel } from './key_label.js';
import type { PersonKeyStore } from './key_store.js';
import type { PersonKey } from './person_key.js';

/** What the registrar does with a cloud refusal reason. */
export type RefusalAction = 'rotate' | 'labelFallback' | 'keepAndRetry' | 'withdrawn';

/** The reason a registration was not accepted when no answer came from the cloud. */
export const REASON_UNREACHABLE = 'unreachable';

/** The cloud's answer for a kid the owner removed (functions/src/records/personKeys.ts:66-69). */
export const REASON_KID_REMOVED = 'kid_removed';

/**
 * kid_removed: withdrawn (the connector's divergence from the Dart package,
 * which rotates). kid_taken, bad_pub, bad_pop: the key is unusable, rotate.
 * label_too_long, label_forbidden_char: once more with the app name alone.
 * Anything else: keep the key and retry at the next trigger.
 */
export function refusalAction(reason: string): RefusalAction {
  switch (reason) {
    case REASON_KID_REMOVED:
      return 'withdrawn';
    case 'kid_taken':
    case 'bad_pub':
    case 'bad_pop':
      return 'rotate';
    case 'label_too_long':
    case 'label_forbidden_char':
      return 'labelFallback';
    default:
      return 'keepAndRetry';
  }
}

/** registerPersonKey with {pub, label, pop}: null when accepted, else the cloud's reason. A throw counts as unreachable. */
export type RegisterCall = (a: { pub: string; label: string; pop: string }) => Promise<string | null>;

/** removePersonKey with {kid}. A throw is logged and the pass goes on. */
export type RemoveCall = (kid: string) => Promise<void>;

export type RegistrarOutcome =
  /** The current key is registered. */
  | 'registered'
  /** The key was refused for a key reason; a new key was made and registered. */
  | 'rotated'
  /** The new key was refused for a key reason too: kept, unsigned, stopped. */
  | 'rotatedKeyRefused'
  /** Kept; the next trigger retries (label, bound, unreachable, anything else). */
  | 'keptForRetry'
  /** The owner withdrew the key (kid_removed): kept, nothing is signed, no further call. */
  | 'withdrawn';

export interface RegistrarResult {
  outcome: RegistrarOutcome;
  /** The kid of the key now held. */
  kid: string;
  /** The last refusal reason, null when outcome is a registration. */
  reason: string | null;
  /** The label the cloud accepted in this pass (the full label, or the app name alone after a label refusal); null when none was accepted. */
  label: string | null;
}

const WITHDRAWN_LINE = "this connector's key was withdrawn by the owner; no write is signed";

export class KeyRegistrar {
  readonly store: PersonKeyStore;
  readonly register: RegisterCall;
  readonly remove: RemoveCall | null;
  readonly appName: string;
  readonly deviceModel: string;
  /** The configuration key label_max_bytes; null: the label is not cut. */
  readonly labelMaxBytes: number | null;
  readonly log: ((line: string) => void) | null;

  constructor(o: {
    store: PersonKeyStore;
    register: RegisterCall;
    remove?: RemoveCall;
    appName: string;
    deviceModel: string;
    labelMaxBytes: number | null;
    log?: (line: string) => void;
  }) {
    this.store = o.store;
    this.register = o.register;
    this.remove = o.remove ?? null;
    this.appName = o.appName;
    this.deviceModel = o.deviceModel;
    this.labelMaxBytes = o.labelMaxBytes;
    this.log = o.log ?? null;
  }

  async #call(key: PersonKey, label: string, userUuid: string): Promise<string | null> {
    try {
      return await this.register({ pub: key.pubB64url, label, pop: b64url(key.popFor(userUuid)) });
    } catch (e) {
      this.log?.(`registerPersonKey: no answer (${String(e)})`);
      return REASON_UNREACHABLE;
    }
  }

  /** One registration of key: the full label, then the app name alone after a label refusal. */
  async #attempt(key: PersonKey, userUuid: string): Promise<{ reason: string | null; label: string }> {
    const full = keyLabel(this.appName, this.deviceModel, this.labelMaxBytes);
    const r = await this.#call(key, full, userUuid);
    if (r === null || refusalAction(r) !== 'labelFallback') return { reason: r, label: full };
    this.log?.(`registerPersonKey: label refused (${r}), retried with the app name alone`);
    const alone = keyLabel(this.appName, '', this.labelMaxBytes);
    return { reason: await this.#call(key, alone, userUuid), label: alone };
  }

  async #withdraw(kid: string): Promise<RegistrarResult> {
    await this.store.markWithdrawn(kid);
    this.log?.(WITHDRAWN_LINE);
    return { outcome: 'withdrawn', kid, reason: REASON_KID_REMOVED, label: null };
  }

  /**
   * One pass: re-confirm this account's key, rotating it at most once (on a
   * key refusal other than kid_removed, or before any call when its counter
   * is exhausted). A withdrawn key ends the pass without a call.
   */
  async confirm(a: { firebaseUid: string; userUuid: string }): Promise<RegistrarResult> {
    const key = await this.store.keyFor(a.firebaseUid);
    if (await this.store.isWithdrawn(key.kid)) {
      this.log?.(WITHDRAWN_LINE);
      return { outcome: 'withdrawn', kid: key.kid, reason: REASON_KID_REMOVED, label: null };
    }
    if (await this.store.counterExhausted(key.kid)) {
      this.log?.('registerPersonKey: the counter of this key is exhausted, rotating');
      const rotated = await this.#rotate(a.firebaseUid, a.userUuid, key.kid);
      await this.#removeOld(key.kid);
      return rotated;
    }
    const { reason: r, label } = await this.#attempt(key, a.userUuid);
    if (r === null) {
      await this.store.markRegistered(key.kid);
      return { outcome: 'registered', kid: key.kid, reason: null, label };
    }
    const action = refusalAction(r);
    if (action === 'withdrawn') return this.#withdraw(key.kid);
    if (action !== 'rotate') return { outcome: 'keptForRetry', kid: key.kid, reason: r, label: null };
    this.log?.(`registerPersonKey: key refused (${r}), rotating`);
    return this.#rotate(a.firebaseUid, a.userUuid, key.kid);
  }

  /** Asks the cloud to remove kid, whose private key is already deleted here. */
  async #removeOld(kid: string): Promise<void> {
    const r = this.remove;
    if (r === null) return;
    try {
      await r(kid);
    } catch (e) {
      this.log?.(`removePersonKey for the exhausted key failed, its kid stays listed: ${String(e)}`);
    }
  }

  /**
   * Deletes the refused key and registers a new one (its counter starts at 1).
   * When another process on this account already rotated, its key is adopted
   * instead: nothing of it is deleted, and it is returned as it is when
   * already registered.
   */
  async #rotate(firebaseUid: string, userUuid: string, refusedKid: string): Promise<RegistrarResult> {
    const fresh = await this.store.rotateFrom(firebaseUid, refusedKid);
    if (await this.store.isRegistered(fresh.kid)) return { outcome: 'rotated', kid: fresh.kid, reason: null, label: null };
    const { reason: r2, label } = await this.#attempt(fresh, userUuid);
    if (r2 === null) {
      await this.store.markRegistered(fresh.kid);
      return { outcome: 'rotated', kid: fresh.kid, reason: null, label };
    }
    const action = refusalAction(r2);
    // Not reachable for a fresh kid (personKeys.ts:66-69 answers kid_removed
    // only for a kid it holds as removed), but never a second rotation.
    if (action === 'withdrawn') return this.#withdraw(fresh.kid);
    if (action === 'rotate') {
      this.log?.(`registerPersonKey: the new key was refused too (${r2}); unsigned until the next trigger`);
      return { outcome: 'rotatedKeyRefused', kid: fresh.kid, reason: r2, label: null };
    }
    return { outcome: 'keptForRetry', kid: fresh.kid, reason: r2, label: null };
  }
}
