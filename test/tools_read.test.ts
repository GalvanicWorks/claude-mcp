// The read tools ashore through the MCP client (Doc 0132 §6.2; W2 design §1.13).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FILTERS } from '../src/tools/read.js';
import { STATUS_FILTER } from '../src/transport/relay.js';
import { unsignedJwt } from './helpers/fake_cloud.js';
import { type Harness, harness, masterStatus, signIn } from './helpers/harness.js';
import { call, connect } from './helpers/mcp.js';

async function setup(): Promise<{ h: Harness; m: Awaited<ReturnType<typeof connect>>; stop(): Promise<void> }> {
  const h = await harness();
  await signIn(h);
  masterStatus(h);
  const m = await connect(h.session);
  return {
    h,
    m,
    async stop() {
      await m.close();
      await h.stop();
    },
  };
}

test('(F) TR1 the first boat_live call returns the retained values the broker sends after SUBACK (the barrier)', async () => {
  const { h, m, stop } = await setup();
  try {
    h.relay.broker.retain('gw/v1/gw-gv-2622-0002/nav/state', { sog: 6.1 });
    h.relay.broker.retain('gw/v1/gw-gv-2622-0002/input/nmea/battery', { v: 12.8 });
    h.relay.broker.retain('gw/v1/nav/ais_tracks', [{ mmsi: 1 }]);
    // The retained messages come late after SUBACK (the relay's splice may split them); order is kept.
    h.relay.broker.retainedDelayMs = 30;
    const r = await call(m.client, 'boat_live');
    assert.equal(r.isError, false);
    const topics = (r.s['values'] as { topic: string }[]).map((v) => v.topic).sort();
    assert.deepEqual(topics, ['gw/v1/gw-gv-2622-0002/input/nmea/battery', 'gw/v1/gw-gv-2622-0002/nav/state', 'gw/v1/nav/ais_tracks']);
  } finally {
    await stop();
  }
});

test('TR2 each MQTT tool subscribes exactly its filters (plus the status filter)', async () => {
  const { h, m, stop } = await setup();
  try {
    for (const name of ['boat_live', 'boat_safety', 'boat_crew', 'boat_plan'] as const) {
      const n = h.relay.broker.subscribes.length;
      await call(m.client, name);
      assert.deepEqual(h.relay.broker.subscribes.slice(n), [[STATUS_FILTER, ...FILTERS[name]]], name);
    }
    const n = h.relay.broker.subscribes.length;
    await call(m.client, 'boat_topic', { topic: 'galvanicvoice/#' });
    assert.deepEqual(h.relay.broker.subscribes.slice(n), [[STATUS_FILTER, 'galvanicvoice/#']]);
  } finally {
    await stop();
  }
});

test('TR3 boat_topic outside gw/v1/ and galvanicvoice/ → bad_topic, no request', async () => {
  const { h, m, stop } = await setup();
  try {
    for (const topic of ['#', '$SYS/#', 'gw/v2/x', 'other/gw/v1/x']) {
      const r = await call(m.client, 'boat_topic', { topic });
      assert.deepEqual([r.isError, r.s['reason']], [true, 'bad_topic'], topic);
    }
    assert.equal(h.relay.requests.length, 0);
  } finally {
    await stop();
  }
});

test('TR4 REST tools call the master id /device/ path; no master status → no_master_status', async () => {
  const { h, m, stop } = await setup();
  try {
    h.relay.deviceReplies.set('/device/gw-gv-2622-0002/api/v1/track', { status: 200, body: '[{"lat":1}]' });
    const r = await call(m.client, 'history_track', { from_ms: 10, to_ms: 20 });
    assert.deepEqual(r, { isError: false, s: { body: [{ lat: 1 }] } });
    assert.deepEqual(h.relay.deviceRequests().map((q) => q.path), ['/device/gw-gv-2622-0002/api/v1/track?from=10&to=20']);
    h.relay.broker.retain('gw/v1/galvanicvoice/gw-gv-2622-0002/status', '');
    const n = h.relay.deviceRequests().length;
    const r2 = await call(m.client, 'history_trips');
    assert.deepEqual([r2.isError, r2.s['reason']], [true, 'no_master_status']);
    assert.equal(h.relay.deviceRequests().length, n);
  } finally {
    await stop();
  }
});

test('RT13 REST query mapping; latest path; a type with / or .. refused before any request; a 400 body returned as is, one request only', async () => {
  const { h, m, stop } = await setup();
  try {
    await call(m.client, 'history_telemetry', { type: 'wind', from_ms: 1, to_ms: 2, limit: 3, offset: 4, mac: 'aa:bb' });
    await call(m.client, 'history_telemetry', { type: 'wind', latest: true });
    await call(m.client, 'history_alerts', { limit: 5, offset: 6, status: 'active', from_ms: 7, priority: 'high' });
    assert.deepEqual(h.relay.deviceRequests().map((q) => q.path), [
      '/device/gw-gv-2622-0002/api/v1/telemetry/wind?from=1&to=2&limit=3&offset=4&mac=aa%3Abb',
      '/device/gw-gv-2622-0002/api/v1/telemetry/wind/latest',
      '/device/gw-gv-2622-0002/api/v1/alerts?from=7&limit=5&offset=6&status=active&priority=high',
    ]);
    const before = h.relay.requests.length;
    for (const type of ['a/b', '..', '../x', 'Wind', '']) {
      const r = await call(m.client, 'history_telemetry', { type });
      assert.deepEqual([r.isError, r.s['reason']], [true, 'bad_type'], type);
    }
    assert.equal(h.relay.requests.length, before);
    h.relay.deviceReplies.set('/device/gw-gv-2622-0002/api/v1/track', { status: 400, body: '{"error":"window too large"}' });
    const n = h.relay.deviceRequests().length;
    const r = await call(m.client, 'history_track', { from_ms: 0, to_ms: 9e12 });
    assert.deepEqual(r, { isError: true, s: { reason: 'http_400', status: 400, body: '{"error":"window too large"}' } });
    assert.equal(h.relay.deviceRequests().length, n + 1);
  } finally {
    await stop();
  }
});

