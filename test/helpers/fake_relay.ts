// An in-process fake of the relay: /boat/<uuid>/mqtt (WebSocket, subprotocol
// mqtt, handed to FakeBroker) and /device/<id>/... (REST). Scripted answers
// per path kind; every request recorded with method, path and full headers.
//
// Author: Piero Zucchelli

import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { createWebSocketStream, WebSocketServer, type WebSocket } from 'ws';

import { FakeBroker } from './fake_broker.js';

export interface RelayRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  /** The header names in the order and case received. */
  rawNames: string[];
  /** The request body bytes (WP-C6, additive). */
  body: Buffer;
}

export type RelayReply = { status: number; body: string; headers?: Record<string, string> } | 'accept';

export class FakeRelay {
  readonly broker = new FakeBroker();
  readonly requests: RelayRequest[] = [];
  /** Answers for /boat/ upgrades, in order (the last repeats). Default: accept. */
  boatReplies: RelayReply[] = ['accept'];
  /** Answer for a /device/ GET: by path (without query), else default. */
  deviceReplies = new Map<string, { status: number; body: string; headers?: Record<string, string> }>();
  deviceDefault: { status: number; body: string; headers?: Record<string, string> } = { status: 200, body: '{"ok":true}' };
  /** Optional per-token decision (observer tests): returns a reply, or null for the scripted one. */
  decide: ((auth: string | undefined, req: RelayRequest) => RelayReply | null) | null = null;
  /** Called with the server socket once a /boat/ session is accepted. */
  onAccept: ((ws: WebSocket) => void) | null = null;
  readonly sockets: WebSocket[] = [];
  #boatN = 0;
  #server: http.Server;
  #wss = new WebSocketServer({ noServer: true, handleProtocols: (p) => (p.has('mqtt') ? 'mqtt' : false) });
  base = '';
  wsBase = '';

  constructor() {
    this.#server = http.createServer((req, res) => this.#rest(req, res));
    this.#server.on('upgrade', (req, socket, head) => this.#upgrade(req, socket, head));
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.#server.listen(0, '127.0.0.1', r));
    const port = (this.#server.address() as AddressInfo).port;
    this.base = `http://127.0.0.1:${port}`;
    this.wsBase = `ws://127.0.0.1:${port}`;
    return this;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.terminate();
    this.#server.closeAllConnections();
    await new Promise<void>((r) => this.#server.close(() => r()));
  }

  #record(req: http.IncomingMessage, body: Buffer = Buffer.alloc(0)): RelayRequest {
    const rawNames: string[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) rawNames.push(req.rawHeaders[i] ?? '');
    const r = { method: req.method ?? '', path: req.url ?? '', headers: req.headers, rawNames, body };
    this.requests.push(r);
    return r;
  }

  boatRequests(): RelayRequest[] {
    return this.requests.filter((r) => r.path.startsWith('/boat/'));
  }
  deviceRequests(): RelayRequest[] {
    return this.requests.filter((r) => r.path.startsWith('/device/'));
  }

  #upgrade(req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
    const r = this.#record(req);
    const reply = this.decide?.(req.headers.authorization, r) ?? this.boatReplies[Math.min(this.#boatN, this.boatReplies.length - 1)] ?? 'accept';
    this.#boatN++;
    if (reply !== 'accept') {
      const hdr = Object.entries({ 'Content-Type': 'text/plain; charset=utf-8', ...(reply.headers ?? {}) })
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join('');
      socket.end(
        `HTTP/1.1 ${reply.status} X\r\n${hdr}Content-Length: ${Buffer.byteLength(reply.body)}\r\nConnection: close\r\n\r\n${reply.body}`,
      );
      return;
    }
    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      this.sockets.push(ws);
      this.broker.attach(createWebSocketStream(ws));
      this.onAccept?.(ws);
    });
  }

  #rest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => this.#answer(req, res, Buffer.concat(chunks)));
  }

  #answer(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer): void {
    const r = this.#record(req, body);
    const p = (req.url ?? '').split('?')[0] ?? '';
    const decided = this.decide?.(req.headers.authorization, r);
    const reply = decided && decided !== 'accept' ? decided : (this.deviceReplies.get(p) ?? this.deviceDefault);
    res.writeHead(reply.status, { 'Content-Type': 'application/json', ...(reply.headers ?? {}) });
    res.end(reply.body);
  }
}

/** The relay's 403 body: the word and the newline http.Error appends. */
export const refusal = (word: string): RelayReply => ({ status: 403, body: `${word}\n` });
