// Doc 3321 Q4, Q6: where the person key, its counter and its registration
// state live. Port of galvanic/packages/gw_signed_write/lib/src/key_store.dart
// with the connector's prefix and one new slot:
//
//   <prefix>person_key_d_<firebase uid>       the private scalar, hex
//   <prefix>person_key_ctr_<kid>              the last counter used
//   <prefix>person_key_registered_<kid>       '1' once the cloud accepted it
//   <prefix>person_key_withdrawn_<kid>        '1' once the cloud answered
//                                             kid_removed (the owner withdrew
//                                             this key; nothing is signed)
//
// The counter is keyed by kid, so a rotated key starts at 0 (Q6).
//
// The Dart in-process mutex is replaced by KeySlots.atomically: every method
// runs its whole read-modify-write as one synchronous function inside it, so
// nothing interleaves within a process or, for a store that locks across
// processes (src/auth/store.ts), across processes.
//
// Author: Piero Zucchelli

import { MAX_COUNTER } from './format.js';
import { PersonKey } from './person_key.js';

/** The storage the key store writes to: SQLite per account (src/auth/store.ts), memory in tests. */
export interface KeySlots {
  read(key: string): string | null;
  write(key: string, value: string): void;
  delete(key: string): void;
  /** fn runs with exclusive access to the slots, across processes where the store supports it. */
  atomically<T>(fn: () => T): Promise<T>;
}

/** In-memory KeySlots. */
export class MemoryKeySlots implements KeySlots {
  readonly values = new Map<string, string>();

