// The connector's session (Doc 0132 §4.1.2, §6.1; W2 design §1.10, D7-D9,
// as amended after DESIGN). One per process.
//
//   signedOut  no account, or Firebase refused the stored refresh token
//   signedIn   an account; reads go on board through the local listeners
//              when the master is found there (WP-C4), else through the relay
//   withdrawn  the owner removed this connector's key (kid_removed): every
//              read answers key_withdrawn with no network request, until
//              the user signs in again (sign-in first signs out)
//
// The session rows live in the account's SQLite file (table "session", 0600);
// <configDir>/account names that file. Every tool call re-reads the pointer,
// so a sign-in or sign-out by another connector process is seen at the next
// call. Loads, online passes, sign-in and sign-out run one at a time
// (#turns); the browser wait of a sign-in is not one of them, so tool calls
// go on for the account signed in until the new one replaces it. The GwJwt
// is cached in SQLite and shared by every process on the account; it and the
// Firebase ID token are renewed 300 s before expiry, the
// app's lead (galvanic gw_jwt_service.dart:33).
//
// Key registration goes through mayRegisterKey (one place for the rule on
// R7; Piero, 14 Dec 2026: no key for an owner who has no person key from the
// app yet). The key label is "MCP connector" and the OS name, no personal data.
//
// Author: Piero Zucchelli

import { type as osType } from 'node:os';

import { readConfig, type RuntimeConfig } from '../config.js';
import { callableReason, CallableError } from '../cloud/callable.js';
import {
  type BoatEntry,
  type CloudOptions,
  getBoatRecord,
  issueGwJwt,
  issueNodeLocalCertificate,
  listMyPersonKeys,
  listUserBoats,
  type MyPersonKey,
  registerCall,
  removeCall,
} from '../cloud/functions.js';
import { isUuidForm } from '../signing/encoding.js';
import { PersonKeyStore } from '../signing/key_store.js';
import type { PersonKey } from '../signing/person_key.js';
import { KeyRegistrar } from '../signing/registrar.js';
import { HeldRecord } from '../signing/record.js';
import { TransportChooser } from '../transport/choose.js';
import { type DiscoverResult, discover } from '../transport/discover.js';
import { LocalTransport } from '../transport/local.js';
import { type ReadOk, type RelayFailure, RelayTransport, type RestGet, type SessionIo } from '../transport/relay.js';
import { confirmLocalCert, loadLocalCert, type StoredLocalCert } from './local_cert.js';
import { FirebaseRefusal, refreshIdToken } from './firebase.js';
import {
  accountFileOfStem,
  clearAccountPointer,
  readAccountPointer,
  sha256hex,
  writeAccountPointer,
} from './paths.js';
import { runSignIn, type SignInOptions, type SignInOutcome } from './signin.js';
import { SqliteKeySlots, SqliteSession, Turns } from './store.js';

/** Token renewal lead: the app's GwJwt lead (galvanic gw_jwt_service.dart:33), one number for both tokens. */
export const TOKEN_LEAD_S = 300;
/** Doc 0132 §4.1.2 step 5 app name, as amended: no hostname. */
export const KEY_APP_NAME = 'MCP connector';

export type SessionState = 'signedOut' | 'signedIn' | 'withdrawn';

/** What mayRegisterKey decides on: the account, its boats and its own person keys as the cloud lists them. */
export interface KeyRegistrationRecord {
  user_uuid: string;
  boats: BoatEntry[];
  /** listMyPersonKeys: the account's keys, removed ones included. */
  keys: MyPersonKey[];
}

export type KeyRegistrationVerdict = { ok: true } | { ok: false; reason: string; message: string };

export const OWNER_NEEDS_APP_KEY = 'owner_needs_app_key';
export const OWNER_NEEDS_APP_KEY_MESSAGE = 'Update Galvanic Sailing and open it once, then sign the connector in again.';

/**
 * Whether this connector registers its person key for the account (R7:
 * registering a first key can turn a boat's enforcement on). Piero, 14 Dec
 * 2026: not for an owner who has no person key from the app yet. listUserBoats
 * carries no key field (galvanic functions/src/index.ts:1845-1846), so the
 * account's keys come from listMyPersonKeys; a key from the app is one not
 * removed whose label is not this connector's (KEY_APP_NAME prefix).
 */