test('TR5 boat_performance and maintenance_read output shapes', async () => {
  const { h, m, stop } = await setup();
  try {
    h.relay.broker.retain('gw/v1/vessel/sail_inventory', { sails: [] });
    h.relay.deviceReplies.set('/device/gw-gv-2622-0002/api/v1/polar/heatmap', { status: 200, body: '{"cells":[]}' });
    h.relay.deviceReplies.set('/device/gw-gv-2622-0002/api/v1/telemetry/polar', { status: 404, body: 'none' });
    const p = await call(m.client, 'boat_performance');
    assert.equal(p.isError, false);
    assert.deepEqual((p.s['values'] as { topic: string }[]).map((v) => v.topic), ['gw/v1/vessel/sail_inventory']);
    assert.deepEqual(p.s['polar_heatmap'], { status: 200, body: { cells: [] } });
    assert.deepEqual(p.s['telemetry_polar'], { status: 404, body: 'none' });
    h.relay.deviceReplies.set('/device/gw-gv-2622-0002/api/v1/maintenance/items', { status: 200, body: '[1]' });
    h.relay.deviceReplies.set('/device/gw-gv-2622-0002/api/v1/maintenance/events', { status: 200, body: '[2]' });
    const mr = await call(m.client, 'maintenance_read');
    assert.deepEqual(mr, { isError: false, s: { items: [1], events: [2] } });
  } finally {
    await stop();
  }
});

test('TR6 observer: the same tools and requests; the relay decides (the connector holds no role check)', async () => {
  const { h, m, stop } = await setup();
  try {
    h.cloud.script('issueGwJwt', [
      {
        result: {
          token: unsignedJwt({ sub: 'obs', boats: [], boats_ro: ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'] }),
          expires_at: Math.floor(h.clock.ms / 1000) + 3600,
          user_uuid: h.cloud.userUuid,
          boats: [],
          boats_ro: ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'],
        },
      },
    ]);
    await call(m.client, 'gv_select_boat', { boat_uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
    h.relay.decide = (auth, req) => {
      const payload = JSON.parse(Buffer.from((auth ?? '').split('.')[1] ?? '', 'base64url').toString()) as { boats_ro?: string[] };
      if (payload.boats_ro?.length && req.path.includes('/maintenance/')) return { status: 403, body: 'observer_needs_update\n' };
      return null;
    };
    const live = await call(m.client, 'boat_live');
    assert.equal(live.isError, false);
    const mr = await call(m.client, 'maintenance_read');
    assert.deepEqual([mr.isError, mr.s['reason']], [true, 'observer_needs_update']);
    const n = h.relay.requests.length;
    await call(m.client, 'boat_live');
    assert.equal(h.relay.requests.length, n, 'the relay refusal is sticky for the boat');
  } finally {
    await stop();
  }
});

test('TR7 weather_forecast: two requests with the app common params; answers as received; no Authorization to the weather host', async () => {
  const { h, m, stop } = await setup();
  try {
    const r = await call(m.client, 'weather_forecast', { lat: 43.5, lon: 7.1, hourly: ['wind_speed_10m', 'wave_height'], models: 'ecmwf' });
    assert.equal(r.isError, false);
    const w = h.cloud.requests.filter((q) => q.path.startsWith('/weather/'));
    assert.deepEqual(w.map((q) => q.path).sort(), ['/weather/v1/forecast', '/weather/v1/marine']);
    for (const q of w) assert.equal(q.headers['authorization'], undefined);
    const fc = r.s['forecast'] as { status: number; body: { q: string } };
    assert.equal(fc.status, 200);
    const qs = new URLSearchParams(fc.body.q);
    assert.deepEqual(Object.fromEntries(qs), {
      latitude: '43.5',
      longitude: '7.1',
      hourly: 'wind_speed_10m,wave_height',
      models: 'ecmwf',
      wind_speed_unit: 'ms',
      timezone: 'UTC',
    });
    assert.equal(h.relay.requests.length, 0);
  } finally {
    await stop();
  }
});

test('TR8 weather tools follow the session gate: signed out → not_signed_in, withdrawn → key_withdrawn, no weather request', async () => {
  const h = await harness();
  const m = await connect(h.session);
  try {
    const weather = (): number => h.cloud.requests.filter((q) => q.path.startsWith('/weather/')).length;
    const args = { lat: 43.5, lon: 7.1, hourly: ['wind_speed_10m'] };
    let r = await call(m.client, 'weather_forecast', args);
    assert.equal(r.isError, true);
    assert.equal(r.s['reason'], 'not_signed_in');
    r = await call(m.client, 'weather_catalogue');
    assert.equal(r.s['reason'], 'not_signed_in');
    h.cloud.script('registerPersonKey', [
      { error: { status: 'FAILED_PRECONDITION', message: 'removed', details: { reason: 'kid_removed' } } },
    ]);
    await signIn(h);
    assert.equal(h.session.state, 'withdrawn');
    r = await call(m.client, 'weather_forecast', args);
    assert.equal(r.s['reason'], 'key_withdrawn');
    r = await call(m.client, 'weather_catalogue');
    assert.equal(r.s['reason'], 'key_withdrawn');
    assert.equal(weather(), 0);
  } finally {
    await m.close();
    await h.stop();
  }
});
