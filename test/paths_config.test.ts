// configDir per platform, the account file name, and the configuration file
// (design C1 D7, D10).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { accountKeyFile, configDir, sha256hex } from '../src/auth/paths.js';
import { readConfig } from '../src/config.js';

test('C1 configDir per platform', () => {
  assert.equal(configDir({}, 'linux', '/home/u'), '/home/u/.config/galvanic-voice-mcp');
  assert.equal(configDir({ XDG_CONFIG_HOME: '/x/cfg' }, 'linux', '/home/u'), '/x/cfg/galvanic-voice-mcp');
  assert.equal(configDir({}, 'darwin', '/Users/u'), '/Users/u/Library/Application Support/galvanic-voice-mcp');
  assert.equal(
    configDir({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'win32', 'C:\\Users\\u'),
    'C:\\Users\\u\\AppData\\Roaming\\galvanic-voice-mcp',
  );
  for (const p of ['linux', 'darwin', 'win32'] as const) {
    assert.equal(configDir({ GW_MCP_CONFIG_DIR: '/t/override', XDG_CONFIG_HOME: '/x', APPDATA: 'A' }, p, '/h'), '/t/override', p);
  }
});

test('C1b a relative XDG_CONFIG_HOME is ignored (XDG Base Directory), ~/.config is used', () => {
  assert.equal(configDir({ XDG_CONFIG_HOME: 'cfg' }, 'linux', '/home/u'), '/home/u/.config/galvanic-voice-mcp');
  assert.equal(configDir({ XDG_CONFIG_HOME: './cfg' }, 'linux', '/home/u'), '/home/u/.config/galvanic-voice-mcp');
  assert.equal(configDir({ XDG_CONFIG_HOME: '' }, 'linux', '/home/u'), '/home/u/.config/galvanic-voice-mcp');
});

test('C2 accountKeyFile is the hex sha256 of the uid', () => {
  const a = accountKeyFile('/d', 'AbCdEf');
  const b = accountKeyFile('/d', 'abcdef');
  assert.equal(a, path.join('/d', 'keys', `${sha256hex('AbCdEf')}.sqlite`));
  assert.match(path.basename(a), /^[0-9a-f]{64}\.sqlite$/);
  assert.notEqual(a, b);
  assert.notEqual(path.basename(a).toLowerCase(), path.basename(b).toLowerCase());
});

test('C3 readConfig: absent file, absent key, 0, -1, 1.5, "64" give null with one log line naming label_max_bytes; a positive integer is returned', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gw-mcp-'));
  try {
    const run = (): { cfg: ReturnType<typeof readConfig>; lines: string[] } => {
      const lines: string[] = [];
      return { cfg: readConfig(dir, (l) => lines.push(l)), lines };
    };
    const absent = run();
    assert.equal(absent.cfg.labelMaxBytes, null);
    assert.equal(absent.lines.length, 1);
    assert.match(absent.lines[0]!, /label_max_bytes/);
    for (const body of ['{}', '{"label_max_bytes":0}', '{"label_max_bytes":-1}', '{"label_max_bytes":1.5}', '{"label_max_bytes":"64"}']) {
      writeFileSync(path.join(dir, 'config.json'), body);
      const r = run();
      assert.equal(r.cfg.labelMaxBytes, null, body);
      assert.equal(r.lines.length, 1, body);
      assert.match(r.lines[0]!, /label_max_bytes/, body);
    }
    writeFileSync(path.join(dir, 'config.json'), '{"label_max_bytes":40}');
    const ok = run();
    assert.equal(ok.cfg.labelMaxBytes, 40);
    assert.equal(ok.lines.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C4 readRuntimeConfig: absent → poll 5, no cap, production endpoints, no log line', async () => {
  const { readRuntimeConfig } = await import('../src/config.js');
  const { PRODUCTION_ENDPOINTS } = await import('../src/endpoints.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'gw-mcp-'));
  try {
    const lines: string[] = [];
    const r = readRuntimeConfig(dir, (l) => lines.push(l));
    assert.deepEqual(r, { signinPollSeconds: 5, cacheMaxTopics: null, endpoints: { ...PRODUCTION_ENDPOINTS }, sayNowExpiryMs: null, audioMaxBytes: null });
    assert.deepEqual(lines, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C5 readRuntimeConfig: bad values ignored; good values used; each endpoint override logged by name', async () => {
  const { readRuntimeConfig } = await import('../src/config.js');
  const { PRODUCTION_ENDPOINTS } = await import('../src/endpoints.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'gw-mcp-'));
  try {
    for (const bad of [0, -1, 1.5, '7', null]) {
      writeFileSync(
        path.join(dir, 'config.json'),
        JSON.stringify({ signin_poll_seconds: bad, cache_max_topics: bad, say_now_expiry_ms: bad, audio_max_bytes: bad }),
      );
      const r = readRuntimeConfig(dir, () => undefined);
      assert.equal(r.signinPollSeconds, 5, String(bad));
      assert.equal(r.cacheMaxTopics, null, String(bad));
      assert.equal(r.sayNowExpiryMs, null, String(bad));
      assert.equal(r.audioMaxBytes, null, String(bad));
    }
    writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        signin_poll_seconds: 7,
        cache_max_topics: 100,
        say_now_expiry_ms: 60000,
        audio_max_bytes: 200000,
        endpoints: { functionsBase: 'http://127.0.0.1:5001/p/europe-west1/', relayBase: 'http://r', nope: 'x', weatherBase: 3 },
      }),
    );
    const lines: string[] = [];
    const r = readRuntimeConfig(dir, (l) => lines.push(l));
    assert.equal(r.signinPollSeconds, 7);
    assert.equal(r.cacheMaxTopics, 100);
    assert.equal(r.sayNowExpiryMs, 60000);
    assert.equal(r.audioMaxBytes, 200000);
    assert.equal(r.endpoints.functionsBase, 'http://127.0.0.1:5001/p/europe-west1/');
    assert.equal(r.endpoints.relayBase, 'http://r');
    assert.equal(r.endpoints.weatherBase, PRODUCTION_ENDPOINTS.weatherBase);
    assert.deepEqual(lines.sort(), ['endpoints.functionsBase overridden by config.json', 'endpoints.relayBase overridden by config.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C5-6 say_now_expiry_ms above the largest timer delay (2^31 - 1 ms, Node setTimeout) is refused', async () => {
  const { readRuntimeConfig } = await import('../src/config.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'gw-mcp-'));
  try {
    writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ say_now_expiry_ms: 2 ** 31 }));
    assert.equal(readRuntimeConfig(dir, () => undefined).sayNowExpiryMs, null);
    writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ say_now_expiry_ms: 2 ** 31 - 1 }));
    assert.equal(readRuntimeConfig(dir, () => undefined).sayNowExpiryMs, 2 ** 31 - 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
