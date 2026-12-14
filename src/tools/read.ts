// Doc 0132 §6.2 read tools: on board through the master's local listeners
// when it is found there, ashore through the relay (WP-C4, the chooser);
// each call opens its session, reads and closes it (W2 design §1.13).
//
// MQTT tools return the values received in this call: the retained values
// the broker sends at the subscription, and anything published before the
// barrier passed. {values: [{topic, received_ms, retained, payload}]}.
// REST tools answer the master Voice's JSON body as received; a non-200 is
// the failure result with status and body, never retried.
//
// Author: Piero Zucchelli

import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod';

import type { Session } from '../auth/session.js';
import type { RestAnswer, RestGet } from '../transport/relay.js';
import { failure, ok, relayFailure } from './result.js';

/** Doc 0132 §6.2 / §2.2 filters, $d → +. */
export const FILTERS = {
  boat_live: [
    'gw/v1/+/nav/state',
    'gw/v1/+/nmea/129025',
    'gw/v1/+/nmea/129026',
    'gw/v1/+/nmea/128267',
    'gw/v1/+/nmea/130306',
    'gw/v1/+/input/nmea/engine',
    'gw/v1/+/input/nmea/battery',
    'gw/v1/+/input/nmea/fluid',
    'gw/v1/nav/ais_tracks',
    'gw/v1/+/nav/ais_tracks',
  ],
  boat_safety: [
    'gw/v1/+/state/alerts',
    'gw/v1/+/nav/collision/+',
    'gw/v1/+/nav/coastline',
    'gw/v1/nav/anchor',
    'gw/v1/nav/anchor_predict',
  ],
  boat_crew: [
    'gw/v1/crew/roster',
    'gw/v1/crew/watch_schedule',
    'gw/v1/crew/watch_state',
    'gw/v1/+/reminder/state',
    'gw/v1/crew/+/fatigue',
    'gw/v1/crew/+/fatigue/history',
    'gw/v1/nav/motion_exposure',
  ],
  boat_plan: ['gw/v1/nav/waypoints', 'gw/v1/nav/routes'],
  boat_performance: ['gw/v1/vessel/sail_inventory', 'gw/v1/vessel/sailing_state', 'gw/v1/nav/polar/filter'],
} as const;

const maxAge = z.number().int().nonnegative().optional();

type Rest<T> = (get: RestGet, masterId: string) => Promise<T>;

async function read<T>(
  session: Session,
  signal: AbortSignal,
  filters: readonly string[],
  maxAgeS: number | undefined,
  rest: Rest<T> | undefined,
  shape: (values: unknown[], rest: T | undefined) => CallToolResult,
): Promise<CallToolResult> {
  const r = await session.readBoat({ filters, signal, ...(rest ? { rest } : {}) });
  if (!r.ok) return r.kind === 'gate' ? failure({ reason: r.reason }) : relayFailure(r);
  const values = filters.length === 0 ? [] : r.cache.values(filters, maxAgeS, (session.deps.now ?? Date.now)());
  return shape(values, r.rest);
}

function restResult(a: RestAnswer): CallToolResult {
  return a.ok ? ok({ body: a.body } as Record<string, unknown>) : relayFailure(a);
}

function asStatusBody(a: RestAnswer): Record<string, unknown> {
  if (a.ok) return { status: 200, body: a.body };
  if (a.kind === 'http') return { status: a.status, body: a.body };
  return { status: null, reason: a.kind === 'refused' ? a.word : a.kind };
}

/** Input → the Voice's query names (firmware https_server.cpp:2323-2334, :2425-2426, :2473, :2499-2505). */
export function restQuery(a: Record<string, unknown>): Record<string, string> {
  const map: Record<string, string> = {
    from_ms: 'from',
    to_ms: 'to',
    limit: 'limit',
    offset: 'offset',
    mac: 'mac',
    status: 'status',
    priority: 'priority',
  };
  const q: Record<string, string> = {};
  for (const [k, name] of Object.entries(map)) {
    const v = a[k];
    if (v !== undefined && v !== null) q[name] = String(v);
  }
  return q;
}

export const TELEMETRY_TYPE = /^[a-z_]+$/;

