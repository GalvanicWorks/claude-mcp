// Doc 0132 §4.1.3 (WP-C4): which path a read takes. On board, the local
// path when this connector has a local certificate and the selected boat's
// master is found on the network; otherwise the relay. Any signed-in account
// may use the local path (w3 decision, after DESIGN): a member pins the
// master through the Boat Record's cn for its serial; anyone else by the
// Voices' trust anchors, the Voices' CN form and the mDNS advert of the
// selected boat (src/transport/local.ts).
//
// The relay is used only when the local path got no answer from a Voice:
// no certificate, no master found, no pin, connection refused or timed out,
// the server refused by our check, every leaf refused by the Voice. Never
// after an answer (a 403 third_party_apps_off ends the read for both paths;
// another status is reported as received). The GwJwt is fetched only for
// the relay.
//
// Author: Piero Zucchelli

import type { StoredLocalCert } from '../auth/local_cert.js';
import { setFingerprint } from '../auth/local_cert.js';
import type { DiscoverResult, Target } from './discover.js';
import type { LocalFailure, LocalTarget, LocalTransport, Pin } from './local.js';
import type { ReadOk, RelayFailure, RelayTransport, RestGet, SessionIo } from './relay.js';

export type Choice = { transport: 'local' | 'relay'; reason: string; at_ms: number };

export interface SessionView {
  isMember(boat: string): boolean;
  localCert(): Promise<StoredLocalCert | null>;
  certRefused(boat: string, fp: string): Promise<void>;
  boatCn(boat: string, serial: string, o: { fresh: boolean }): Promise<{ cn: string | null; reason: string }>;
  gwJwt(): Promise<string>;
  discover(boat: string, signal: AbortSignal): Promise<DiscoverResult>;
  now(): number;
  log(l: string): void;
}

type Opts<T> = {
  filters: readonly string[];
  signal: AbortSignal;
  rest?: (get: RestGet, masterId: string) => Promise<T>;
  session?: (io: SessionIo) => Promise<T>;
};

const isLocalFailure = (r: { ok: boolean; kind?: string }): r is LocalFailure =>
  !r.ok && (r.kind === 'unreachable' || r.kind === 'identity' || r.kind === 'certificate_refused');

export class TransportChooser {
  readonly #v: SessionView;
  readonly #local: LocalTransport;
  readonly #relay: RelayTransport;
  readonly #targets = new Map<string, Target>();
  readonly #choices = new Map<string, Choice>();

  constructor(o: { view: SessionView; local: LocalTransport; relay: RelayTransport }) {
    this.#v = o.view;
    this.#local = o.local;
    this.#relay = o.relay;
  }

  lastChoice(boat: string): Choice | null {
    return this.#choices.get(boat) ?? null;
  }

  /** Sign-out, withdrawal, reset. */
  clear(): void {
    this.#targets.clear();
    this.#choices.clear();
  }

  /** gv_select_boat: the boat's master is looked for again. */
  drop(boat: string): void {
    this.#targets.delete(boat);
  }

  #choose(boat: string, transport: 'local' | 'relay', reason: string): void {
    const last = this.#choices.get(boat);
    if (last === undefined || last.transport !== transport || last.reason !== reason) {
      this.#v.log(`transport for ${boat}: ${transport} (${reason})`);
    }
    this.#choices.set(boat, { transport, reason, at_ms: this.#v.now() });
  }

  async #target(boat: string, signal: AbortSignal): Promise<DiscoverResult> {
    const t = this.#targets.get(boat);
    if (t !== undefined) return { ok: true, target: t };
    const d = await this.#v.discover(boat, signal);
    if (d.ok) this.#targets.set(boat, d.target);
    return d;
  }

  async #pin(boat: string, target: Target, fresh: boolean): Promise<Pin | { reason: string }> {
    if (!this.#v.isMember(boat)) {
      // Anyone else: the serial of the boat's own advert, which the leaf must carry; a satellite's
      // hint only when the master's own advert of the boat confirms it.
      if (target.via === 'satellite' && !target.own_advert) return { reason: 'master_not_identified' };
      return { form: true, serial: target.serial };
    }
    const r = await this.#v.boatCn(boat, target.serial, { fresh });
    return r.cn === null ? { reason: r.reason } : { cn: r.cn };
  }

  async read<T>(boat: string, o: Opts<T>): Promise<ReadOk<T> | RelayFailure> {
    const st = this.#relay.state(boat);
    if (st.refusal !== null) return { ok: false, kind: 'refused', word: st.refusal.word, via: st.refusal.via };
    const local = await this.#tryLocal(boat, o);
    if (!('relay' in local)) return local;
    this.#choose(boat, 'relay', local.relay);
    return this.#relay.read(boat, await this.#v.gwJwt(), o);
  }

  async #tryLocal<T>(boat: string, o: Opts<T>): Promise<ReadOk<T> | RelayFailure | { relay: string }> {
    const cert = await this.#v.localCert();
    if (cert === null || cert.leaves.length === 0) return { relay: 'no_local_certificate' };
    let d = await this.#target(boat, o.signal);
    if (!d.ok) return d.reason === 'cancelled' ? { ok: false, kind: 'cancelled' } : { relay: d.reason };
    let pin = await this.#pin(boat, d.target, false);
    if ('reason' in pin) return { relay: pin.reason };
    let retried = false;
    let freshPin = false;
    for (;;) {
      const t: LocalTarget = { serial: d.target.serial, ip: d.target.ip, pin };
      const r = await this.#local.read(boat, t, cert, o);
      if (r.ok) {
        this.#choose(boat, 'local', 'local');
        return r;
      }
      if (!isLocalFailure(r)) {
        if (r.kind === 'refused') this.#choose(boat, 'local', r.word);
        return r;
      }
      if (r.kind === 'certificate_refused') {
        await this.#v.certRefused(boat, setFingerprint(cert.leaves));
        return { relay: 'local_certificate_refused' };
      }
      if (r.kind === 'unreachable') {
        this.#targets.delete(boat);
        if (retried) return { relay: 'local_unreachable' };
        retried = true;
        d = await this.#target(boat, o.signal);
        if (!d.ok) return d.reason === 'cancelled' ? { ok: false, kind: 'cancelled' } : { relay: 'local_unreachable' };
        const p = await this.#pin(boat, d.target, false);
        if ('reason' in p) return { relay: p.reason };
        pin = p;
        continue;
      }
      // identity: the target is not kept; a member's record may be newer than the one held.
      this.#targets.delete(boat);
      if (freshPin || !('cn' in pin)) return { relay: 'local_identity_refused' };
      freshPin = true;
      const p = await this.#pin(boat, d.target, true);
      if ('reason' in p) return { relay: p.reason };
      pin = p;
    }
  }
}