  read(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  write(key: string, value: string): void {
    this.values.set(key, value);
  }

  delete(key: string): void {
    this.values.delete(key);
  }

  async atomically<T>(fn: () => T): Promise<T> {
    return fn();
  }
}

/** nextCounter past 2^53-1 (S2.6): the write goes unsigned and the registrar's next pass rotates the key. */
export class CounterExhausted extends Error {
  constructor() {
    super('counter exhausted for this key');
    this.name = 'CounterExhausted';
  }
}

/** nextCounter on a kid the owner withdrew (kid_removed): nothing is signed with it. */
export class KeyWithdrawn extends Error {
  constructor(readonly kid: string) {
    super(`the key ${kid} was withdrawn by the owner`);
    this.name = 'KeyWithdrawn';
  }
}

const HEX = /^[0-9A-Fa-f]+$/;

function parseKey(d: string | null): PersonKey | null {
  if (d === null || d.length === 0 || !HEX.test(d)) return null;
  try {
    return PersonKey.fromD(BigInt('0x' + d));
  } catch {
    return null;
  }
}

function counterOf(s: string | null): number {
  if (s === null || !/^[0-9]+$/.test(s)) return 0;
  const n = Number(s);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

export class PersonKeyStore {
  /** The connector's prefix. */
  static readonly mcpPrefix = 'galvanic_mcp_';

  readonly prefix: string;
  readonly #slots: KeySlots;

  constructor(opts: { slots: KeySlots; prefix: string }) {
    this.#slots = opts.slots;
    this.prefix = opts.prefix;
  }

  #dSlot(firebaseUid: string): string {
    return `${this.prefix}person_key_d_${firebaseUid}`;
  }
  #ctrSlot(kid: string): string {
    return `${this.prefix}person_key_ctr_${kid}`;
  }
  #regSlot(kid: string): string {
    return `${this.prefix}person_key_registered_${kid}`;
  }
  #wdSlot(kid: string): string {
    return `${this.prefix}person_key_withdrawn_${kid}`;
  }

  /** This account's key, or null when none is stored (or the slot does not hold a key). */
  existingKey(firebaseUid: string): Promise<PersonKey | null> {
    return this.#slots.atomically(() => parseKey(this.#slots.read(this.#dSlot(firebaseUid))));
  }

  /** This account's key; generated and stored when the slot is empty or does not hold a key. */
  keyFor(firebaseUid: string): Promise<PersonKey> {
    return this.#slots.atomically(() => {
      const cur = parseKey(this.#slots.read(this.#dSlot(firebaseUid)));
      if (cur !== null) return cur;
      const key = PersonKey.generate();
      this.#slots.write(this.#dSlot(firebaseUid), key.dHex);
      return key;
    });
  }

  /** Deletes the d, ctr, registered and withdrawn slots of this account's key (sign-out). */
  discard(firebaseUid: string): Promise<void> {
    return this.#slots.atomically(() => {
      const key = parseKey(this.#slots.read(this.#dSlot(firebaseUid)));
      if (key !== null) {
        this.#slots.delete(this.#ctrSlot(key.kid));
        this.#slots.delete(this.#regSlot(key.kid));
        this.#slots.delete(this.#wdSlot(key.kid));
      }
      this.#slots.delete(this.#dSlot(firebaseUid));
    });
  }

  /**
   * Rotation from refusedKid, as one step (several processes share one
   * account): when the stored key is still refusedKid, its d, ctr, registered
   * and withdrawn slots are deleted and a new key is stored and returned.
   * Otherwise another process already rotated, and the key stored now is
   * returned untouched (one generated when the slot is empty).
   */
  rotateFrom(firebaseUid: string, refusedKid: string): Promise<PersonKey> {
    return this.#slots.atomically(() => {
      const cur = parseKey(this.#slots.read(this.#dSlot(firebaseUid)));
      if (cur !== null && cur.kid !== refusedKid) return cur;
      if (cur !== null) {
        this.#slots.delete(this.#ctrSlot(cur.kid));
        this.#slots.delete(this.#regSlot(cur.kid));
        this.#slots.delete(this.#wdSlot(cur.kid));
      }
      const key = PersonKey.generate();
      this.#slots.write(this.#dSlot(firebaseUid), key.dHex);
      return key;
    });
  }

  /** The cached registration flag. */
  isRegistered(kid: string): Promise<boolean> {
    return this.#slots.atomically(() => this.#slots.read(this.#regSlot(kid)) === '1');
  }

  markRegistered(kid: string): Promise<void> {
    return this.#slots.atomically(() => this.#slots.write(this.#regSlot(kid), '1'));
  }

  /** Whether the cloud answered kid_removed for kid. */
  isWithdrawn(kid: string): Promise<boolean> {
    return this.#slots.atomically(() => this.#slots.read(this.#wdSlot(kid)) === '1');
  }

  /** Sets the withdrawn flag and clears the registered flag. */
  markWithdrawn(kid: string): Promise<void> {
    return this.#slots.atomically(() => {
      this.#slots.write(this.#wdSlot(kid), '1');
      this.#slots.delete(this.#regSlot(kid));
    });
  }

  /**
   * The next counter for kid, written before it is returned, so no value is
   * signed twice (Q4). Throws KeyWithdrawn for a withdrawn kid, CounterExhausted
   * past 2^53-1 (S2.6).
   */
  nextCounter(kid: string): Promise<number> {
    return this.#slots.atomically(() => {
      if (this.#slots.read(this.#wdSlot(kid)) === '1') throw new KeyWithdrawn(kid);
      const next = counterOf(this.#slots.read(this.#ctrSlot(kid))) + 1;
      if (next > MAX_COUNTER) throw new CounterExhausted();
      this.#slots.write(this.#ctrSlot(kid), `${next}`);
      return next;
    });
  }

  /** Whether kid has signed 2^53-1, so nextCounter can give no value. */
  counterExhausted(kid: string): Promise<boolean> {
    return this.#slots.atomically(() => counterOf(this.#slots.read(this.#ctrSlot(kid))) >= MAX_COUNTER);
  }

  /** A counter refusal's high-water hw (Q4: local = max(local, hw)). An hw outside 1 .. 2^53-1 is ignored. */
  raiseCounter(kid: string, hw: number): Promise<void> {
    return this.#slots.atomically(() => {
      if (!Number.isSafeInteger(hw) || hw < 1) return;
      if (hw > counterOf(this.#slots.read(this.#ctrSlot(kid)))) {
        this.#slots.write(this.#ctrSlot(kid), `${hw}`);
      }
    });
  }
}
