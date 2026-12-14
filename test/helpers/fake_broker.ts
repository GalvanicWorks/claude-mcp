// An MQTT 3.1.1 broker over one byte stream, enough for the connector's
// relay reads: CONNECT→CONNACK, SUBSCRIBE→SUBACK then the matching retained
// messages, UNSUBSCRIBE→UNSUBACK, PINGREQ→PINGRESP. Records the client ids
// and every subscription. Built on mqtt-packet.
//
// WP-C6 (additive): a client PUBLISH is recorded in published[] with its QoS
// and retain, acknowledged (QoS 1 PUBACK; QoS 2 PUBREC, then PUBCOMP on the
// PUBREL), delivered to every matching subscriber, kept when retained, and
// handed to onPublish (a scripted Voice).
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
  /** Every client PUBLISH, in order. */
  readonly published: { topic: string; payload: Buffer; qos: 0 | 1 | 2; retain: boolean }[] = [];
  /** A scripted Voice: called after each client PUBLISH is recorded. */
  onPublish: ((p: { topic: string; payload: Buffer; qos: 0 | 1 | 2; retain: boolean }) => void) | null = null;
  /** Leave PUBACK / PUBREC unsent (a broker that never acknowledges). */
  withholdAcks = false;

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
        case 'publish': {
          const payload = Buffer.isBuffer(pk.payload) ? pk.payload : Buffer.from(pk.payload);
          const rec = { topic: pk.topic, payload, qos: pk.qos, retain: pk.retain };
          this.published.push(rec);
          if (pk.retain) this.retain(pk.topic, payload);
          if (!this.withholdAcks) {
            if (pk.qos === 1) send({ cmd: 'puback', messageId: pk.messageId ?? 0 });
            if (pk.qos === 2) send({ cmd: 'pubrec', messageId: pk.messageId ?? 0 });
          }
          this.publish(pk.topic, payload);
          this.onPublish?.(rec);
          break;
        }
        case 'pubrel':
          send({ cmd: 'pubcomp', messageId: pk.messageId ?? 0 });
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
    const b = typeof payload === 'string' ? Buffer.from(payload) : Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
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
