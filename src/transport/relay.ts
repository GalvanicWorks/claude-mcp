// The relay transport ashore (Doc 0132 §6.2; W2 design §1.12, as amended
// after DESIGN: no standing stream). A read opens the boat's relay session
// (wss <relayWsBase>/boat/<uuid>/mqtt, GwJwt as bearer), subscribes, waits
// for the barrier, runs the REST requests of the call against the master's
// /device/ path, and closes the session at the end of the call. Nothing runs
// in the background and nothing is retried.
//
// Refusals (design D10): a 403 on /boat/ or /device/ (its body is the
// relay's word, scope.go http.Error) and a WebSocket close 1008 (its reason
// is the word) set a refusal for the boat; nothing further is opened for it
// until gv_select_boat on the boat, or the process restarts. A 429 with
// Retry-After is honoured: no request before it. A 401 drops the cached
// GwJwt. Every other answer is reported as received and is not sticky.
//
// The connector declares nothing about itself: the upgrade carries only the
// WebSocket headers, subprotocol mqtt and Authorization; a /device/ GET only
// Host, Connection and Authorization; the MQTT client id is 22 random
// lowercase hex characters per dial (design D12).
//
// Author: Piero Zucchelli

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

import { MqttClient } from 'mqtt';
import WebSocket, { createWebSocketStream } from 'ws';

import { type GrowthLog, newGrowthLog, TopicCache } from '../boat/cache.js';

/** The app's relay header wait, TelemetryApi.kHeaderTimeout (galvanic telemetry_api.dart:208). */
export const HEADER_WAIT_MS = 20_000;
/** The app's MQTT keepalive, kKeepAliveSeconds (galvanic mqtt_client.dart:582). */
export const KEEPALIVE_S = 30;
/** The firmware's per-Voice status topic (galvanic mqtt_subscription_manager.dart:246). */
export const STATUS_FILTER = 'gw/v1/galvanicvoice/+/status';

export type RelayFailure =
  | { ok: false; kind: 'refused'; word: string; via: 'http403' | 'close1008' }
  | { ok: false; kind: 'http'; status: number; body: string; retryAfterS?: number }
  | { ok: false; kind: 'closed'; code: number; reason: string }
  | { ok: false; kind: 'network'; message: string }
  | { ok: false; kind: 'no_master_status' }
  | { ok: false; kind: 'cancelled' };

export interface VoiceStatus {
  id: string;
  location: string | null;
  is_master: boolean | null;
  features: unknown;
  node_access: unknown;
  received_ms: number;
}

export interface BoatState {
  refusal: { word: string; via: 'http403' | 'close1008' } | null;
  lastAnswer: RelayFailure | { ok: true } | null;
  retryAfterUntilMs: number;
  voices: Map<string, VoiceStatus>;
}

export type RestAnswer = { ok: true; status: 200; body: unknown } | RelayFailure;
export type RestGet = (path: string, query?: Record<string, string>) => Promise<RestAnswer>;

export interface ReadOk<T> {
  ok: true;
  cache: TopicCache;
  masterId: string | null;
  rest: T | undefined;
}

export function makeClientId(): string {
  return randomBytes(11).toString('hex');
}

/** The refusal word of a 403 body (http.Error appends a newline). */
export function parseRefusal(status: number, body: string): string | null {
  return status === 403 ? body.trim() : null;
}

function retryAfterS(h: string | string[] | undefined): number | undefined {
  const v = Array.isArray(h) ? h[0] : h;
  if (v === undefined || !/^[0-9]+$/.test(v.trim())) return undefined;
  return Number(v.trim());
}

