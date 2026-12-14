// Doc 0132 §4.1.3, §4.3.2, §4.8.2 (WP-C4): the local transport on board. The
// master Voice found by mDNS is dialled by IP: REST on :8447, MQTT on :8887,
// TLS both ways with this connector's local certificate (a leaf of the Node
// Local CA, src/auth/local_cert.ts).
//
// The server is pinned: its chain must verify under the Voices' trust
// anchors (gw_ca.ts, the app's), and its CN must be the one the Boat Record
// lists for that serial (a member), or of the Voices' form
// galvanicvoice-<8 hex> (anyone else, whose boat is then known only from
// the mDNS advert: w3 decision "any signed-in account may use the local
// path"); for anyone else the leaf's serial (OID 1.3.6.1.4.1.99999.1.2) must
// also be the advert's. Node calls checkServerIdentity only after the chain
// verified.
//
// First a probe, HEAD /api/v1/health on :8447 (the third-party-apps check
// answers before every route, firmware https_server.cpp), once per stored
// leaf until the Voice takes one. 403 third_party_apps_off is the boat's
// refusal for both paths (the relay's state, via local403): nothing else
// is opened until gv_select_boat. Then the same read sequence as the relay's
// (RelayTransport.run) over the local link.
//
// Ports and waits: 8447 REST, 8887 MQTT (Doc §4.3.2; firmware rest_readonly.h,
// node-listener.conf); connect wait = the app's LAN REST connectionTimeout,
// 10 s (galvanic telemetry_api_client.dart:79); answer header wait =
// HEADER_WAIT_MS.
//
// Author: Piero Zucchelli

import https from 'node:https';
import type { Duplex } from 'node:stream';
import tls, { type PeerCertificate } from 'node:tls';

import type { StoredLocalCert } from '../auth/local_cert.js';
import type { NodeLeaf } from '../cloud/functions.js';
import { canonicalSerial } from '../signing/serial.js';
import { certExtensionUtf8 } from '../x509/der.js';
import { GW_DEVICE_TRUST_PEM } from './gw_ca.js';
import {
  HEADER_WAIT_MS,
  type Link,
  type ReadOk,
  type RelayFailure,
  type RelayTransport,
  type SessionIo,
  type RestGet,
  type WriteAnswer,
} from './relay.js';

export const LOCAL_REST_PORT = 8447;
export const LOCAL_MQTT_PORT = 8887;
export const LOCAL_CONNECT_WAIT_MS = 10_000;
export const HEALTH_PATH = '/api/v1/health';
/** The Voices' server-certificate CN (galvanic functions/src/records/deviceLeaf.ts:7). */
export const VOICE_CN_FORM = /^galvanicvoice-[0-9a-f]{8}$/;
export const THIRD_PARTY_APPS_OFF = 'third_party_apps_off';

/**
 * How the server is recognised: the record's CN (a member), or the Voices' CN form and the serial
 * the selected boat's mDNS advert gives, which the Device CA signs into the leaf (anyone).
 */
export type Pin = { cn: string } | { form: true; serial: string };
/** The serial in a Voice's Device leaf (galvanic functions/src/records/deviceLeaf.ts:16 OID_SERIAL). */
export const OID_VOICE_SERIAL = '1.3.6.1.4.1.99999.1.2';

export interface LocalTarget {
  serial: string;
  ip: string;
  pin: Pin;
}

export type LocalFailure =
  | { ok: false; kind: 'unreachable'; message: string }
  | { ok: false; kind: 'identity'; message: string }
  | { ok: false; kind: 'certificate_refused'; message: string };

export interface LocalOptions {
  relay: RelayTransport;
  log: (l: string) => void;
  /** Trust anchors (tests); default the Voices' (gw_ca.ts). */
  ca?: readonly string[];
  ports?: { rest: number; mqtt: number };
  connectWaitMs?: number;
}

function pinCheck(pin: Pin): (host: string, cert: PeerCertificate) => Error | undefined {
  return (_host, cert) => {
    const raw = cert.subject?.CN;
    const cn = (Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '')).toLowerCase();
    const ok = 'cn' in pin ? cn === pin.cn.toLowerCase() : VOICE_CN_FORM.test(cn) && leafSerialIs(cert, pin.serial);
    if (ok) return undefined;
    const e = new Error(`server CN ${cn} is not the pinned Voice`) as Error & { code: string };
    e.code = 'GW_IDENTITY';
    return e;
  };
}

