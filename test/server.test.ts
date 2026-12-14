// The MCP server (W2 design §1.14).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { harness, masterStatus, signIn } from './helpers/harness.js';
import { call, connect } from './helpers/mcp.js';

const EXPECTED = [
  'boat_crew',
  'boat_instruments',
  'boat_live',
  'boat_performance',
  'boat_plan',
  'boat_safety',
  'boat_topic',
  'gv_select_boat',
  'gv_sign_in',
  'gv_sign_out',
  'gv_status',
  'history_alerts',
  'history_anchorages',
  'history_log_notes',
  'history_telemetry',
  'history_track',
  'history_trips',
  'maintenance_read',
  'weather_catalogue',
  'weather_forecast',
];

test('SV1 tools/list is exactly the four session tools and the read tools of Doc 0132 §6.2 minus charts_official', async () => {
  const h = await harness();
  const m = await connect(h.session);
  try {
    const { tools } = await m.client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), EXPECTED);
  } finally {
    await m.close();
    await h.stop();
  }
});

test('SV2 gv_status never makes a network request', async () => {
  const h = await harness();
  try {
    await signIn(h);
    masterStatus(h, 'gw-gv-2622-0002', { node_access: 1 });
    const m = await connect(h.session);
    await call(m.client, 'boat_live');
    const cloudN = h.cloud.requests.length;
    const relayN = h.relay.requests.length;
    const s = await call(m.client, 'gv_status');
    assert.equal(h.cloud.requests.length, cloudN);
    assert.equal(h.relay.requests.length, relayN);
    assert.equal(s.isError, false);
    assert.equal(s.s['signed_in'], true);
    assert.equal(s.s['transport'], 'relay');
    assert.equal(s.s['master_id'], 'gw-gv-2622-0002');
    assert.equal(s.s['third_party_apps'], 'on');
    assert.equal(s.s['can_speak'], false);
    assert.deepEqual(s.s['voices'], [{ id: 'gw-gv-2622-0002', location: 'SALON', is_master: true, features: { x: 1 } }]);
    assert.deepEqual((s.s['key'] as { label: string }).label, 'MCP connector Linux');
    // A fresh process: still no request.
    const other = h.newSession();
    const m2 = await connect(other);
    const s2 = await call(m2.client, 'gv_status');
    assert.equal(s2.s['signed_in'], true);
    assert.equal(h.cloud.requests.length, cloudN);
    assert.equal(h.relay.requests.length, relayN);
    await m2.close();
    await m.close();
  } finally {
    await h.stop();
  }
});

test('SV3 gv_sign_in sends a progress notification with the URL and the challenge; cancellation reaches the poll loop', async () => {
  const h = await harness({
    deps: { sleep: (ms, signal) => new Promise((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true }))) },
  });
  const m = await connect(h.session);
  try {
    h.cloud.script('nodeSignInExchange', [
      { error: { status: 'NOT_FOUND', message: 'x', details: { reason: 'unknown_or_used' } }, http: 404 },
    ]);
    const progress: { message?: string }[] = [];
    const ac = new AbortController();
    const p = m.client.callTool(
      { name: 'gv_sign_in', arguments: {} },
      {
        signal: ac.signal,
        onprogress: (pr) => {
          progress.push(pr as { message?: string });
          setTimeout(() => ac.abort(), 20);
        },
      },
    );
    await assert.rejects(p);
    assert.equal(progress.length, 1);
    const url = h.browser[0]!;
    const challenge = new URL(url).searchParams.get('c')!;
    assert.ok(progress[0]!.message!.includes(url));
    assert.ok(progress[0]!.message!.includes(challenge));
    await new Promise((r) => setTimeout(r, 100));
    const n = h.cloud.calls('nodeSignInExchange').length;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(h.cloud.calls('nodeSignInExchange').length, n, 'no exchange after the cancellation');
    assert.equal(n, 1);
    assert.equal(h.session.lastReason, 'cancelled');
  } finally {
    await m.close();
    await h.stop();
  }
});

test('(F) SV4 stdio: initialize + tools/list; every stdout line is a JSON-RPC message; log lines on stderr only', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gw-mcp-'));
  // An endpoint override makes the connector log one line at start.
  writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ endpoints: { weatherBase: 'http://127.0.0.1:1' } }));
  const main = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main.js');
  const child = spawn(process.execPath, [main], { env: { ...process.env, GW_MCP_CONFIG_DIR: dir }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (b: Buffer) => (out += b.toString()));
  child.stderr.on('data', (b: Buffer) => (err += b.toString()));
  try {
    const send = (o: unknown): void => {
      child.stdin.write(JSON.stringify(o) + '\n');
    };
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
    });
    const waitFor = async (id: number): Promise<void> => {
      for (let i = 0; i < 200 && !out.split('\n').some((l) => l.includes(`"id":${id}`)); i++) await new Promise((r) => setTimeout(r, 25));
    };
    await waitFor(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    await waitFor(2);
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gv_status', arguments: {} } });
    await waitFor(3);
    child.stdin.end();
    await new Promise((r) => child.once('exit', r));
    const lines = out.split('\n').filter((l) => l.length > 0);
    assert.ok(lines.length >= 3, out);
    for (const l of lines) assert.equal((JSON.parse(l) as { jsonrpc: string }).jsonrpc, '2.0', l);
    const list = lines.map((l) => JSON.parse(l) as { id?: number; result?: { tools?: { name: string }[] } }).find((x) => x.id === 2);
    assert.deepEqual(list!.result!.tools!.map((t) => t.name).sort(), EXPECTED);
    const logs = err.split('\n').filter((x) => x.startsWith('[galvanic-voice-mcp]'));
    assert.ok(logs.some((l) => l.includes('endpoints.weatherBase overridden')), err);
    assert.ok(!out.includes('[galvanic-voice-mcp]'));
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