function jsonOrText(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

export interface RelayOptions {
  relayBase: string;
  relayWsBase: string;
  log: (l: string) => void;
  now?: () => number;
  cacheMaxTopics: number | null;
  /** Called on a 401: the cached GwJwt is dropped. */
  onUnauthorized: () => Promise<void>;
}

export class RelayTransport {
  readonly #o: RelayOptions;
  readonly #boats = new Map<string, BoatState>();
  readonly #growth: GrowthLog = newGrowthLog();
  readonly #open = new Set<() => void>();

  constructor(o: RelayOptions) {
    this.#o = o;
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  state(uuid: string): BoatState {
    let s = this.#boats.get(uuid);
    if (s === undefined) {
      s = { refusal: null, lastAnswer: null, retryAfterUntilMs: 0, voices: new Map() };
      this.#boats.set(uuid, s);
    }
    return s;
  }

  /** The user's act after a refusal (gv_select_boat): the boat may be opened again. */
  clearRefusal(uuid: string): void {
    const s = this.state(uuid);
    s.refusal = null;
  }

  /** Sign-out, withdrawal: every open session closed, every boat state dropped. */
  clearAll(): void {
    for (const close of [...this.#open]) close();
    this.#boats.clear();
  }

  /** Closes every open session (process exit). */
  closeAll(): void {
    for (const close of [...this.#open]) close();
  }

  masterId(uuid: string): string | null {
    let best: VoiceStatus | null = null;
    for (const v of this.state(uuid).voices.values()) {
      if (v.is_master === true && (best === null || v.received_ms > best.received_ms)) best = v;
    }
    return best?.id ?? null;
  }

  /** Doc 0132 §6.1 third_party_apps, design D13: the relay's word first, else the master's node_access. */
  thirdPartyApps(uuid: string): 'on' | 'off' | 'needs_update' | 'unknown' {
    const s = this.state(uuid);
    if (s.refusal?.word === 'third_party_apps_off') return 'off';
    if (s.refusal?.word === 'node_needs_update') return 'needs_update';
    const m = this.masterId(uuid);
    const na = m !== null ? s.voices.get(m)?.node_access : undefined;
    if (na === 1) return 'on';
    if (na === 0) return 'off';
    return 'unknown';
  }

  #gate(s: BoatState): RelayFailure | null {
    if (s.refusal !== null) return { ok: false, kind: 'refused', word: s.refusal.word, via: s.refusal.via };
    const left = s.retryAfterUntilMs - this.#now();
    if (left > 0) {
      const last = s.lastAnswer;
      return {
        ok: false,
        kind: 'http',
        status: 429,
        body: last !== null && !last.ok && last.kind === 'http' ? last.body : '',
        retryAfterS: Math.ceil(left / 1000),
      };
    }
    return null;
  }

  async #httpFailure(s: BoatState, status: number, body: string, headers: http.IncomingHttpHeaders): Promise<RelayFailure> {
    const word = parseRefusal(status, body);
    if (word !== null) {
      s.refusal = { word, via: 'http403' };
      this.#o.log(`relay refused the boat: ${word}`);
      return { ok: false, kind: 'refused', word, via: 'http403' };
    }
    const f: RelayFailure = { ok: false, kind: 'http', status, body };
    if (status === 429) {
      const ra = retryAfterS(headers['retry-after']);
      if (ra !== undefined) {
        f.retryAfterS = ra;
        s.retryAfterUntilMs = this.#now() + ra * 1000;
      }
    }
    if (status === 401) await this.#o.onUnauthorized();
    this.#o.log(`relay answered ${status}`);
    return f;
  }

  /**
   * One read: dial, subscribe STATUS_FILTER and filters, pass the barrier,
   * run rest (when given) against the master, close. A refusal or a 429
   * window answers without any network request.
   */
  async read<T>(
    uuid: string,
    jwt: string,
    o: { filters: readonly string[]; signal: AbortSignal; rest?: (get: RestGet, masterId: string) => Promise<T> },
  ): Promise<ReadOk<T> | RelayFailure> {
    const s = this.state(uuid);
    const gated = this.#gate(s);
    if (gated !== null) return gated;
    const r = await this.#read(uuid, s, jwt, o);
    s.lastAnswer = r.ok ? { ok: true } : r;
    return r;
  }

  async #read<T>(
    uuid: string,
    s: BoatState,
    jwt: string,
    o: { filters: readonly string[]; signal: AbortSignal; rest?: (get: RestGet, masterId: string) => Promise<T> },
  ): Promise<ReadOk<T> | RelayFailure> {
    if (o.signal.aborted) return { ok: false, kind: 'cancelled' };
    const url = `${this.#o.relayWsBase}/boat/${encodeURIComponent(uuid)}/mqtt`;
    const ws = new WebSocket(url, ['mqtt'], { headers: { Authorization: `Bearer ${jwt}` }, handshakeTimeout: HEADER_WAIT_MS });
    let client: MqttClient | null = null;
    // The first failure ends the read; later events are ignored.
    let failed: RelayFailure | null = null;
    let wake: (() => void) | null = null;
    const fail = (f: RelayFailure): void => {
      if (failed === null) failed = f;
      wake?.();
    };
    const close = (): void => {
      client?.end(true);
      if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.terminate();
    };
    this.#open.add(close);
    const onAbort = (): void => fail({ ok: false, kind: 'cancelled' });
    o.signal.addEventListener('abort', onAbort, { once: true });
    const until = <V>(p: Promise<V>): Promise<V | null> =>
      new Promise((resolve) => {
        if (failed !== null) return resolve(null);
        wake = () => resolve(null);
        p.then(resolve, (e: unknown) => {
          fail({ ok: false, kind: 'network', message: String(e) });
          resolve(null);
        });
      });
    try {
      const opened = await until(
        new Promise<boolean>((resolve) => {
          ws.on('unexpected-response', (req, res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              // The answer is recorded before the request is destroyed, so no later event can replace it.
              void this.#httpFailure(s, res.statusCode ?? 0, Buffer.concat(chunks).toString('utf8'), res.headers).then((f) => {
                fail(f);
                req.destroy();
              });
            });
            res.on('error', (e) => fail({ ok: false, kind: 'network', message: e.message }));
          });
          ws.on('error', (e) => fail({ ok: false, kind: 'network', message: e.message }));
          ws.on('open', () => resolve(true));
        }),
      );
      if (opened === null) return failed ?? { ok: false, kind: 'network', message: 'not opened' };
      ws.on('close', (code, reason) => {
        const word = reason.toString('utf8');
        if (code === 1008) {
          s.refusal = { word, via: 'close1008' };
          this.#o.log(`relay closed the session with 1008: ${word}`);
          fail({ ok: false, kind: 'refused', word, via: 'close1008' });
        } else {
          fail({ ok: false, kind: 'closed', code, reason: word });
        }
      });

      const clientId = makeClientId();
      const cache = new TopicCache({ maxTopics: this.#o.cacheMaxTopics, log: this.#o.log, growth: this.#growth });
      const seen = new Map<string, VoiceStatus>();
      const c = new MqttClient(() => createWebSocketStream(ws) as never, {
        manualConnect: true,
        protocolVersion: 4,
        clientId,
        clean: true,
        keepalive: KEEPALIVE_S,
        reconnectPeriod: 0,
        resubscribe: false,
      });
      client = c;
      c.on('error', (e) => fail({ ok: false, kind: 'network', message: e.message }));
      c.on('message', (topic, payload, packet) => {
        const now = this.#now();
        cache.put(topic, payload, packet.retain === true, now);
        if (topic.startsWith('gw/v1/galvanicvoice/') && topic.endsWith('/status')) this.#status(seen, payload, now);
      });
      const connected = await until(
        new Promise<boolean>((resolve) => {
          c.once('connect', () => resolve(true));
          c.connect();
        }),
      );
      if (connected === null) return failed ?? { ok: false, kind: 'network', message: 'no CONNACK' };
      const filters = [STATUS_FILTER, ...o.filters.filter((f) => f !== STATUS_FILTER)];
      const subscribed = await until(
        new Promise<boolean>((resolve, reject) =>
          c.subscribe(filters, { qos: 0 }, (e) => (e ? reject(e) : resolve(true))),
        ),
      );
      if (subscribed === null) return failed ?? { ok: false, kind: 'network', message: 'no SUBACK' };
      // The barrier: UNSUBACK of a filter never subscribed comes after the
      // retained messages queued at the SUBSCRIBE (one ordered stream).
      const barrier = await until(
        new Promise<boolean>((resolve, reject) =>
          c.unsubscribe(`gw/v1/${clientId}/b`, (e) => (e ? reject(e) : resolve(true))),
        ),
      );
      if (barrier === null) return failed ?? { ok: false, kind: 'network', message: 'no UNSUBACK' };
      s.voices = seen;
      const masterId = this.masterId(uuid);
      let rest: T | undefined;
      if (o.rest !== undefined) {
        if (masterId === null) return { ok: false, kind: 'no_master_status' };
        const get: RestGet = async (path, query) => {
          if (failed !== null) return failed;
          const g = this.#gate(s);
          if (g !== null) return g;
          const a = await this.#get(s, jwt, masterId, path, query, o.signal);
          if (!a.ok && a.kind === 'refused') {
            fail(a);
            close();
          }
          return a;
        };
        const out = await until(o.rest(get, masterId));
        if (out === null) return failed ?? { ok: false, kind: 'network', message: 'rest' };
        rest = out;
      }
      if (failed !== null && (failed as RelayFailure).kind === 'refused') return failed;
      return { ok: true, cache, masterId, rest };
    } finally {
      o.signal.removeEventListener('abort', onAbort);
      this.#open.delete(close);
      close();
    }
  }

  #status(seen: Map<string, VoiceStatus>, payload: Buffer, now: number): void {
    let o: unknown;
    try {
      o = JSON.parse(payload.toString('utf8'));
    } catch {
      return;
    }
    if (o === null || typeof o !== 'object') return;
    const r = o as Record<string, unknown>;
    if (typeof r['device_id'] !== 'string') return;
    seen.set(r['device_id'], {
      id: r['device_id'],
      location: typeof r['location'] === 'string' ? r['location'] : null,
      is_master: typeof r['is_master'] === 'boolean' ? r['is_master'] : null,
      features: r['features'] ?? null,
      node_access: r['node_access'],
      received_ms: now,
    });
  }

  /** GET <relayBase>/device/<voiceId><path>?<query>; header only Authorization; no retry. */
  #get(
    s: BoatState,
    jwt: string,
    voiceId: string,
    path: string,
    query: Record<string, string> | undefined,
    signal: AbortSignal,
  ): Promise<RestAnswer> {
    const qs = query !== undefined && Object.keys(query).length > 0 ? `?${new URLSearchParams(query).toString()}` : '';
    const url = new URL(`${this.#o.relayBase}/device/${encodeURIComponent(voiceId)}${path}${qs}`);
    const mod = url.protocol === 'http:' ? http : https;
    return new Promise<RestAnswer>((resolve) => {
      let done = false;
      const finish = (a: RestAnswer | Promise<RestAnswer>): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        void Promise.resolve(a).then(resolve);
      };
      const req = mod.request(url, { method: 'GET', headers: { Authorization: `Bearer ${jwt}` }, agent: false }, (res) => {
        clearTimeout(timer);
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', (e) => finish({ ok: false, kind: 'network', message: e.message }));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          if (status === 200) finish({ ok: true, status: 200, body: jsonOrText(body) });
          else finish(this.#httpFailure(s, status, body, res.headers));
        });
      });
      const timer = setTimeout(() => {
        req.destroy();
        finish({ ok: false, kind: 'network', message: `no answer header within ${HEADER_WAIT_MS / 1000} s` });
      }, HEADER_WAIT_MS);
      const onAbort = (): void => {
        req.destroy();
        finish({ ok: false, kind: 'cancelled' });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      req.on('error', (e) => finish({ ok: false, kind: 'network', message: e.message }));
      req.end();
    });
  }
}
