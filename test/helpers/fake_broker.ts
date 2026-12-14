// An MQTT 3.1.1 broker over one byte stream, enough for the connector's
// relay reads: CONNECT→CONNACK, SUBSCRIBE→SUBACK then the matching retained
// messages, UNSUBSCRIBE→UNSUBACK, PINGREQ→PINGRESP. Records the client ids
// and every subscription. Built on mqtt-packet.
//
// Author: Piero Zucchelli

import type { Duplex } from 'node:stream';

import { generate, parser, type Packet } from 'mqtt-packet';

import { topicMatches } from '../../src/boat/cache.js';

export class FakeBroker {
  readonly retained = new Map<string, Buffer>();
  readonly clientIds: string[] = [];
  /** Every SUBSCRIBE's filters, in order. */
  readonly subscribes: string[][] = [];
  readonly unsubscribes: string[][] = [];
  /** A pause before each retained message after a SUBACK, keeping the stream's order (later packets wait behind it). */
  retainedDelayMs = 0;
  readonly #clients = new Set<{ stream: Duplex; filters: Set<string> }>();

  retain(topic: string, payload: unknown): void {
    const b = typeof payload === 'string' ? Buffer.from(payload) : Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
    if (b.length === 0) this.retained.delete(topic);
    else this.retained.set(topic, b);
  }

  attach(stream: Duplex): void {
    const c = { stream, filters: new Set<string>() };
    this.#clients.add(c);
    const p = parser({ protocolVersion: 4 });
    // One ordered output queue per client, as one TCP stream.
    let chain: Promise<void> = Promise.resolve();
    const send = (pk: Packet, delayMs = 0): void => {
      chain = chain
        .then(() => (delayMs > 0 ? new Promise<void>((r) => setTimeout(r, delayMs)) : undefined))
        .then(() => {
          if (!stream.destroyed) stream.write(generate(pk));
        });
    };
    p.on('packet', (pk: Packet) => {
      switch (pk.cmd) {
        case 'connect':
          this.clientIds.push(pk.clientId);
          send({ cmd: 'connack', returnCode: 0, sessionPresent: false });
          break;
        case 'subscribe': {
          const filters = pk.subscriptions.map((s) => s.topic);
          this.subscribes.push(filters);
          for (const f of filters) c.filters.add(f);
          send({ cmd: 'suback', messageId: pk.messageId ?? 0, granted: filters.map(() => 0) });
          for (const [topic, payload] of this.retained) {
            if (filters.some((f) => topicMatches(f, topic))) {
              send({ cmd: 'publish', topic, payload, qos: 0, retain: true, dup: false }, this.retainedDelayMs);
            }
          }
          break;
        }
        case 'unsubscribe':
          this.unsubscribes.push([...pk.unsubscriptions]);
          send({ cmd: 'unsuback', messageId: pk.messageId ?? 0, granted: [] });
          break;
        case 'pingreq':
          send({ cmd: 'pingresp' });
          break;
        case 'disconnect':
          stream.end();
          break;
        default:
          break;
      }
    });
    stream.on('data', (b: Buffer) => p.parse(b));
    stream.on('error', () => undefined);
    stream.on('close', () => this.#clients.delete(c));
    stream.on('end', () => this.#clients.delete(c));
  }

  /** A live (not retained) publish to every connected client whose filters match. */
  publish(topic: string, payload: unknown): void {
    const b = typeof payload === 'string' ? Buffer.from(payload) : Buffer.from(JSON.stringify(payload));
    for (const c of this.#clients) {
      if ([...c.filters].some((f) => topicMatches(f, topic)) && !c.stream.destroyed) {
        c.stream.write(generate({ cmd: 'publish', topic, payload: b, qos: 0, retain: false, dup: false }));
      }
    }
  }

  get connected(): number {
    return this.#clients.size;
  }
}
