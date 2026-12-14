// WP-C4: finding the selected boat's master by mDNS (src/transport/discover.ts).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { test } from 'node:test';

import makeMdns from 'multicast-dns';

import {
  type Advert,
  discover,
  MDNS_PTR_WAIT_MS,
  MDNS_RECORD_WAIT_MS,
  MDNS_RESOLVE_WAIT_MS,
  type MdnsSocket,
  parseTxt,
  selectMaster,
  SERVICE,
} from '../src/transport/discover.js';

const BOAT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const OTHER = 'ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee';

const adv = (o: Partial<Advert>): Advert => ({
  instance: 'i',
  serial: 'gw-gv-2622-0002',
  isFleetMaster: false,
  fleetMasterIp: null,
  fleetMasterId: null,
  boatUuid: BOAT,
  ip: '10.0.0.2',
  product: 'GalvanicVoice',
  ...o,
});

/** The firmware's TXT layout (fleet_election.cpp:3657-3685). */
const txt = (o: { serial: string; master: boolean; masterIp?: string; masterId?: string; boat?: string | null }): Buffer[] =>
  [
    'manufacturer=Galvanic Works',
    'product=GalvanicVoice',
    'vendor=GalvanicWorks',
    `serial=${o.serial}`,
    'version=1.0',
    `is_fleet_master=${o.master}`,
    `fleet_master_ip=${o.masterIp ?? ''}`,
    `fleet_master_id=${o.masterId ?? ''}`,
    ...(o.boat === null ? [] : [`boat_uuid=${o.boat ?? BOAT}`]),
  ].map((s) => Buffer.from(s));

test('D1 parseTxt', () => {
  assert.deepEqual(parseTxt([Buffer.from('k=v'), Buffer.from('a=b=c'), Buffer.from('flag'), Buffer.from('UPPER=x')]), {
    k: 'v',
    a: 'b=c',
    flag: '',
    upper: 'x',
  });
});

test('D2-D6 selectMaster: own master; boat filter; satellite hints; satellites never targets; first master wins', () => {
  assert.deepEqual(selectMaster([adv({ isFleetMaster: true })], BOAT), { ok: true, target: { serial: 'gw-gv-2622-0002', ip: '10.0.0.2', via: 'master' } });
  for (const boatUuid of [OTHER, '', null]) {
    assert.deepEqual(selectMaster([adv({ isFleetMaster: true, boatUuid })], BOAT), { ok: false, reason: 'no_master_on_network' });
  }
  assert.deepEqual(selectMaster([adv({ fleetMasterIp: '10.0.0.9', fleetMasterId: 'GW-GV-2622-0009' })], BOAT), {
    ok: true,
    target: { serial: 'gw-gv-2622-0009', ip: '10.0.0.9', via: 'satellite', own_advert: false },
  });
  assert.deepEqual(selectMaster([adv({ fleetMasterIp: '10.0.0.9', fleetMasterId: '' })], BOAT), { ok: false, reason: 'master_not_identified' });
  assert.deepEqual(selectMaster([adv({ fleetMasterIp: 'unknown', fleetMasterId: 'gw-gv-2622-0009' })], BOAT), { ok: false, reason: 'no_master_on_network' });
  assert.deepEqual(selectMaster([adv({})], BOAT), { ok: false, reason: 'no_master_on_network' });
  const two = selectMaster([adv({ isFleetMaster: true, serial: 'gw-gv-2622-0005', ip: '10.0.0.5' }), adv({ isFleetMaster: true })], BOAT);
  assert.equal(two.ok && two.target.serial, 'gw-gv-2622-0005');
});