/** The leaf's serial (canonical) is serial (canonical); a leaf without one never matches. */
function leafSerialIs(cert: PeerCertificate, serial: string): boolean {
  const raw = cert.raw instanceof Buffer ? certExtensionUtf8(cert.raw, OID_VOICE_SERIAL) : null;
  const want = canonicalSerial(serial);
  return raw !== null && want !== '' && canonicalSerial(raw) === want;
}

const IDENTITY_CODES = new Set([
  'GW_IDENTITY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_SIGNATURE_FAILURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'INVALID_PURPOSE',
  'CERT_UNTRUSTED',
  'INVALID_CA',
  'CERT_REVOKED',
  'CERT_CHAIN_TOO_LONG',
  'PATH_LENGTH_EXCEEDED',
]);

/** A TLS error: the Voice refused our certificate (an alert), our check refused the server, or no connection. */
export function classifyTlsError(e: unknown): 'refused' | 'identity' | 'unreachable' {
  const code = (e as { code?: unknown })?.code;
  const c = typeof code === 'string' ? code : '';
  if (IDENTITY_CODES.has(c)) return 'identity';
  // Only a TLS alert is the Voice refusing our certificate. A reset or a
  // broken pipe (a full listener, a device that accepts and closes, a lossy
  // link), a refused connection or a timeout is unreachable.
  if (/^ERR_SSL_.*ALERT/.test(c)) return 'refused';
  // TLS 1.2: OpenSSL's alert during our write comes as EPROTO, "… SSL alert number N".
  const m = (e as { message?: unknown })?.message;
  if (c === 'EPROTO' && typeof m === 'string' && /SSL alert number \d+/.test(m)) return 'refused';
  return 'unreachable';
}

interface Creds {
  /** PKCS#8 PEM. */
  key: string;
  leaf: NodeLeaf;
}

export class LocalTransport {
  readonly #o: LocalOptions;

  constructor(o: LocalOptions) {
    this.#o = o;
  }

