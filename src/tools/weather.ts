// Doc 0132 §6.2 weather tools: direct to the Galvanic Works Open-Meteo origin,
// no boat, no token (W2 design §1.13). They pass the same session gate as the
// other read tools (D9): withdrawn → key_withdrawn, signed out → not_signed_in. The common parameters are the app's
// (galvanic open_meteo_config.dart:24-27). Answers are returned as received.
// No timeout of the connector's own: the app sets none, and the MCP request's
// cancellation ends the call.
//
// Author: Piero Zucchelli

import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod';

import type { Session } from '../auth/session.js';
import { withFields } from './read.js';
import { failure, ok } from './result.js';

export const WEATHER_COMMON = { wind_speed_unit: 'ms', timezone: 'UTC' } as const;

/** The weather origin's paths the weather tools call. */
export const WEATHER_PATHS = { forecast: '/v1/forecast', marine: '/v1/marine', catalogue: '/v1/catalogue' } as const;

async function get(f: typeof fetch, url: string, signal: AbortSignal): Promise<{ status: number; body: unknown }> {
  const res = await f(url, { signal });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

export function registerWeatherTools(server: McpServer, session: Session, f: typeof fetch = fetch): void {
  const endpoints = session.runtime.endpoints;
  server.registerTool(
    'weather_forecast',
    {
      description: withFields(
        'Forecast and marine values at a position (GET /v1/forecast and /v1/marine of weather.galvanicworks.com). ' +
          "Hourly variables use Open-Meteo's names. Wind is in m/s and times are UTC, as the connector requests. " +
          "Other units are the origin's.",
      ),
      inputSchema: z.object({
        lat: z.number(),
        lon: z.number(),
        hourly: z.array(z.string()),
        models: z.string().optional(),
      }),
    },
    async ({ lat, lon, hourly, models }, ctx: ServerContext) => {
      const g = await session.gateSession();
      if (!g.ok) return failure({ reason: g.reason });
      const q = new URLSearchParams({ latitude: String(lat), longitude: String(lon), hourly: hourly.join(',') });
      if (models !== undefined) q.set('models', models);
      for (const [k, v] of Object.entries(WEATHER_COMMON)) q.set(k, v);
      try {
        const [forecast, marine] = await Promise.all([
          get(f, `${endpoints.weatherBase}${WEATHER_PATHS.forecast}?${q}`, ctx.mcpReq.signal),
          get(f, `${endpoints.weatherBase}${WEATHER_PATHS.marine}?${q}`, ctx.mcpReq.signal),
        ]);
        return ok({ forecast, marine });
      } catch (e) {
        return failure({ reason: 'network', body: String(e) });
      }
    },
  );

  server.registerTool(
    'weather_catalogue',
    {
      description: withFields(
        'The catalogue of the weather origin (GET /v1/catalogue), as received. Top level: models[], generated, origin, ' +
          'attribution. Each model: id, kind (forecast or marine), displayName, resolutionKm, maxHorizonHours, ' +
          'coverage{minLat, maxLat, minLon, maxLon}.',
      ),
      inputSchema: z.object({}),
    },
    async (_a, ctx: ServerContext) => {
      const g = await session.gateSession();
      if (!g.ok) return failure({ reason: g.reason });
      try {
        const c = await get(f, `${endpoints.weatherBase}${WEATHER_PATHS.catalogue}`, ctx.mcpReq.signal);
        return c.status === 200 ? ok({ body: c.body } as Record<string, unknown>) : failure({ reason: `http_${c.status}`, status: c.status, body: c.body });
      } catch (e) {
        return failure({ reason: 'network', body: String(e) });
      }
    },
  );
}