export function mayRegisterKey(record: KeyRegistrationRecord): KeyRegistrationVerdict {
  const owner = record.boats.some((b) => b.role === 'owner');
  const appKey = record.keys.some((k) => k.removed_at === null && !k.label.startsWith(KEY_APP_NAME));
  if (owner && !appKey) return { ok: false, reason: OWNER_NEEDS_APP_KEY, message: OWNER_NEEDS_APP_KEY_MESSAGE };
  return { ok: true };
}

export interface SessionDeps {
  fetch?: typeof fetch;
  /** Bound of each cloud request; default CLOUD_WAIT_MS. */
  timeoutMs?: number;
  now?: () => number;
  sleep?: SignInOptions['sleep'];
  openBrowser?: (url: string) => void;
  osName?: string;
  mayRegisterKey?: (r: KeyRegistrationRecord) => KeyRegistrationVerdict;
  /** WP-C4: the mDNS discovery (tests); default src/transport/discover.ts on the real network. */
  discover?: (boat: string, signal: AbortSignal) => Promise<DiscoverResult>;
  /** WP-C4: the Voices' trust anchors (tests); default gw_ca.ts. */
  localCa?: string[];
  /** WP-C4: the local ports (tests); default 8447 and 8887. */
  localPorts?: { rest: number; mqtt: number };
  /** WP-C4: the local connect wait (tests); default LOCAL_CONNECT_WAIT_MS. */
  localConnectWaitMs?: number;
  /** W3 C5: the node reply wait (tests); default WRITE_ACK_WAIT_MS. */
  writeAckWaitMs?: number;
  /** W4 P1: the command tools' waits (tests); called with the app's bound in ms, default that bound. */
  commandWaitMs?: (appMs: number) => number;
}

/** gv_sign_in's answer; a key refusal with words for the user (owner_needs_app_key) carries reason and message. */
export type SignInAnswer = { signed_in: boolean; reason?: string; message?: string };

export type Gate = { ok: true; jwt: string; boat: string } | { ok: false; reason: string };

export class Session {
  readonly dir: string;
  readonly runtime: RuntimeConfig;
  readonly log: (l: string) => void;
  readonly deps: SessionDeps;
  readonly transport: RelayTransport;
  readonly local: LocalTransport;
  readonly chooser: TransportChooser;

  state: SessionState = 'signedOut';
  lastReason: string | null = null;
  /** The words for the user that go with lastReason, when it has any (owner_needs_app_key). */
  get lastMessage(): string | null {
    return this.lastReason === OWNER_NEEDS_APP_KEY ? OWNER_NEEDS_APP_KEY_MESSAGE : null;
  }
  boats: BoatEntry[] = [];
  key: { kid: string | null; label: string | null; registered: boolean } = { kid: null, label: null, registered: false };

  #stem: string | null = null;
  #session: SqliteSession | null = null;
  #slots: SqliteKeySlots | null = null;
  #uid: string | null = null;
  #userUuid: string | null = null;
  #selected: string | null = null;
  #id: { token: string; expiresAt: number } | null = null;
  /** The refresh token this process loaded or wrote: another one in the file means another process signed in again. */
  #loadedRefresh: string | null = null;
  /** The online steps (token, GwJwt, boats, key) have completed once for this load. */
  #online = false;
  #keyDone = false;
  #signingIn: Promise<SignInAnswer> | null = null;
  #resumed: Promise<void> | null = null;
  /** The in-flight local load and online pass, shared by concurrent tool calls. */
  #syncing: Promise<void> | null = null;
  #goingOnline: Promise<void> | null = null;
  /**
   * One account at a time: every load, online pass, sign-in swap and sign-out runs as one
   * turn, alone, in call order, so no pass started on one account writes into another's
   * state or file. Code inside a turn never enters it again (it would wait for itself).
   */
  readonly #turns = new Turns();
  /** D14: a line repeated while the cloud does not complete is logged once; recovery is logged. */
  #logged = new Set<string>();
  #failing = false;
  /** WP-C4: the local certificate was confirmed once for this load (renewal at every online start). */
  #localCertDone = false;
  /** WP-C4: the refused leaf sets re-requested in this load (once each). */
  #reRequested = new Set<string>();
  /** WP-C4 fix: the boats whose certificate refusal already re-requested, for the life of the process (never cleared). */
  readonly #reRequestedBoats = new Set<string>();
  /** WP-C4: the last local-certificate refusal word, for gv_status. */
  localCertReason: string | null = null;
  /** WP-C4: the Boat Record per boat for the local pin, read once per load (again after an identity refusal). */
  #records = new Map<string, HeldRecord | null>();

