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

/** The full field table (decision P4 b): absolute, because docs/ is not in the npm package (package.json files). */
export const FIELDS_URL = 'https://github.com/GalvanicWorks/galvanic-voice-mcp/blob/main/docs/fields.md';

/** A read tool's description: its own text, then where the full table is. */
export const withFields = (text: string): string => `${text} Every field, unit and absence rule: ${FIELDS_URL}`;

/** The master Voice's REST paths the read tools call (firmware https_server.cpp routes). */
export const REST_PATHS = {
  telemetry: '/api/v1/telemetry', // + /{type}[/latest]
  track: '/api/v1/track',
  trips: '/api/v1/trip-sessions',
  anchorages: '/api/v1/anchor-sessions',
  logNotes: '/api/v1/log-notes',
  alerts: '/api/v1/alerts',
  instruments: '/api/v1/nmea/instruments',
  maintenanceItems: '/api/v1/maintenance/items',
  maintenanceEvents: '/api/v1/maintenance/events',
  polarHeatmap: '/api/v1/polar/heatmap',
  telemetryPolar: '/api/v1/telemetry/polar',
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
  mqttTool(
    'boat_live',
    withFields(
      'Live navigation, instruments, engine, battery, tanks and AIS of the selected boat. ' +
        'nav/state comes once per Voice (gw/v1/<voice>/nav/state): vessel_state; lat/lon WGS84, null without a fix; sog_kn; ' +
        'cog_deg and hdg_deg true; aws_kn; awa_deg 0-360 from the bow; twa_deg −180..180, negative = port; tws_kn; ' +
        'twd_deg a bearing; ' +
        'wind_sustained_kn 10-min mean; wind_gust_kn peak 3-s mean; depth_m; heel_deg; threats[] with cpa_nm and tcpa_min; ' +
        '*_ts in epoch ms. nmea/128267: offset_m is always 0 (not available). nmea/130306 is apparent wind. ' +
        'input/nmea/engine: rpm is 0 when rpm_available is false; coolant_temp_c, oil_pressure_kpa, fuel_rate_lph; ' +
        'total_hours in whole hours, 0 when hours_valid is false. input/nmea/battery: voltage_v, current_a, soc_pct. ' +
        'input/nmea/fluid: type 0 fuel, 1 fresh water, 2 grey water, 3 live well, 4 oil, 5 black water, 6 bilge, 255 unknown; ' +
        'level_pct is not available when level_valid is false. nav/ais_tracks: targets[] with cpa_nm and tcpa_min. ' +
        'null means not measured.',
    ),
  );
  mqttTool(
    'boat_safety',
    withFields(
      'Alerts, collision targets, coastline, anchor watch and anchor prediction of the selected boat. ' +
        'state/alerts: severity CAUTION/WARNING/ALARM/EMERGENCY; state ACTIVE/ACKNOWLEDGED; triggered_at in epoch ms; ' +
        '0 in distance_nm, bearing_deg, cpa_nm, tcpa_min or target_* means not set. ' +
        'nav/collision/<mmsi>: alert_level; colreg_status, lowercase here and uppercase on nav/ais_tracks; ' +
        'current{cpa_nm, tcpa_min, distance_nm, bearing_deg}; action{direction, degrees, expected_cpa_nm} or null. ' +
        'nav/coastline: zone OFFSHORE/TERRITORIAL/COASTAL/COAST_PROXIMITY/UNKNOWN; distance_nm, and when ' +
        'beyond_search_radius is true it is the search radius and the bearing is null. ' +
        'nav/anchor: mode; anchor_lat/lon, null until recorded; radius_m, the position uncertainty; swing_radius_m, chain_m, ' +
        'distance_m, drag, drag_rate_m_min; wind in kn. nav/anchor_predict: {lat, lon, reach_m, valid}.',
    ),
  );
  mqttTool(
    'boat_crew',
    withFields(
      'Crew roster, watch schedule and state, reminders, fatigue and motion exposure. ' +
        'crew/roster gives, for each member: name (first name only); role (captain/crew/passenger/child); cabin, ' +
        'bracelet_mac, watch_participation; the personal fields emergency_contact and medical_notes, as entered on the boat. ' +
        'crew/watch_schedule: generated_blocks[{crew_id, start, end, type watch/rest/on_call}], in epoch ms. ' +
        'crew/watch_state: {active, reason, since}. reminder/state layer: 0 passive, 1 nudge, 2 helm caution, 3 helm warning. ' +
        'crew/<id>/fatigue: fatigue_bac in % blood-alcohol equivalent; 0.05 is impairment onset, 0.08 severe. ' +
        'fatigue/history: one point every 15 min. nav/motion_exposure: label calm/moderate/rough/storm or null; it is the ' +
        'motion of this hull, not sea state.',
    ),
  );
  mqttTool(
    'boat_plan',
    withFields(
      'Waypoints and routes of the selected boat. nav/waypoints: id, name, lat, lon, notes; source user/mob; created_at in ' +
        'epoch ms. nav/routes: xte_tolerance_pct is a fraction of the active leg (0.05 = 5 %), not a percentage.',
    ),
  );

  server.registerTool(
    'boat_topic',
    {
      description: withFields(
        'The values of any topic filter under gw/v1/ or galvanicvoice/ (+ and # allowed), as published. ' +
          "The payload is the firmware's own JSON. Telemetry topics expire after 30 s.",
      ),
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
    withFields(
      'Recorded telemetry of one type from the master Voice (GET /api/v1/telemetry/{type}, or /latest). ' +
        'type is one of: wind, position, environment, battery, engine, tank, ais, system_metrics, polar, bracelet, ' +
        'bracelet_sleep, motion_window, motion_hull_ref, zonewalk, coverage, reception. ' +
        'from_ms/to_ms are epoch ms; the default is the last hour. limit defaults to 1000 (1-10000). wind, position, ' +
        'environment, battery, engine, tank, system_metrics, bracelet and polar are downsampled to limit buckets; ais ' +
        'per MMSI; motion_window, motion_hull_ref, bracelet_sleep, zonewalk, coverage and reception ignore limit. ' +
        "A window above the type's maximum is a 400 window_too_large with max_window_ms. " +
        'Traps: wind direction_deg is apparent, 0-360; twa_deg is −180..180. tank tank_type is the live fluid code ' +
        '(0 fuel … 6 bilge, 255 unknown), not only the 0-3 of the struct comment. system_metrics (a range answers ' +
        'type metrics, /latest answers type system_metrics; rows keyed ts): cpu_pct in tenths of a percent; mem_used_pct and disk_used_pct per-mille; ' +
        'temperature_mc in milli-°C; voltage_mv. polar: rpm is rpm/10, *_x10 are tenths, depth_dm is decimetres, ' +
        'sea_state is raw 0-20 (×0.5). engine oil_temp_c exactly 0 on old records means absent. null means not measured.',
    ),
    { type: z.string(), ...window, ...page, mac: z.string().optional(), latest: z.boolean().optional() },
    (a) => {
      if (!TELEMETRY_TYPE.test(a.type)) return { reason: 'bad_type' };
      return { path: `${REST_PATHS.telemetry}/${a.type}${a.latest === true ? '/latest' : ''}`, query: restQuery(a) };
    },
  );
  restTool(
    'history_track',
    withFields(
      'The recorded track (GET /api/v1/track); from_ms/to_ms in epoch ms. Each point: timestamp, lat, lon; sog in kn, ' +
        'cog in deg; depth_m, heading (true), roll (heel, null unless measured); plus the polar sample within ±5 s: tws, ' +
        'twa, aws, awa, stw, heel, rpm (real rpm here), sail_config and sea_state (×0.5 applied). Without polar, wind ' +
        'comes from the wind record within ±30 s.',
    ),
    window,
    (a) => ({ path: REST_PATHS.track, query: restQuery(a) }),
  );
  restTool(
    'history_trips',
    withFields(
      'Trip sessions (GET /api/v1/trip-sessions). start_time/end_time in epoch ms; end_time 0 means ongoing. ' +
        'stats (each key present only when measured): distance_nm; avg_sog_kn over moving time (> 0.5 kn); max_sog_kn, ' +
        'moving_time_s, motoring_time_s, sailing_time_s; avg_wind_kn and max_wind_kn (true wind); ' +
        "typical_awd_deg the apparent wind's compass direction (AWA + heading), circular mean; " +
        'engine_hours_delta, fuel_used_l.',
    ),
    {},
    () => ({ path: REST_PATHS.trips, query: {} }),
  );
  restTool(
    'history_anchorages',
    withFields(
      'Anchor sessions (GET /api/v1/anchor-sessions). type ANCHOR/HARBOUR/FUEL; start_time/end_time in epoch ms, ' +
        'end_time 0 means active. anchor_lat/lon, radius_m, chain_length_m; stats: max_wind_kn (true wind).',
    ),
    {},
    () => ({ path: REST_PATHS.anchorages, query: {} }),
  );
  restTool('history_log_notes', withFields('Log notes (GET /api/v1/log-notes); time in epoch ms.'), {}, () => ({
    path: REST_PATHS.logNotes,
    query: {},
  }));
  restTool(
    'history_alerts',
    withFields(
      'Alert history (GET /api/v1/alerts). priority is lowercase; state CLEARED/ACKNOWLEDGED/ACTIVE. ' +
        'status=unacknowledged is the only special status filter. from_ms in epoch ms.',
    ),
    { ...page, status: z.string().optional(), from_ms: z.number().int().optional(), priority: z.string().optional() },
    (a) => ({ path: REST_PATHS.alerts, query: restQuery(a) }),
  );
  restTool(
    'boat_instruments',
    withFields(
      'NMEA 2000 instruments seen by the master (GET /api/v1/nmea/instruments). Per source address: manufacturer, model, ' +
        'pgns[]. first_seen and last_seen are Unix seconds, not ms. values are the last canboat-decoded field values, in ' +
        "the unit of each field's canboat definition. That unit is not in the response. canboat units are SI: angles " +
        'in radians, speeds in m/s, temperatures in kelvin, pressures in pascal, durations in seconds (some fields are ' +
        'in degrees or %).',
    ),
    {},
    () => ({ path: REST_PATHS.instruments, query: {} }),
  );

  server.registerTool(
    'maintenance_read',
    {
      description: withFields(
        'Maintenance items and events (GET /api/v1/maintenance/items and /events). due_state ok/due_soon/overdue/unknown; ' +
          'remaining_* keys. notify_level silent/notify/announce. counters_source bus_counter/voice_measured/none.',
      ),
      inputSchema: z.object({}),
    },
    async (_a, ctx: ServerContext) =>
      read(
        session,
        ctx.mcpReq.signal,
        [],
        undefined,
        async (get) => {
          const items = await get(REST_PATHS.maintenanceItems);
          if (!items.ok) return { items, events: null };
          return { items, events: await get(REST_PATHS.maintenanceEvents) };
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
      description: withFields(
        'Sail inventory, sailing state and polar filter as values, plus polar_heatmap and telemetry_polar. Each is ' +
          "{status, body} from GET /api/v1/polar/heatmap and /api/v1/telemetry/polar, at the Voice's defaults (tws_kn 12, " +
          'sail_config 0, the last hour). sailing_state: sail_config is a bitmask; source auto/crew; detected ' +
          'sailing/motorsailing/motoring/unknown; speed_source stw/sog. heatmap: bins[{a, n, median_ratio, median_sog}]; ' +
          'data null when empty. telemetry_polar: *_x10 values are tenths; rpm is rpm/10; depth_dm is in decimetres; ' +
          'stw_kn_x10 −1 means no log; lat_x10000 is degrees × 10000.',
      ),
      inputSchema: z.object({ max_age_s: maxAge }),
    },
    async ({ max_age_s }, ctx: ServerContext) =>
      read(
        session,
        ctx.mcpReq.signal,
        FILTERS.boat_performance,
        max_age_s,
        async (get) => {
          const heat = await get(REST_PATHS.polarHeatmap);
          const polar = heat.ok || heat.kind === 'http' ? await get(REST_PATHS.telemetryPolar) : heat;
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