class FakeMdns implements MdnsSocket {
  queries: { name: string; type: string }[][] = [];
  destroyed = 0;
  onQuery: ((q: { name: string; type: string }[], s: FakeMdns) => void) | null = null;
  #resp: ((p: unknown) => void)[] = [];
  #err: ((e: Error) => void)[] = [];
  query(q: { questions: { name: string; type: string }[] }): void {
    this.queries.push(q.questions);
    this.onQuery?.(q.questions, this);
  }
  on(ev: 'response' | 'error', fn: (x: never) => void): void {
    if (ev === 'response') this.#resp.push(fn as (p: unknown) => void);
    else this.#err.push(fn as (e: Error) => void);
  }
  respond(p: unknown): void {
    for (const f of this.#resp) f(p);
  }
  error(e: Error): void {
    for (const f of this.#err) f(e);
  }
  destroy(): void {
    this.destroyed++;
  }
}

function clock() {
  let now = 0;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  return {
    setTimer: (fn: () => void, ms: number) => {
      const t = { at: now + ms, fn, live: true };
      timers.push(t);
      return { cancel: () => (t.live = false) };
    },
    advance(ms: number) {
      now += ms;
      for (const t of timers.filter((x) => x.live && x.at <= now).sort((a, b) => a.at - b.at)) {
        t.live = false;
        t.fn();
      }
    },
  };
}

const full = (name: string, serial: string, master: boolean, ip: string) => ({
  answers: [{ name: SERVICE, type: 'PTR', data: name }],
  additionals: [
    { name, type: 'SRV', data: { port: 80, target: `${serial}.local` } },
    { name, type: 'TXT', data: txt({ serial, master }) },
    { name: `${serial}.local`, type: 'A', data: ip },
  ],
});

test('D7 one packet with PTR+SRV+TXT+A resolves before the PTR window; nothing → no_master_on_network at the window; socket destroyed', async () => {
  const m = new FakeMdns();
  const c = clock();
  m.onQuery = (q, s) => {
    if (q[0]!.type === 'PTR') setImmediate(() => s.respond(full('gw-gv-2622-0002._galvanicworks._tcp.local', 'gw-gv-2622-0002', true, '10.0.0.2')));
  };
  const r = await discover(BOAT, { signal: new AbortController().signal, mdns: () => m, log: () => undefined, setTimer: c.setTimer });
  assert.deepEqual(r, { ok: true, target: { serial: 'gw-gv-2622-0002', ip: '10.0.0.2', via: 'master' } });
  assert.equal(m.destroyed, 1);
  const e = new FakeMdns();
  const p = discover(BOAT, { signal: new AbortController().signal, mdns: () => e, log: () => undefined, setTimer: c.setTimer });
  c.advance(MDNS_PTR_WAIT_MS - 1);
  let settled = false;
  void p.then(() => (settled = true));
  await new Promise((r2) => setImmediate(r2));
  assert.equal(settled, false);
  c.advance(1);
  assert.deepEqual(await p, { ok: false, reason: 'no_master_on_network' });
  assert.equal(e.destroyed, 1);
  const ac = new AbortController();
  const a = new FakeMdns();
  const pa = discover(BOAT, { signal: ac.signal, mdns: () => a, log: () => undefined, setTimer: c.setTimer });
  ac.abort();
  assert.deepEqual(await pa, { ok: false, reason: 'cancelled' });
  assert.equal(a.destroyed, 1);
});

test('D8 PTR only → SRV+TXT asked, then A', async () => {
  const m = new FakeMdns();
  const c = clock();
  const name = 'x._galvanicworks._tcp.local';
  m.onQuery = (q, s) => {
    const t = q.map((x) => x.type).join(',');
    setImmediate(() => {
      if (t === 'PTR') s.respond({ answers: [{ name: SERVICE, type: 'PTR', data: name }] });
      if (t === 'SRV,TXT') {
        s.respond({
          answers: [
            { name, type: 'SRV', data: { port: 80, target: 'h.local' } },
            { name, type: 'TXT', data: txt({ serial: 'gw-gv-2622-0002', master: true }) },
          ],
        });
      }
      if (t === 'A') s.respond({ answers: [{ name: 'h.local', type: 'A', data: '10.0.0.7' }] });
    });
  };
  const r = await discover(BOAT, { signal: new AbortController().signal, mdns: () => m, log: () => undefined, setTimer: c.setTimer });
  assert.deepEqual(r, { ok: true, target: { serial: 'gw-gv-2622-0002', ip: '10.0.0.7', via: 'master' } });
  assert.deepEqual(m.queries.map((q) => q.map((x) => x.type).join(',')), ['PTR', 'SRV,TXT', 'A']);
  assert.ok(MDNS_RESOLVE_WAIT_MS === 3000 && MDNS_RECORD_WAIT_MS === 2000);
});

test('D9 a socket error → discovery_failed, one log line per call, no throw', async () => {
  const lines: string[] = [];
  const m = new FakeMdns();
  m.onQuery = (_q, s) => setImmediate(() => s.error(new Error('bind EADDRINUSE')));
  const r = await discover(BOAT, { signal: new AbortController().signal, mdns: () => m, log: (l) => lines.push(l), setTimer: clock().setTimer });
  assert.deepEqual(r, { ok: false, reason: 'discovery_failed' });
  assert.equal(lines.length, 1);
  assert.equal(m.destroyed, 1);
});

test('D10 real multicast-dns: the firmware TXT layout, through the library\'s wire decoding, is found', async (t) => {
  // This host's loopback has no MULTICAST flag: the responder answers by
  // unicast to the discovering socket (multicast-dns respond(packet, rinfo)).
  const freePort = () =>
    new Promise<number>((resolve) => {
      const s = dgram.createSocket('udp4');
      s.bind(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });
  const p = await freePort();
  const q = await freePort();
  const responder = makeMdns({ port: q, interface: '127.0.0.1', ip: '127.0.0.1', multicast: false });
  const name = 'gw-gv-2622-0002._galvanicworks._tcp.local';
  const timer = setInterval(() => {
    responder.respond(
      {
        answers: [{ name: SERVICE, type: 'PTR', data: name }],
        additionals: [
          { name, type: 'SRV', data: { port: 80, target: 'gw-gv-2622-0002.local' } },
          { name, type: 'TXT', data: txt({ serial: 'gw-gv-2622-0002', master: true }) },
          { name: 'gw-gv-2622-0002.local', type: 'A', data: '127.0.0.1' },
        ],
      },
      { port: p, address: '127.0.0.1' },
    );
  }, 50);
  t.after(() => {
    clearInterval(timer);
    responder.destroy();
  });
  const r = await discover(BOAT, {
    signal: new AbortController().signal,
    mdns: () => makeMdns({ port: p, interface: '127.0.0.1', ip: '127.0.0.1', multicast: false }) as unknown as MdnsSocket,
    log: () => undefined,
  });
  assert.deepEqual(r, { ok: true, target: { serial: 'gw-gv-2622-0002', ip: '127.0.0.1', via: 'master' } });
});

test("C4-1b a satellite's fleet_master_ip target says whether it is that master's own advert of the boat", () => {
  const sat = adv({ serial: 'gw-gv-2622-0003', fleetMasterIp: '10.0.0.9', fleetMasterId: 'GW-GV-2622-0009' });
  const own = (o: Partial<Advert>) => adv({ serial: 'gw-gv-2622-0009', ip: '10.0.0.9', ...o });
  const t = (r: ReturnType<typeof selectMaster>): unknown => (r.ok ? (r.target as unknown as Record<string, unknown>)['own_advert'] : r.reason);
  assert.equal(t(selectMaster([sat], BOAT)), false, 'no advert of the master');
  assert.equal(t(selectMaster([sat, own({})], BOAT)), true);
  assert.equal(t(selectMaster([sat, own({ ip: '10.0.0.10' })], BOAT)), false, 'the master advertises another ip');
  assert.equal(t(selectMaster([sat, own({ boatUuid: OTHER })], BOAT)), false, "another boat's advert");
});