  get #ports(): { rest: number; mqtt: number } {
    return this.#o.ports ?? { rest: LOCAL_REST_PORT, mqtt: LOCAL_MQTT_PORT };
  }
  get #ca(): string[] {
    return [...(this.#o.ca ?? GW_DEVICE_TRUST_PEM)];
  }

  #tlsOptions(t: LocalTarget, c: Creds): tls.ConnectionOptions {
    return {
      host: t.ip,
      ca: this.#ca,
      cert: c.leaf.certificate_pem,
      key: c.key,
      checkServerIdentity: pinCheck(t.pin),
      rejectUnauthorized: true,
    };
  }

  /**
   * One HTTPS request to the target's :8447. A TLS failure before any answer is
   * reported as tls (refused / identity / unreachable); an answer as answered.
   */
  #https(
    t: LocalTarget,
    c: Creds,
    method: string,
    path: string,
    query: string | null,
    body: Buffer | null,
    auth: string | null,
    signal: AbortSignal,
  ): Promise<{ tls: 'refused' | 'identity' | 'unreachable'; message: string } | { status: number; text: string } | { cancelled: true }> {
    const headers: Record<string, string> = {};
    if (body !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(body.length);
    }
    if (auth !== null) headers['X-GW-Auth'] = auth;
    const qs = query !== null && query.length > 0 ? `?${query}` : '';
    // An abort listener added to an already-aborted signal never fires.
    if (signal.aborted) return Promise.resolve({ cancelled: true });
    return new Promise((resolve) => {
      let done = false;
      let secured = false;
      const timers: NodeJS.Timeout[] = [];
      const finish = (r: Parameters<typeof resolve>[0]): void => {
        if (done) return;
        done = true;
        for (const x of timers) clearTimeout(x);
        signal.removeEventListener('abort', onAbort);
        resolve(r);
      };
      const req = https.request(
        { ...this.#tlsOptions(t, c), port: this.#ports.rest, method, path: `${path}${qs}`, headers, agent: false, servername: undefined },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (d: Buffer) => chunks.push(d));
          res.on('error', (e) => finish({ tls: classifyTlsError(e), message: e.message }));
          res.on('end', () => finish({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      const onAbort = (): void => {
        req.destroy();
        finish({ cancelled: true });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      req.on('socket', (sock) => {
        sock.on('secureConnect', () => {
          secured = true;
          timers.push(
            setTimeout(() => {
              req.destroy();
              finish({ tls: 'unreachable', message: `no answer header within ${HEADER_WAIT_MS / 1000} s` });
            }, HEADER_WAIT_MS),
          );
        });
      });
      timers.push(
        setTimeout(() => {
          if (secured) return;
          req.destroy();
          finish({ tls: 'unreachable', message: `no connection within ${(this.#o.connectWaitMs ?? LOCAL_CONNECT_WAIT_MS) / 1000} s` });
        }, this.#o.connectWaitMs ?? LOCAL_CONNECT_WAIT_MS),
      );
      req.on('error', (e) => finish({ tls: classifyTlsError(e), message: e.message }));
      req.end(body ?? undefined);
    });
  }

  /** A 403 third_party_apps_off from the Voice: the boat's refusal for both paths. */
  #refuse(boat: string, text: string): RelayFailure | null {
    if (text.trim() !== THIRD_PARTY_APPS_OFF) return null;
    this.#o.relay.state(boat).refusal = { word: THIRD_PARTY_APPS_OFF, via: 'local403' };
    this.#o.log(`the Voice refused the local path: ${THIRD_PARTY_APPS_OFF}`);
    return { ok: false, kind: 'refused', word: THIRD_PARTY_APPS_OFF, via: 'local403' };
  }

  #link(boat: string, t: LocalTarget, c: Creds): Link {
    let sock: tls.TLSSocket | null = null;
    return {
      masterId: t.serial,
      open: (fail) =>
        new Promise<Duplex | null>((resolve) => {
          const s = tls.connect({ ...this.#tlsOptions(t, c), port: this.#ports.mqtt });
          sock = s;
          const timer = setTimeout(() => {
            s.destroy();
            fail({ ok: false, kind: 'network', message: 'no MQTT connection' });
            resolve(null);
          }, this.#o.connectWaitMs ?? LOCAL_CONNECT_WAIT_MS);
          s.once('secureConnect', () => {
            clearTimeout(timer);
            resolve(s);
          });
          s.on('error', (e) => {
            clearTimeout(timer);
            fail({ ok: false, kind: 'network', message: e.message });
            resolve(null);
          });
        }),
      close: () => {
        sock?.destroy();
      },
      request: async (method, _voiceId, path, query, body, auth, signal): Promise<WriteAnswer> => {
        const a = await this.#https(t, c, method, path, query, body, auth, signal);
        if ('cancelled' in a) return { ok: false, kind: 'cancelled' };
        if ('tls' in a) return { ok: false, kind: 'network', message: a.message };
        const accepted = method === 'GET' ? a.status === 200 : a.status >= 200 && a.status < 300;
        if (accepted) return { ok: true, status: a.status, body: jsonOrText(a.text) };
        if (a.status === 403) {
          const r = this.#refuse(boat, a.text);
          if (r !== null) return r;
        }
        return { ok: false, kind: 'http', status: a.status, body: a.text };
      },
    };
  }

  /**
   * One read on board: the boat's refusal gate, the probe (leaf by leaf),
   * then the relay's read sequence over the local link.
   */
  async read<T>(
    boat: string,
    t: LocalTarget,
    cert: StoredLocalCert,
    o: { filters: readonly string[]; signal: AbortSignal; rest?: (get: RestGet, masterId: string) => Promise<T>; session?: (io: SessionIo) => Promise<T> },
  ): Promise<ReadOk<T> | RelayFailure | LocalFailure> {
    const st = this.#o.relay.state(boat);
    if (st.refusal !== null) return { ok: false, kind: 'refused', word: st.refusal.word, via: st.refusal.via };
    const key = cert.keyPem;
    let creds: Creds | null = null;
    let lastRefused = '';
    for (const leaf of cert.leaves) {
      const c = { key, leaf };
      const a = await this.#https(t, c, 'HEAD', HEALTH_PATH, null, null, null, o.signal);
      if ('cancelled' in a) return { ok: false, kind: 'cancelled' };
      if ('tls' in a) {
        if (a.tls === 'refused') {
          lastRefused = a.message;
          continue;
        }
        return a.tls === 'identity' ? { ok: false, kind: 'identity', message: a.message } : { ok: false, kind: 'unreachable', message: a.message };
      }
      if (a.status === 403) {
        // HEAD carries no body: the word comes from a GET of the same path.
        const g = await this.#https(t, c, 'GET', HEALTH_PATH, null, null, null, o.signal);
        if ('status' in g && g.status === 403) {
          const r = this.#refuse(boat, g.text);
          if (r !== null) return r;
        }
      }
      creds = c;
      break;
    }
    if (creds === null) return { ok: false, kind: 'certificate_refused', message: lastRefused || 'no leaf' };
    return this.#o.relay.run(boat, o, this.#link(boat, t, creds));
  }
}

function jsonOrText(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
