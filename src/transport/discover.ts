// Doc 0132 §4.1.3 (WP-C4): finding the selected boat's master Voice on the
// local network. One bounded mDNS query per discovery, PTR
// _galvanicworks._tcp.local, the TXT layout of the firmware's advert
// (galvanicvoice-firmware services/network/fleet_election.cpp:3657-3685).
// Only adverts of the selected boat (TXT boat_uuid equal to it; an empty or
// absent boat_uuid never matches) are considered; the target is the master:
// its own advert first, else a satellite's fleet_master_ip with
// fleet_master_id. A satellite is never a target.
//
// Waits are the app's (galvanic discovery_service.dart): PTR 2000 ms (:623),
// SRV+TXT together 3000 ms (:977), A 2000 ms (:1008).
//
// Author: Piero Zucchelli

import makeMdns from 'multicast-dns';

import { canonicalSerial, isVoiceSerial } from '../signing/serial.js';

export const SERVICE = '_galvanicworks._tcp.local';
export const MDNS_PTR_WAIT_MS = 2000;
export const MDNS_RESOLVE_WAIT_MS = 3000;
export const MDNS_RECORD_WAIT_MS = 2000;

export interface Advert {
  instance: string;
  serial: string | null;
  isFleetMaster: boolean;
  fleetMasterIp: string | null;
  fleetMasterId: string | null;
  boatUuid: string | null;
  ip: string | null;
  product: string;
}

/**
 * own_advert (a satellite's hint): the master's own advert of the selected boat names the same
 * serial at the same ip. A non-member dials a hint only then (src/transport/choose.ts).
 */
export type Target = { serial: string; ip: string; via: 'master' } | { serial: string; ip: string; via: 'satellite'; own_advert: boolean };
export type DiscoverResult = { ok: true; target: Target } | { ok: false; reason: string };

/** TXT strings key=value, split at the first '='; keys lowercase. */
export function parseTxt(data: Buffer[] | Buffer | string | (string | Buffer)[]): Record<string, string> {
  const items = Array.isArray(data) ? data : [data];
  const out: Record<string, string> = {};
  for (const it of items) {
    const s = typeof it === 'string' ? it : Buffer.from(it).toString('utf8');
    const i = s.indexOf('=');
    const k = (i < 0 ? s : s.slice(0, i)).toLowerCase();
    if (k.length > 0) out[k] = i < 0 ? '' : s.slice(i + 1);
  }
  return out;
}

export function selectMaster(adverts: readonly Advert[], boat: string): DiscoverResult {
  const ours = adverts.filter(
    (a) => a.product.includes('GalvanicVoice') && a.boatUuid !== null && a.boatUuid.length > 0 && a.boatUuid.toLowerCase() === boat.toLowerCase(),
  );
  const master = ours.find((a) => a.isFleetMaster && a.serial !== null && a.ip !== null);
  if (master) return { ok: true, target: { serial: canonicalSerial(master.serial!), ip: master.ip!, via: 'master' } };
  let unidentified = false;
  for (const a of ours) {
    const ip = a.fleetMasterIp;
    if (ip === null || ip === '' || ip === 'unknown') continue;
    const id = a.fleetMasterId === null ? '' : canonicalSerial(a.fleetMasterId);
    if (isVoiceSerial(id)) {
      const own = ours.some((m) => m.serial !== null && canonicalSerial(m.serial) === id && m.ip === ip);
      return { ok: true, target: { serial: id, ip, via: 'satellite', own_advert: own } };
    }
    unidentified = true;
  }
  return { ok: false, reason: unidentified ? 'master_not_identified' : 'no_master_on_network' };
}

interface Rr {
  name: string;
  type: string;
  data: unknown;
}

/** The part of a multicast-dns socket used here. */
export interface MdnsSocket {
  query(q: { questions: { name: string; type: string }[] }): void;
  on(ev: 'response', fn: (packet: { answers?: Rr[]; additionals?: Rr[] }) => void): void;
  on(ev: 'error', fn: (e: Error) => void): void;
  destroy(cb?: () => void): void;
}