  constructor(o: { dir: string; runtime: RuntimeConfig; log: (l: string) => void; deps?: SessionDeps }) {
    this.dir = o.dir;
    this.runtime = o.runtime;
    this.log = o.log;
    this.deps = o.deps ?? {};
    this.transport = new RelayTransport({
      relayBase: o.runtime.endpoints.relayBase,
      relayWsBase: o.runtime.endpoints.relayWsBase,
      log: o.log,
      now: () => this.#nowMs(),
      cacheMaxTopics: o.runtime.cacheMaxTopics,
      onUnauthorized: () => this.dropGwJwt(),
    });
    this.local = new LocalTransport({
      relay: this.transport,
      log: o.log,
      ...(this.deps.localCa ? { ca: this.deps.localCa } : {}),
      ...(this.deps.localPorts ? { ports: this.deps.localPorts } : {}),
      ...(this.deps.localConnectWaitMs ? { connectWaitMs: this.deps.localConnectWaitMs } : {}),
    });
    this.chooser = new TransportChooser({
      local: this.local,
      relay: this.transport,
      view: {
        isMember: (boat) => this.isMember(boat),
        localCert: () => this.localCert(),
        certRefused: (boat, fp) => this.#certRefused(boat, fp),
        boatCn: (boat, serial, f) => this.#boatCn(boat, serial, f),
        gwJwt: () => this.gwJwt(),
        discover: (boat, signal) =>
          (this.deps.discover ?? ((b: string, sg: AbortSignal) => discover(b, { signal: sg, log: (l) => this.#logFirst(l) })))(boat, signal),
        now: () => this.#nowMs(),
        log: (l) => this.log(l),
      },
    });
  }

  #nowMs(): number {
    return (this.deps.now ?? Date.now)();
  }
  #nowS(): number {
    return Math.floor(this.#nowMs() / 1000);
  }

  #cloud(): CloudOptions {
    return {
      base: this.runtime.endpoints.functionsBase,
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      ...(this.deps.timeoutMs ? { timeoutMs: this.deps.timeoutMs } : {}),
    };
  }
  #rest(): { fetch?: typeof fetch; timeoutMs?: number } {
    return { ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}), ...(this.deps.timeoutMs ? { timeoutMs: this.deps.timeoutMs } : {}) };
  }

  get userUuid(): string | null {
    return this.#userUuid;
  }
  get selectedBoat(): string | null {
    return this.#selected;
  }

  /** At start, not awaited by the MCP handshake: local load, then the online steps. */
  resume(): Promise<void> {
    if (this.#resumed === null) {
      this.#resumed = (async () => {
        await this.#syncLocal();
        if (this.state === 'signedIn') await this.#goOnline();
      })().catch((e: unknown) => this.log(`resume: ${String(e)}`));
    }
    return this.#resumed;
  }

  /** Every tool call awaits the start-up pass when it was started (design §1.10: "tools await it"). */
  async #afterResume(): Promise<void> {
    if (this.#resumed !== null) await this.#resumed;
  }

  /** One line, once per process (the "not set" lines of the tools). */
  logOnce(l: string): void {
    this.#logFirst(l);
  }

  #logFirst(l: string): void {
    if (this.#logged.has(l)) return;
    this.#logged.add(l);
    this.log(l);
  }

  #closeHandles(): void {
    this.#session?.close();
    this.#slots?.close();
    this.#session = null;
    this.#slots = null;
  }

  #reset(): void {
    this.transport.clearAll();
    this.chooser.clear();
    this.#records.clear();
    this.#localCertDone = false;
    this.#reRequested.clear();
    this.localCertReason = null;
    this.#closeHandles();
    this.#stem = null;
    this.#uid = null;
    this.#userUuid = null;
    this.#selected = null;
    this.#id = null;
    this.#loadedRefresh = null;
    this.#online = false;
    this.#keyDone = false;
    this.#failing = false;
    this.#logged.clear();
    this.boats = [];
    this.key = { kid: null, label: null, registered: false };
    this.state = 'signedOut';
  }

  /**
   * Re-reads the pointer; loads the account it names from disk only (no
   * network). The same account is reloaded when its stored refresh token is
   * not the one this process holds (another process signed in again, e.g.
   * after a withdrawal or a refused refresh).
   */
  #syncLocal(): Promise<void> {
    if (this.#syncing === null) {
      this.#syncing = this.#turns.run(() => this.#loadLocal()).finally(() => {
        this.#syncing = null;
      });
    }
    return this.#syncing;
  }

  async #loadLocal(): Promise<void> {
    const stem = readAccountPointer(this.dir);
    if (stem === this.#stem && stem === null) return;
    if (stem === this.#stem && this.#session !== null) {
      const now = (await this.#session.all()).refresh_token ?? null;
      if (now === this.#loadedRefresh) return;
    }
    const keepReason = this.lastReason;
    this.#reset();
    this.lastReason = keepReason;
    if (stem === null) return;
    const file = accountFileOfStem(this.dir, stem);
    this.#session = await SqliteSession.open(file);
    this.#slots = await SqliteKeySlots.open(file);
    this.#stem = stem;
    const rows = await this.#session.all();
    if (rows.firebase_uid === undefined || rows.refresh_token === undefined || rows.api_key === undefined) return;
    this.#uid = rows.firebase_uid;
    this.#loadedRefresh = rows.refresh_token;
    this.#userUuid = rows.user_uuid ?? null;
    this.#selected = rows.selected_boat ?? null;
    const store = this.#store();
    const key = await store.existingKey(this.#uid);
    if (key !== null) {
      this.key = { kid: key.kid, label: null, registered: await store.isRegistered(key.kid) };
      if (await store.isWithdrawn(key.kid)) {
        this.state = 'withdrawn';
        this.lastReason = 'key_withdrawn';
        return;
      }
    }
    this.state = 'signedIn';
  }

  #store(): PersonKeyStore {
    if (this.#slots === null) throw new Error('no account file open');
    return new PersonKeyStore({ slots: this.#slots, prefix: PersonKeyStore.mcpPrefix });
  }

  /** The online steps; a Firebase refusal signs out (nothing deleted), no answer leaves it for the next call. */
  #goOnline(): Promise<void> {
    if (this.#goingOnline === null) {
      this.#goingOnline = this.#turns.run(() => this.#onlineSteps()).finally(() => {
        this.#goingOnline = null;
      });
    }
    return this.#goingOnline;
  }

  async #onlineSteps(): Promise<void> {
    if (this.state !== 'signedIn') return;
    try {
      if (!this.#online) {
        await this.idToken();
        await this.gwJwt();
        this.boats = await listUserBoats(this.#cloud(), await this.idToken());
        this.#online = true;
      }
      if (!this.#keyDone) await this.#confirmKey();
      if (this.#keyDone && !this.#localCertDone) await this.#confirmLocalCert();
      if (this.#keyDone && this.#failing) {
        this.#failing = false;
        this.#logged.clear();
        this.log('session: the cloud completed again');
      }
    } catch (e) {
      if (e instanceof FirebaseRefusal) {
        this.log(`session: Firebase refused the stored sign-in (${e.reason}); sign in again`);
        this.transport.clearAll();
        this.state = 'signedOut';
        this.lastReason = e.reason;
        this.#id = null;
        return;
      }
      const reason = e instanceof CallableError ? callableReason(e) : 'network';
      this.lastReason = reason;
      this.#failing = true;
      this.#logFirst(`session: the cloud did not complete (${reason}); the next tool call tries again`);
    }
  }

  #setWithdrawn(): void {
    this.state = 'withdrawn';
    this.lastReason = 'key_withdrawn';
    this.transport.clearAll();
    this.chooser.clear();
    this.#keyDone = true;
  }

  async #confirmKey(): Promise<void> {
    if (this.#uid === null || this.#userUuid === null || this.#slots === null) return;
    const keys = await listMyPersonKeys(this.#cloud(), await this.idToken());
    // D9 before the owner rule: the cloud lists this connector's own kid as removed.
    const own = await this.#store().existingKey(this.#uid);
    if (own !== null && keys.some((k) => k.kid === own.kid && k.removed_at !== null)) {
      await this.#store().markWithdrawn(own.kid);
      this.log("person key: this connector's key was withdrawn by the owner (listMyPersonKeys); no read, no write");
      this.key = { kid: own.kid, label: this.key.label, registered: false };
      this.#setWithdrawn();
      return;
    }
    const may = (this.deps.mayRegisterKey ?? mayRegisterKey)({ user_uuid: this.#userUuid, boats: this.boats, keys });
    if (!may.ok) {
      this.#keyDone = true;
      this.lastReason = may.reason;
      this.log(`person key: not registered (${may.reason})`);
      return;
    }
    const registrar = new KeyRegistrar({
      store: this.#store(),
      register: registerCall(this.#cloud(), () => this.idToken()),
      remove: removeCall(this.#cloud(), () => this.idToken()),
      appName: KEY_APP_NAME,
      deviceModel: this.deps.osName ?? osType(),
      labelMaxBytes: readConfig(this.dir, (l) => this.#logFirst(l)).labelMaxBytes,
      log: (l) => this.#logFirst(l),
    });
    const r = await registrar.confirm({ firebaseUid: this.#uid, userUuid: this.#userUuid });
    this.key = {
      kid: r.kid,
      label: r.label ?? this.key.label,
      registered: r.outcome === 'registered' || r.outcome === 'rotated',
    };
    if (r.outcome === 'withdrawn') {
      this.#setWithdrawn();
      return;
    }
    // keptForRetry and rotatedKeyRefused: the next tool call is the next trigger.
    this.#keyDone = r.outcome !== 'keptForRetry' && r.outcome !== 'rotatedKeyRefused';
    if (!this.#keyDone) {
      this.lastReason = r.reason;
      this.#failing = true;
    }
    else if (this.lastReason !== null && this.state === 'signedIn') this.lastReason = null;
  }

  /**
   * Doc 0132 §4.1.2 step 6 (WP-C4): the local certificate, once per load,
   * for a registered key. A refusal never fails the session or a read (the
   * relay serves it); kid_removed withdraws, as the registrar's does.
   */
  async #confirmLocalCert(): Promise<void> {
    if (this.state !== 'signedIn' || this.#session === null || !this.key.registered || this.key.kid === null) return;
    this.#localCertDone = true;
    await this.#issueLocalCert(this.key.kid);
  }

  async #issueLocalCert(kid: string): Promise<void> {
    if (this.#session === null) return;
    try {
      const r = await confirmLocalCert(this.#session, kid, this.#reRequested, async (d) =>
        issueNodeLocalCertificate(this.#cloud(), await this.idToken(), d),
      );
      if (r.ok) {
        this.localCertReason = null;
        return;
      }
      this.localCertReason = r.reason;
      this.#logFirst(`local certificate: refused (${r.reason})`);
    } catch (e) {
      const reason = e instanceof CallableError ? callableReason(e) : e instanceof FirebaseRefusal ? e.reason : 'network';
      this.localCertReason = reason;
      if (reason === 'kid_removed' && this.#uid !== null) {
        await this.#store().markWithdrawn(kid);
        this.log("local certificate: this connector's key was withdrawn by the owner (kid_removed); no read, no write");
        this.#setWithdrawn();
        return;
      }
      this.#logFirst(`local certificate: not issued (${reason}); reads go through the relay`);
    }
  }

  /** The stored local certificate (key and leaves together), or null. */
  async localCert(): Promise<StoredLocalCert | null> {
    if (this.#session === null) return null;
    return (await loadLocalCert(this.#session)).cert;
  }

  /** A Voice refused every leaf of the stored set: noted, and re-requested once for that set. */
  async #certRefused(boat: string, fp: string): Promise<void> {
    if (this.#session === null || this.key.kid === null) return;
    await this.#session.set({ node_refused_set: fp });
    // At most one re-request per boat in this process: a new set the Voice refuses again asks no more.
    if (this.#reRequestedBoats.has(boat)) return;
    this.#reRequestedBoats.add(boat);
    if (!this.#reRequested.has(fp)) await this.#issueLocalCert(this.key.kid);
  }

  /** gv_status's local_certificate: presence, leaf count and validity, the last refusal; no PEM, no key. */
  async localCertificateView(): Promise<{ present: boolean; leaves: number; not_after: number[]; reason: string | null }> {
    const c = await this.localCert();
    return {
      present: c !== null && c.leaves.length > 0,
      leaves: c?.leaves.length ?? 0,
      not_after: c?.leaves.map((l) => l.not_after) ?? [],
      reason: this.localCertReason,
    };
  }

  /** Any boat of listUserBoats, whatever the role. */
  isMember(boat: string): boolean {
    return this.boats.some((b) => b.boat_uuid === boat);
  }

  async #boatCn(boat: string, serial: string, o: { fresh: boolean }): Promise<{ cn: string | null; reason: string }> {
    if (o.fresh || !this.#records.has(boat)) {
      try {
        this.#records.set(boat, HeldRecord.parse(await this.boatRecord(boat)));
      } catch {
        this.#records.set(boat, null);
      }
    }
    const rec = this.#records.get(boat) ?? null;
    if (rec === null) return { cn: null, reason: 'no_record' };
    const cn = rec.cnOf(serial);
    return cn === null ? { cn: null, reason: 'master_not_in_record' } : { cn, reason: 'local' };
  }

  /**
   * A boat read (WP-C4): the session gate and the selected boat (no GwJwt),
   * then the chooser; the GwJwt is fetched only for the relay.
   */
  async readBoat<T>(o: {
    filters: readonly string[];
    signal: AbortSignal;
    rest?: (get: RestGet, masterId: string) => Promise<T>;
    session?: (io: SessionIo) => Promise<T>;
  }): Promise<ReadOk<T> | RelayFailure | { ok: false; kind: 'gate'; reason: string }> {
    const g = await this.gateSession();
    if (!g.ok) return { ok: false, kind: 'gate', reason: g.reason };
    if (this.#selected === null) return { ok: false, kind: 'gate', reason: 'no_boat_selected' };
    try {
      return await this.chooser.read(this.#selected, o);
    } catch (e) {
      return { ok: false, kind: 'gate', reason: this.#failure(e).reason };
    }
  }

  /**
   * A call that began on one account's handles (session) and resumed after another account's
   * were opened (a sign-in or sign-out switched while it waited on the network) writes nothing:
   * it fails, as a call on a closed handle does. Calls outside the turns (the gate's gwJwt, the
   * chooser's helpers, gv_select_boat) can be suspended across a switch.
   */
  #stillOn(session: SqliteSession): void {
    if (this.#session !== session) throw new Error('the account changed during the call');
  }

  /** The Firebase ID token, refreshed TOKEN_LEAD_S before expiry. */
  async idToken(): Promise<string> {
    if (this.#id !== null && this.#id.expiresAt - this.#nowS() >= TOKEN_LEAD_S) return this.#id.token;
    const session = this.#session;
    if (session === null) throw new FirebaseRefusal('not_signed_in');
    const rows = await session.all();
    if (rows.refresh_token === undefined || rows.api_key === undefined) throw new FirebaseRefusal('not_signed_in');
    const t = await refreshIdToken(this.runtime.endpoints.secureToken, rows.api_key, rows.refresh_token, this.#rest());
    this.#stillOn(session);
    this.#id = { token: t.idToken, expiresAt: this.#nowS() + t.expiresIn };
    if (t.refreshToken !== rows.refresh_token) await session.set({ refresh_token: t.refreshToken });
    this.#stillOn(session);
    this.#loadedRefresh = t.refreshToken;
    return t.idToken;
  }

  /** The GwJwt: the stored one while TOKEN_LEAD_S or more from expiry, else (or fresh) a new one. */
  async gwJwt(o: { fresh?: boolean } = {}): Promise<string> {
    const session = this.#session;
    if (session === null) throw new FirebaseRefusal('not_signed_in');
    if (o.fresh !== true) {
      const rows = await session.all();
      const exp = Number(rows.gwjwt_expires_at);
      if (rows.gwjwt !== undefined && Number.isFinite(exp) && exp - this.#nowS() >= TOKEN_LEAD_S) {
        this.#stillOn(session);
        if (rows.user_uuid !== undefined) this.#userUuid = rows.user_uuid;
        return rows.gwjwt;
      }
    }
    const a = await issueGwJwt(this.#cloud(), await this.idToken());
    this.#stillOn(session);
    await session.set({ gwjwt: a.token, gwjwt_expires_at: String(a.expires_at), user_uuid: a.user_uuid });
    this.#stillOn(session);
    this.#userUuid = a.user_uuid;
    return a.token;
  }

  /** A 401 from the relay: the cached GwJwt is dropped; the next call issues one. */
  async dropGwJwt(): Promise<void> {
    await this.#session?.set({ gwjwt: null, gwjwt_expires_at: null });
  }

  /** gv_sign_in. Concurrent calls share one flow. */
  signIn(
    signal: AbortSignal,
    announce: (url: string, challenge: string) => void | Promise<void>,
  ): Promise<SignInAnswer> {
    if (this.#signingIn === null) {
      this.#signingIn = this.#signIn(signal, announce).finally(() => {
        this.#signingIn = null;
      });
    }
    return this.#signingIn;
  }

  async #signIn(
    signal: AbortSignal,
    announce: (url: string, challenge: string) => void | Promise<void>,
  ): Promise<SignInAnswer> {
    await this.#afterResume();
    await this.#syncLocal();
    if (this.state === 'withdrawn') await this.signOut();
    const out = await runSignIn({
      endpoints: this.runtime.endpoints,
      pollSeconds: this.runtime.signinPollSeconds,
      signal,
      announce,
      log: this.log,
      ...this.#rest(),
      ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
      ...(this.deps.openBrowser ? { openBrowser: this.deps.openBrowser } : {}),
    });
    if (!out.signedIn) {
      this.lastReason = out.reason;
      return { signed_in: false, reason: out.reason };
    }
    return this.#turns.run(() => this.#takeAccount(out));
  }

  /**
   * The account swap of gv_sign_in and its online steps, one turn. The new account file is
   * prepared on its own handles first; the switch itself is synchronous, so a tool call never
   * sees half an account.
   */
  async #takeAccount(out: Extract<SignInOutcome, { signedIn: true }>): Promise<SignInAnswer> {
    const stem = sha256hex(out.uid);
    const file = accountFileOfStem(this.dir, stem);
    const session = await SqliteSession.open(file);
    let slots: SqliteKeySlots | null = null;
    try {
      slots = await SqliteKeySlots.open(file);
      await session.set({ firebase_uid: out.uid, refresh_token: out.refreshToken, api_key: out.apiKey });
    } catch (e) {
      session.close();
      slots?.close();
      throw e;
    }
    this.#reset();
    this.#session = session;
    this.#slots = slots;
    writeAccountPointer(this.dir, stem);
    this.#stem = stem;
    this.#uid = out.uid;
    this.#loadedRefresh = out.refreshToken;
    this.#id = { token: out.idToken, expiresAt: this.#nowS() + out.expiresIn };
    this.state = 'signedIn';
    this.lastReason = null;
    try {
      await this.gwJwt({ fresh: true });
      this.boats = await listUserBoats(this.#cloud(), await this.idToken());
      this.#online = true;
      const prior = (await this.#session.all()).selected_boat;
      const still = prior !== undefined && this.boats.some((b) => b.boat_uuid === prior) ? prior : null;
      const only = this.boats.length === 1 ? (this.boats[0]?.boat_uuid ?? null) : null;
      this.#selected = still ?? only;
      await this.#session.set({ selected_boat: this.#selected });
      await this.#confirmKey();
      if (this.#keyDone) await this.#confirmLocalCert();
    } catch (e) {
      const reason = e instanceof FirebaseRefusal ? e.reason : e instanceof CallableError ? callableReason(e) : 'network';
      this.lastReason = reason;
      this.log(`sign-in: signed in, the cloud did not complete (${reason}); the next tool call tries again`);
    }
    if (this.state === 'signedIn' && this.lastMessage !== null) {
      return { signed_in: true, reason: this.lastReason!, message: this.lastMessage };
    }
    return { signed_in: this.state === 'signedIn' };
  }

  /** Design D8: close the transport, discard the key, delete the session rows and the pointer. No cloud call. */
  async signOut(): Promise<void> {
    await this.#afterResume();
    // One turn; #loadLocal directly (#syncLocal would enter the turns from inside one).
    await this.#turns.run(async () => {
      await this.#loadLocal();
      this.transport.clearAll();
      if (this.#uid !== null && this.#slots !== null) await this.#store().discard(this.#uid);
      await this.#session?.clear();
      if (readAccountPointer(this.dir) === this.#stem) clearAccountPointer(this.dir);
      this.#reset();
      this.lastReason = null;
    });
  }

  /** gv_select_boat: store, re-issue the GwJwt, clear the boat's refusal (the user's way back, D10). No dial. */
  async selectBoat(uuid: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    await this.#afterResume();
    await this.#syncLocal();
    if (this.state === 'withdrawn') return { ok: false, reason: 'key_withdrawn' };
    if (this.state !== 'signedIn' || this.#session === null) return { ok: false, reason: 'not_signed_in' };
    if (!isUuidForm(uuid)) return { ok: false, reason: 'bad_boat_uuid' };
    await this.#session.set({ selected_boat: uuid });
    this.#selected = uuid;
    this.transport.clearRefusal(uuid);
    this.chooser.drop(uuid);
    try {
      await this.gwJwt({ fresh: true });
    } catch (e) {
      return this.#failure(e);
    }
    return { ok: true };
  }

  #failure(e: unknown): { ok: false; reason: string } {
    if (e instanceof FirebaseRefusal) {
      this.state = 'signedOut';
      this.lastReason = e.reason;
      this.transport.clearAll();
      return { ok: false, reason: e.reason };
    }
    return { ok: false, reason: e instanceof CallableError ? callableReason(e) : 'network' };
  }

  /** gv_status's view; reads the pointer and the account file only (no network). */
  async localView(): Promise<void> {
    await this.#afterResume();
    await this.#syncLocal();
  }

  /** The session part of the gate, for every read tool, the weather tools included (D9): withdrawn and signed out answer without any network request. */
  async gateSession(): Promise<{ ok: true } | { ok: false; reason: string }> {
    await this.#afterResume();
    await this.#syncLocal();
    if (this.state === 'withdrawn') return { ok: false, reason: 'key_withdrawn' };
    if (this.state !== 'signedIn') return { ok: false, reason: 'not_signed_in' };
    await this.#goOnline();
    const after = this.state as SessionState;
    if (after === 'withdrawn') return { ok: false, reason: 'key_withdrawn' };
    if (after !== 'signedIn') return { ok: false, reason: 'not_signed_in' };
    return { ok: true };
  }

  /** Before a boat read: the session gate, then no boat answers without any network request. */
  async gate(): Promise<Gate> {
    const g = await this.gateSession();
    if (!g.ok) return g;
    if (this.#selected === null) return { ok: false, reason: 'no_boat_selected' };
    try {
      return { ok: true, jwt: await this.gwJwt(), boat: this.#selected };
    } catch (e) {
      return this.#failure(e);
    }
  }

  /**
   * The command tools' signer key (WP-C6): this account's person key, its
   * store and its registration flag; no key → {reason: 'no_key'}.
   */
  async writer(): Promise<{ key: PersonKey; store: PersonKeyStore; registered: boolean } | { reason: string }> {
    if (this.#uid === null || this.#slots === null) return { reason: 'not_signed_in' };
    const store = this.#store();
    const key = await store.existingKey(this.#uid);
    if (key === null) return { reason: 'no_key' };
    return { key, store, registered: await store.isRegistered(key.kid) };
  }

  /** The selected boat's Boat Record text (getBoatRecord), null when none is issued. Throws as the callable does. */
  async boatRecord(boat: string): Promise<string | null> {
    return getBoatRecord(this.#cloud(), await this.idToken(), boat);
  }

  /** This account's role on boat as listUserBoats gave it, or null. */
  roleOf(boat: string): string | null {
    return this.boats.find((b) => b.boat_uuid === boat)?.role ?? null;
  }

  close(): void {
    this.transport.closeAll();
    this.#closeHandles();
  }
}
