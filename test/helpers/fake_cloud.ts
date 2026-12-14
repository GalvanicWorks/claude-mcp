// An in-process fake of the cloud the connector talks to: the callable
// functions, the hosting's init.json, Identity Toolkit and Secure Token.
// Every request is recorded with its method, path, headers and body.
//
// Author: Piero Zucchelli

import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { PRODUCTION_ENDPOINTS, type Endpoints } from '../../src/endpoints.js';

export interface Recorded {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A scripted callable answer: a result object, or an error; 'hang' never answers; 'raw' is an HTTP status with a text body. */
export type Answer =
  | { result: Record<string, unknown> }
  | { error: { status: string; message: string; details?: Record<string, unknown> }; http?: number }
  | { raw: number; body: string }
  | 'hang';

export function unsignedJwt(payload: Record<string, unknown>): string {
  const b = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'none' })}.${b(payload)}.sig`;
}

export class FakeCloud {
  readonly requests: Recorded[] = [];
  /** Per callable name: answers in order, the last repeats. */
  readonly answers = new Map<string, Answer[]>();
  readonly counts = new Map<string, number>();
  /** WP-C4: a callable answered from its data (e.g. K2 signing the CSR's key); before answers. */
  readonly handlers = new Map<string, (data: unknown) => Answer>();
  webConfig: { status: number; body: unknown } = { status: 200, body: { apiKey: 'test-api-key', projectId: 'p' } };
  uid = 'uid-1';
  userUuid = '11111111-2222-3333-4444-555555555555';
  idTokenSeconds = 3600;
  gwjwtLifetimeS = 3600;
  /** Secure Token refusal message, null = accepted. */
  refreshRefusal: string | null = null;
  /** The HTTP status of the Secure Token refusal (Firebase answers 400; 503/429 for a transient error). */
  refreshRefusalStatus = 400;
  nowS: () => number = () => Math.floor(Date.now() / 1000);
  #issued = 0;
  #signIns = 0;
  #server: http.Server;
  #hanging: http.ServerResponse[] = [];
  base = '';

  constructor() {
    this.#server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => this.#handle(req, res, Buffer.concat(chunks).toString('utf8')));
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.#server.listen(0, '127.0.0.1', r));
    this.base = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    for (const r of this.#hanging) r.destroy();
    this.#server.closeAllConnections();
    await new Promise<void>((r) => this.#server.close(() => r()));
  }

  endpoints(extra: Partial<Endpoints> = {}): Endpoints {
    return {
      ...PRODUCTION_ENDPOINTS,
      functionsBase: `${this.base}/fn/`,
      signinPage: `${this.base}/mcp-signin`,
      webConfig: `${this.base}/__/firebase/init.json`,
      identityToolkit: `${this.base}/itk/`,
      secureToken: `${this.base}/st/`,
      weatherBase: `${this.base}/weather`,
      ...extra,
    };
  }

  script(name: string, answers: Answer[]): void {
    this.answers.set(name, answers);
  }

  calls(name: string): Recorded[] {
    return this.requests.filter((r) => r.path === `/fn/${name}`);
  }

  callableNames(): string[] {
    return this.requests.filter((r) => r.path.startsWith('/fn/')).map((r) => r.path.slice(4));
  }

  idToken(): string {
    return unsignedJwt({ user_id: this.uid, n: ++this.#issued });
  }

  #handle(req: http.IncomingMessage, res: http.ServerResponse, body: string): void {
    const url = new URL(req.url ?? '/', 'http://x');
    this.requests.push({ method: req.method ?? '', path: url.pathname, headers: req.headers, body });
    const json = (status: number, o: unknown): void => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (url.pathname === '/__/firebase/init.json') return json(this.webConfig.status, this.webConfig.body);
    if (url.pathname === '/itk/accounts:signInWithCustomToken') {
      return json(200, { idToken: this.idToken(), refreshToken: `refresh-${++this.#signIns}`, expiresIn: String(this.idTokenSeconds) });
    }
    if (url.pathname === '/st/token') {
      if (this.refreshRefusal !== null) return json(this.refreshRefusalStatus, { error: { code: this.refreshRefusalStatus, message: this.refreshRefusal } });
      return json(200, {
        id_token: this.idToken(),
        refresh_token: new URLSearchParams(body).get('refresh_token') ?? '',
        expires_in: String(this.idTokenSeconds),
        user_id: this.uid,
      });
    }
    if (url.pathname.startsWith('/weather/')) return json(200, { path: url.pathname, q: url.search });
    if (url.pathname.startsWith('/fn/')) {
      const name = url.pathname.slice(4);
      const n = this.counts.get(name) ?? 0;
      this.counts.set(name, n + 1);
      const h = this.handlers.get(name);
      const list = h !== undefined ? [h((JSON.parse(body || '{}') as { data?: unknown }).data)] : (this.answers.get(name) ?? this.#defaults(name));
      const a = list[Math.min(n, list.length - 1)];
      if (a === undefined) return json(404, { error: { status: 'NOT_FOUND', message: 'no script' } });
      if (a === 'hang') {
        this.#hanging.push(res);
        return;
      }
      if ('raw' in a) {
        res.writeHead(a.raw, { 'Content-Type': 'text/html' });
        res.end(a.body);
        return;
      }
      if ('error' in a) return json(a.http ?? 400, { error: a.error });
      return json(200, { result: a.result });
    }
    json(404, { error: { status: 'NOT_FOUND', message: url.pathname } });
  }

  #defaults(name: string): Answer[] {
    switch (name) {
      case 'issueGwJwt':
        return [
          {
            result: {
              token: unsignedJwt({ sub: this.userUuid, i: this.counts.get(name) }),
              expires_at: this.nowS() + this.gwjwtLifetimeS,
              user_uuid: this.userUuid,
              boats: ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'],
              boats_ro: [],
            },
          },
        ];
      case 'listUserBoats':
        return [
          {
            result: {
              boats: [
                { boat_uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', name: 'Andrew', role: 'owner', remote_access: true, stay_connected: false },
              ],
            },
          },
        ];
      case 'listMyPersonKeys':
        // The owner already has the app's key (galvanic functions/src/records/personKeys.ts listMyPersonKeysCore).
        return [{ result: { keys: [{ kid: 'app-kid', pub: 'p', label: 'Pixel 8', created_at: 1, removed_at: null }] } }];
      case 'registerPersonKey':
        return [{ result: { kid: 'k', created: true, attestation: null } }];
      case 'removePersonKey':
        return [{ result: { removed: true } }];
      case 'nodeSignInExchange':
        return [{ result: { custom_token: 'custom-token-1' } }];
      // WP-C4: no Node Local CA yet (localCa.ts step 4), and no record issued.
      case 'issueNodeLocalCertificate':
        return [{ error: { status: 'FAILED_PRECONDITION', message: 'Node Local CA not available', details: { reason: 'not_configured' } } }];
      case 'getBoatRecord':
        return [{ result: { boat_uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', record_b64url: null, counter: null, issuer_seq: null } }];
      default:
        return [];
    }
  }
}

/** The calls of a JSON body's data member. */
export function dataOf(r: Recorded): unknown {
  return (JSON.parse(r.body) as { data: unknown }).data;
}