export function registerReadTools(server: McpServer, session: Session): void {
  const mqttTool = (name: keyof typeof FILTERS & `boat_${string}`, description: string): void => {
    server.registerTool(name, { description, inputSchema: z.object({ max_age_s: maxAge }) }, async ({ max_age_s }, ctx: ServerContext) =>
      read(session, ctx.mcpReq.signal, FILTERS[name], max_age_s, undefined, (values) => ok({ values })),
    );
  };
  mqttTool('boat_live', 'Live navigation, instruments, engine, battery, tanks and AIS of the selected boat.');
  mqttTool('boat_safety', 'Alerts, collision targets, coastline, anchor watch and anchor prediction of the selected boat.');
  mqttTool('boat_crew', 'Crew roster, watch schedule and state, reminders, fatigue and motion exposure.');
  mqttTool('boat_plan', 'Waypoints and routes of the selected boat.');

  server.registerTool(
    'boat_topic',
    {
      description: 'The values of any topic filter under gw/v1/ or galvanicvoice/ (+ and # allowed).',
      inputSchema: z.object({ topic: z.string(), max_age_s: maxAge }),
    },
    async ({ topic, max_age_s }, ctx: ServerContext) => {
      if (!(topic.startsWith('gw/v1/') || topic.startsWith('galvanicvoice/'))) return failure({ reason: 'bad_topic' });
      return read(session, ctx.mcpReq.signal, [topic], max_age_s, undefined, (values) => ok({ values }));
    },
  );

  const restTool = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    run: (a: z.infer<z.ZodObject<S>>) => { path: string; query: Record<string, string> } | { reason: string },
  ): void => {
    server.registerTool(name, { description, inputSchema: z.object(shape) }, async (args, ctx: ServerContext) => {
      const p = run(args as z.infer<z.ZodObject<S>>);
      if ('reason' in p) return failure({ reason: p.reason });
      return read(session, ctx.mcpReq.signal, [], undefined, (get) => get(p.path, p.query), (_v, a) => restResult(a as RestAnswer));
    });
  };
  const window = { from_ms: z.number().int().optional(), to_ms: z.number().int().optional() };
  const page = { limit: z.number().int().optional(), offset: z.number().int().optional() };

  restTool(
    'history_telemetry',
    'Recorded telemetry of one type from the master Voice (GET /api/v1/telemetry/{type}, or /latest).',
    { type: z.string(), ...window, ...page, mac: z.string().optional(), latest: z.boolean().optional() },
    (a) => {
      if (!TELEMETRY_TYPE.test(a.type)) return { reason: 'bad_type' };
      return { path: `/api/v1/telemetry/${a.type}${a.latest === true ? '/latest' : ''}`, query: restQuery(a) };
    },
  );
  restTool('history_track', 'The recorded track (GET /api/v1/track).', window, (a) => ({ path: '/api/v1/track', query: restQuery(a) }));
  restTool('history_trips', 'Trip sessions (GET /api/v1/trip-sessions).', {}, () => ({ path: '/api/v1/trip-sessions', query: {} }));
  restTool('history_anchorages', 'Anchor sessions (GET /api/v1/anchor-sessions).', {}, () => ({ path: '/api/v1/anchor-sessions', query: {} }));
  restTool('history_log_notes', 'Log notes (GET /api/v1/log-notes).', {}, () => ({ path: '/api/v1/log-notes', query: {} }));
  restTool(
    'history_alerts',
    'Alert history (GET /api/v1/alerts).',
    { ...page, status: z.string().optional(), from_ms: z.number().int().optional(), priority: z.string().optional() },
    (a) => ({ path: '/api/v1/alerts', query: restQuery(a) }),
  );
  restTool('boat_instruments', 'NMEA 2000 instruments seen by the master (GET /api/v1/nmea/instruments).', {}, () => ({
    path: '/api/v1/nmea/instruments',
    query: {},
  }));

  server.registerTool(
    'maintenance_read',
    { description: 'Maintenance items and events (GET /api/v1/maintenance/items and /events).', inputSchema: z.object({}) },
    async (_a, ctx: ServerContext) =>
      read(
        session,
        ctx.mcpReq.signal,
        [],
        undefined,
        async (get) => {
          const items = await get('/api/v1/maintenance/items');
          if (!items.ok) return { items, events: null };
          return { items, events: await get('/api/v1/maintenance/events') };
        },
        (_v, r) => {
          if (r === undefined) return failure({ reason: 'no_master_status' });
          if (!r.items.ok) return relayFailure(r.items);
          if (r.events !== null && !r.events.ok) return relayFailure(r.events);
          return ok({ items: r.items.body, events: r.events?.ok ? r.events.body : null });
        },
      ),
  );

  server.registerTool(
    'boat_performance',
    {
      description:
        'Sail inventory, sailing state and polar filter (values), plus polar_heatmap and telemetry_polar, each {status, body} ' +
        'from GET /api/v1/polar/heatmap and /api/v1/telemetry/polar.',
      inputSchema: z.object({ max_age_s: maxAge }),
    },
    async ({ max_age_s }, ctx: ServerContext) =>
      read(
        session,
        ctx.mcpReq.signal,
        FILTERS.boat_performance,
        max_age_s,
        async (get) => {
          const heat = await get('/api/v1/polar/heatmap');
          const polar = heat.ok || heat.kind === 'http' ? await get('/api/v1/telemetry/polar') : heat;
          return { heat, polar };
        },
        (values, r) => {
          if (r === undefined) return failure({ reason: 'no_master_status' });
          for (const a of [r.heat, r.polar]) if (!a.ok && a.kind !== 'http') return relayFailure(a);
          return ok({ values, polar_heatmap: asStatusBody(r.heat), telemetry_polar: asStatusBody(r.polar) });
        },
      ),
  );
}
