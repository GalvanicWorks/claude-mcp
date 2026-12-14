// A fake master Voice on board (WP-C4): :8447 HTTPS (client certificate
// required, the Node Local CAs as trust; leaf only, as firmware rest_tls.cpp)
// and :8887 MQTT over TLS 1.2 (the chain, as node-listener.conf) piped into
// a FakeBroker. 403 third_party_apps_off while `off`.
//
// W3 fix C4-3: a Node TLS server refuses a client certificate by closing the
// connection, with no alert; the firmware's OpenSSL server (rest_tls.cpp:22,
// SSL_VERIFY_PEER | SSL_VERIFY_FAIL_IF_NO_PEER_CERT) sends a TLS alert. With
// `openssl: true` the :8447 TLS is OpenSSL's (socat OPENSSL-LISTEN, verify=1)
// in front of the same plain HTTP handler, so a refusal is an alert as on a
// Voice.
//
// Author: Piero Zucchelli

import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

import { FakeBroker } from './fake_broker.js';
import type { Issued } from './mini_ca.js';

export interface VoiceRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export class FakeVoice {
  readonly broker = new FakeBroker();
  readonly requests: VoiceRequest[] = [];
  off = false;
  replies = new Map<string, { status: number; body: string }>();
  restConnections = 0;
  mqttConnections = 0;
  ports = { rest: 0, mqtt: 0 };
  #rest: https.Server | http.Server;
  #mqtt: tls.Server;
  #sockets = new Set<tls.TLSSocket>();
  #o: { server: Issued; nodeCas: string[]; restMaxVersion?: tls.SecureVersion; openssl?: boolean };
  #front: ChildProcess | null = null;
  #dir: string | null = null;

  constructor(o: { server: Issued; chain: string[]; nodeCas: string[]; restMaxVersion?: tls.SecureVersion; openssl?: boolean }) {
    this.#o = o;
    const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          this.requests.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
          if (this.off) {
            res.writeHead(403, { 'Content-Type': 'text/plain', Connection: 'close' });
            res.end('third_party_apps_off');
            return;
          }
          const r = this.replies.get((req.url ?? '').split('?')[0] ?? '') ?? { status: 200, body: '{"ok":true}' };
          res.writeHead(r.status, { 'Content-Type': 'application/json' });
          res.end(r.body);
        });
    };
    if (o.openssl === true) {
      this.#rest = http.createServer(handler);
      this.#rest.on('connection', () => this.restConnections++);
    } else {
      this.#rest = https.createServer(
        {
          key: o.server.keyPem,
          cert: o.server.certPem,
          ca: o.nodeCas,
          requestCert: true,
          rejectUnauthorized: true,
          ...(o.restMaxVersion ? { maxVersion: o.restMaxVersion } : {}),
        },
        handler,
      );
      this.#rest.on('secureConnection', () => this.restConnections++);
    }
    this.#mqtt = tls.createServer(
      {
        key: o.server.keyPem,
        cert: [o.server.certPem, ...o.chain].join(''),
        ca: o.nodeCas,
        requestCert: true,
        rejectUnauthorized: true,
        maxVersion: 'TLSv1.2',
      },
      (sock) => {
        this.mqttConnections++;
        this.#sockets.add(sock);
        sock.on('close', () => this.#sockets.delete(sock));
        sock.on('error', () => undefined);
        this.broker.attach(sock);
      },
    );
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.#rest.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => this.#mqtt.listen(0, '127.0.0.1', r));
    let rest = (this.#rest.address() as AddressInfo).port;
    if (this.#o.openssl === true) rest = await this.#startFront(rest);
    this.ports = { rest, mqtt: (this.#mqtt.address() as AddressInfo).port };
    return this;
  }

  /** socat OPENSSL-LISTEN on a free port, forwarding to the plain handler on backend; its port once it accepts. */
  async #startFront(backend: number): Promise<number> {
    const dir = mkdtempSync(path.join(tmpdir(), 'gw-voice-'));
    this.#dir = dir;
    writeFileSync(path.join(dir, 'cert.pem'), this.#o.server.certPem);
    writeFileSync(path.join(dir, 'key.pem'), this.#o.server.keyPem);
    writeFileSync(path.join(dir, 'cas.pem'), this.#o.nodeCas.join(''));
    const probe = net.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    const max = this.#o.restMaxVersion === 'TLSv1.2' ? ',openssl-max-proto-version=TLS1.2' : '';
    this.#front = spawn(
      'socat',
      [
        `OPENSSL-LISTEN:${port},bind=127.0.0.1,reuseaddr,fork,cert=${path.join(dir, 'cert.pem')},key=${path.join(dir, 'key.pem')},cafile=${path.join(dir, 'cas.pem')},verify=1${max}`,
        `TCP:127.0.0.1:${backend}`,
      ],
      { stdio: 'ignore' },
    );
    for (let i = 0; i < 100; i++) {
      const up = await new Promise<boolean>((r) => {
        const c = net.connect(port, '127.0.0.1', () => {
          c.destroy();
          r(true);
        });
        c.on('error', () => r(false));
      });
      if (up) return port;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('socat did not listen');
  }

  async stop(): Promise<void> {
    this.#front?.kill();
    if (this.#dir !== null) rmSync(this.#dir, { recursive: true, force: true });
    this.#rest.closeAllConnections();
    for (const s of this.#sockets) s.destroy();
    await new Promise<void>((r) => this.#rest.close(() => r()));
    await new Promise<void>((r) => this.#mqtt.close(() => r()));
  }
}
