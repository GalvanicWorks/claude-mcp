// A Session wired to FakeCloud and FakeRelay in a temporary config dir.
//
// Author: Piero Zucchelli

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { Session, type SessionDeps } from '../../src/auth/session.js';
import type { RuntimeConfig } from '../../src/config.js';
import { FakeCloud } from './fake_cloud.js';
import { FakeRelay } from './fake_relay.js';

export const BOAT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
export const BOAT2 = 'ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee';

export interface Harness {
  dir: string;
  cloud: FakeCloud;
  relay: FakeRelay;
  runtime: RuntimeConfig;
  lines: string[];
  clock: { ms: number };
  sleeps: number[];
  browser: string[];
  session: Session;
  newSession(deps?: SessionDeps): Session;
  stop(): Promise<void>;
}

export async function harness(o: { poll?: number; cacheMaxTopics?: number | null; deps?: SessionDeps; dir?: string } = {}): Promise<Harness> {
  const dir = o.dir ?? mkdtempSync(path.join(tmpdir(), 'gw-mcp-'));
  const cloud = await new FakeCloud().start();
  const relay = await new FakeRelay().start();
  const lines: string[] = [];
  const clock = { ms: Date.now() };
  cloud.nowS = () => Math.floor(clock.ms / 1000);
  const sleeps: number[] = [];
  const browser: string[] = [];
  const runtime: RuntimeConfig = {
    signinPollSeconds: o.poll ?? 5,
    cacheMaxTopics: o.cacheMaxTopics ?? null,
    endpoints: cloud.endpoints({ relayBase: relay.base, relayWsBase: relay.wsBase }),
    sayNowExpiryMs: null,
    audioMaxBytes: null,
  };
  const sessions: Session[] = [];
  const newSession = (deps: SessionDeps = {}): Session => {
    const s = new Session({
      dir,
      runtime,
      log: (l) => lines.push(l),
      deps: {
        now: () => clock.ms,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        openBrowser: (u) => browser.push(u),
        osName: 'Linux',
        // WP-C4: no test opens UDP 5353 unless it asks to; reads go to the relay.
        discover: async () => ({ ok: false, reason: 'no_master_on_network' }),
        ...o.deps,
        ...deps,
      },
    });
    sessions.push(s);
    return s;
  };
  const session = newSession();
  return {
    dir,
    cloud,
    relay,
    runtime,
    lines,
    clock,
    sleeps,
    browser,
    session,
    newSession,
    async stop() {
      for (const s of sessions) s.close();
      await cloud.stop();
      await relay.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const noAbort = (): AbortSignal => new AbortController().signal;

export async function signIn(h: Harness, s: Session = h.session): Promise<{ signed_in: boolean; reason?: string }> {
  return s.signIn(noAbort(), () => undefined);
}

/** The master's retained /status, as the firmware publishes it (main.cpp:6637-6656 fields). */
export function masterStatus(h: Harness, id = 'gw-gv-2622-0002', extra: Record<string, unknown> = {}): void {
  h.relay.broker.retain(`gw/v1/galvanicvoice/${id}/status`, {
    device_id: id,
    location: 'SALON',
    is_master: true,
    features: { x: 1 },
    ...extra,
  });
}