export interface DiscoverOptions {
  signal: AbortSignal;
  mdns?: () => MdnsSocket;
  log: (l: string) => void;
  /** Timer source (tests). */
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

const defaultTimer = (fn: () => void, ms: number): { cancel(): void } => {
  const t = setTimeout(fn, ms);
  return { cancel: () => clearTimeout(t) };
};

export function discover(boat: string, o: DiscoverOptions): Promise<DiscoverResult> {
  if (o.signal.aborted) return Promise.resolve({ ok: false, reason: 'cancelled' });
  const timer = o.setTimer ?? defaultTimer;
  let sock: MdnsSocket;
  try {
    sock = (o.mdns ?? ((): MdnsSocket => makeMdns() as unknown as MdnsSocket))();
  } catch (e) {
    o.log(`mDNS: discovery failed (${String(e)})`);
    return Promise.resolve({ ok: false, reason: 'discovery_failed' });
  }
  return new Promise<DiscoverResult>((resolve) => {
    const order: string[] = [];
    const srv = new Map<string, { target: string }>();
    const txt = new Map<string, Record<string, string>>();
    const a = new Map<string, string>();
    const asked = new Set<string>();
    const timers: { cancel(): void }[] = [];
    let done = false;
    const finish = (r: DiscoverResult): void => {
      if (done) return;
      done = true;
      for (const t of timers) t.cancel();
      o.signal.removeEventListener('abort', onAbort);
      try {
        sock.destroy();
      } catch {
        // already closed
      }
      resolve(r);
    };
    const onAbort = (): void => finish({ ok: false, reason: 'cancelled' });
    o.signal.addEventListener('abort', onAbort, { once: true });
    const adverts = (): Advert[] =>
      order.map((instance) => {
        const t = txt.get(instance) ?? {};
        const host = srv.get(instance)?.target ?? null;
        return {
          instance,
          serial: t['serial'] ?? null,
          isFleetMaster: t['is_fleet_master'] === 'true',
          fleetMasterIp: t['fleet_master_ip'] ?? null,
          fleetMasterId: t['fleet_master_id'] ?? null,
          boatUuid: t['boat_uuid'] ?? null,
          ip: host === null ? null : (a.get(host) ?? null),
          product: t['product'] ?? '',
        };
      });
    const settle = (final: boolean): void => {
      const r = selectMaster(adverts(), boat);
      if (r.ok && r.target.via === 'master') return finish(r);
      if (final) finish(r);
    };
    const ask = (name: string, types: string[], ms: number): void => {
      const key = `${name}|${types.join(',')}`;
      if (asked.has(key)) return;
      asked.add(key);
      sock.query({ questions: types.map((type) => ({ name, type })) });
      timers.push(timer(() => settle(false), ms));
    };
    sock.on('error', (e) => {
      o.log(`mDNS: discovery failed (${e.message})`);
      finish({ ok: false, reason: 'discovery_failed' });
    });
    sock.on('response', (packet) => {
      for (const rr of [...(packet.answers ?? []), ...(packet.additionals ?? [])]) {
        if (rr.type === 'PTR' && rr.name.toLowerCase() === SERVICE && typeof rr.data === 'string') {
          if (!order.includes(rr.data)) order.push(rr.data);
        } else if (rr.type === 'SRV' && typeof rr.data === 'object' && rr.data !== null) {
          srv.set(rr.name, { target: String((rr.data as { target: unknown }).target) });
          if (!order.includes(rr.name) && rr.name.toLowerCase().endsWith(SERVICE)) order.push(rr.name);
        } else if (rr.type === 'TXT') {
          txt.set(rr.name, parseTxt(rr.data as Buffer[]));
        } else if (rr.type === 'A' && typeof rr.data === 'string') {
          a.set(rr.name, rr.data);
        }
      }
      // Fill what is missing for each instance: SRV+TXT, then A.
      for (const instance of order) {
        if (!srv.has(instance) || !txt.has(instance)) ask(instance, ['SRV', 'TXT'], MDNS_RESOLVE_WAIT_MS);
        const host = srv.get(instance)?.target;
        if (host !== undefined && !a.has(host)) ask(host, ['A'], MDNS_RECORD_WAIT_MS);
      }
      settle(false);
    });
    try {
      sock.query({ questions: [{ name: SERVICE, type: 'PTR' }] });
    } catch (e) {
      o.log(`mDNS: discovery failed (${String(e)})`);
      finish({ ok: false, reason: 'discovery_failed' });
      return;
    }
    timers.push(timer(() => settle(asked.size === 0), MDNS_PTR_WAIT_MS));
    // The longest follow-up ends the discovery even while a resolve is pending.
    timers.push(timer(() => settle(true), MDNS_PTR_WAIT_MS + MDNS_RESOLVE_WAIT_MS + MDNS_RECORD_WAIT_MS));
  });
}
