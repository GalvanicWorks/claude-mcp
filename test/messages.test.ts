// W3 C5: the message tools end to end, through the fake relay, with a
// scripted master Voice answering on node/resp as firmware node_service.cpp
// does (awaiting_audio, then the audio reply with the Define's rid).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { Session } from '../src/auth/session.js';
import { sayNow } from '../src/tools/messages.js';
import { canSpeak } from '../src/tools/session.js';
import { BOAT, type Harness, harness, signIn } from './helpers/harness.js';
import { call, connect } from './helpers/mcp.js';

const V = 'gw-gv-2622-0002';
const S2 = 'gw-gv-2622-0003';
const EPOCH = '0f1e2d3c-4b5a-4968-8776-655443322110';
const LIB = 'gw/v1/node/library';
const CLIP = Buffer.from('ID3 fake mp3 bytes');
const B64 = CLIP.toString('base64');
const SHA = createHash('sha256').update(CLIP).digest('hex');
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const bodyOf = (p: Buffer): Record<string, unknown> => {
  const t = p.toString('utf8');
  const i = t.indexOf(',"gw_auth"');
  return JSON.parse(i < 0 ? t : `${t.slice(0, i)}}`) as Record<string, unknown>;
};
const bodyText = (p: Buffer): string => {
  const t = p.toString('utf8');
  const i = t.indexOf(',"gw_auth"');
  return i < 0 ? t : `${t.slice(0, i)}}`;
};

interface Script {
  define: 'awaiting_audio' | 'applied' | 'unchanged' | { why: string } | 'silent';
  audio: 'applied' | { why: string } | 'silent';
  audioDelayMs: number;
  speak: 'applied' | { why: string } | 'silent';
  holders: string[] | null;
  heldDelayMs: number;
  lib: { id: string; lang: string; held_by?: string[] }[];
  boatLang: string | null;
  refuse: string | null;
  speakOptions: string[] | null;
}

function voice(h: Harness, o: Partial<Script> = {}) {
  const s: Script = {
    define: 'awaiting_audio',
    audio: 'applied',
    audioDelayMs: 0,
    speak: 'applied',
    holders: [V],
    heldDelayMs: 0,
    lib: [],
    boatLang: 'en',
    refuse: null,
    speakOptions: null,
    ...o,
  };
  const b = h.relay.broker;
  const publishIndex = (live: boolean) => {
    const idx = { v: 1, entries: s.lib.map((e) => ({ ...e, text: 't', severity: 'caution', target: 'all', bytes: 1, audio_sha256: SHA, defined_ms: 1, kid: 'k' })), ...(s.boatLang ? { boat_lang: s.boatLang } : {}), ...(s.speakOptions ? { speak_options: s.speakOptions } : {}) };
    b.retain(LIB, idx);
    if (live) b.publish(LIB, idx);
  };
  publishIndex(false);
  const reply = (rid: string, op: string, r: 'applied' | 'awaiting_audio' | 'unchanged' | { why: string }) =>
    b.publish(`gw/v1/galvanicvoice/${V}/node/resp`, typeof r === 'string' ? { rid, op, r } : { rid, op, r: 'rejected', why: r.why });
  let pending: { rid: string; id: string; lang: string } | null = null;
  b.onPublish = (p) => {
    const m = /^gw\/v1\/galvanicvoice\/([^/]+)\/node\/(define|speak|delete|audio)(\/.*)?$/.exec(p.topic);
    if (!m) return;
    const op = m[2]!;
    if (op === 'audio') {
      if (pending === null || s.audio === 'silent') return;
      const d = pending;
      pending = null;
      setTimeout(() => {
        reply(d.rid, 'audio', s.audio as 'applied');
        if (s.holders !== null) {
          setTimeout(() => {
            s.lib.push({ id: d.id, lang: d.lang, held_by: s.holders! });
            publishIndex(true);
          }, s.heldDelayMs);
        } else {
          s.lib.push({ id: d.id, lang: d.lang });
          publishIndex(true);
        }
      }, s.audioDelayMs);
      return;
    }
    const body = bodyOf(p.payload);
    const rid = body['rid'] as string;
    if (s.refuse !== null) {
      const t = p.payload.toString('utf8');
      const kid = /"a_kid":"([^"]+)"/.exec(t)![1]!;
      const ctr = Number(/"a_ctr":(\d+)/.exec(t)![1]);
      b.publish(`gw/v1/galvanicvoice/${V}/authz/refusal`, { door: `node/${op}`, reason: s.refuse, kid, ctr, hw: false, shadow: false });
      return;
    }
    if (op === 'define') {
      if (s.define === 'silent') return;
      if (s.define === 'awaiting_audio') pending = { rid, id: body['id'] as string, lang: body['lang'] as string };
      reply(rid, 'define', s.define);
    } else if (op === 'speak') {
      if (s.speak !== 'silent') reply(rid, 'speak', s.speak);
    } else reply(rid, 'delete', 'applied');
  };
  return s;
}

function status(h: Harness, id: string, o: { master: boolean; node: boolean; location?: string }) {
  h.relay.broker.retain(`gw/v1/galvanicvoice/${id}/status`, {
    device_id: id,
    location: o.location ?? 'SALON',
    is_master: o.master,
    boot_epoch: EPOCH,
    node_access: 1,
    features: o.node ? { signed_write_verify: 1, node_messages: 1 } : { signed_write_verify: 1 },
  });
}

async function setup(
  t: { after(fn: () => unknown): void },
  o: { node?: boolean; wait?: number; expiry?: number | null; cap?: number | null; satellite?: boolean } = {},
) {
  const h = await harness();
  t.after(() => h.stop());
  h.runtime.sayNowExpiryMs = o.expiry === undefined ? 2000 : o.expiry;
  h.runtime.audioMaxBytes = o.cap === undefined ? 1000 : o.cap;
  const s = h.newSession({ writeAckWaitMs: o.wait ?? 1500 });
  assert.deepEqual(await signIn(h, s), { signed_in: true });
  const w = await s.writer();
  if (!('key' in w)) throw new Error('no key');
  const text = JSON.stringify({ boat_uuid: BOAT, enforcement: 'off', devices: [{ serial: V }, { serial: S2 }], members: [{ role: 'owner', keys: [{ kid: w.key.kid }] }] });
  h.cloud.handlers.set('getBoatRecord', () => ({ result: { boat_uuid: BOAT, record_b64url: Buffer.from(text).toString('base64url'), counter: 1, issuer_seq: 1 } }));
  status(h, V, { master: true, node: o.node ?? true });
  if (o.satellite) status(h, S2, { master: false, node: true, location: 'HELM' });
  const m = await connect(s);
  t.after(() => m.close());
  return { h, s, m, kid: w.key.kid };
}

const nodePubs = (h: Harness) => h.relay.broker.published.filter((p) => p.topic.includes('/node/'));

test('MD1 define flow: body members and order, rid v4, QoS 1 not retained, signed; awaiting_audio → raw clip → applied', async (t) => {
  const x = await setup(t);
  voice(x.h);
  const r = await call(x.m.client, 'message_define', { id: 'hello_1', lang: 'en', text: '  Hello crew.  ', severity: 'warning', target: 'HELM', expires_ms: 4102444800000, audio_base64: B64 });
  assert.equal(r.isError, false, JSON.stringify(r.s));
  const pubs = nodePubs(x.h);
  assert.deepEqual(pubs.map((p) => p.topic), [`gw/v1/galvanicvoice/${V}/node/define`, `gw/v1/galvanicvoice/${V}/node/audio/${SHA}`]);
  const d = pubs[0]!;
  assert.equal(d.qos, 1);
  assert.equal(d.retain, false);
  assert.match(d.payload.toString('utf8'), /"gw_auth":\{"a_target":"gw-gv-2622-0002","a_boat":"[^"]+","a_kid":"[^"]+","a_ctr":\d+/);
  const body = bodyOf(d.payload);
  assert.match(body['rid'] as string, UUID4);
  assert.equal(
    bodyText(d.payload),
    JSON.stringify({ rid: body['rid'], id: 'hello_1', lang: 'en', text: 'Hello crew.', severity: 'warning', target: 'HELM', expires_ms: 4102444800000, audio_sha256: SHA, audio_bytes: CLIP.length }),
  );
  assert.deepEqual(pubs[1]!.payload, CLIP);
  assert.equal(pubs[1]!.qos, 1);
  assert.equal(pubs[1]!.retain, false);
  assert.deepEqual((r.s['define'] as { r: string }).r, 'awaiting_audio');
  assert.deepEqual((r.s['audio'] as { r: string; rid: string }).r, 'applied');
  assert.equal((r.s['audio'] as { rid: string }).rid, body['rid']);
  assert.equal(r.s['lang_source'], 'given');
});

test('MD1b applied/unchanged: no audio publish; rejected word verbatim; no_reply; authz refusal reported', async (t) => {
  for (const define of ['applied', 'unchanged'] as const) {
    const x = await setup(t);
    voice(x.h, { define });
    const r = await call(x.m.client, 'message_define', { id: 'a', lang: 'en', text: 'Hi', audio_base64: B64 });
    assert.equal(r.isError, false);
    assert.deepEqual(nodePubs(x.h).map((p) => p.topic.split('/').at(-1)), ['define']);
    assert.equal(r.s['audio'], null);
  }
  const y = await setup(t);
  voice(y.h, { define: { why: 'a_new_word_from_firmware' } });
  const r = await call(y.m.client, 'message_define', { id: 'a', lang: 'en', text: 'Hi', audio_base64: B64 });
  assert.equal(r.s['reason'], 'a_new_word_from_firmware');
  const z = await setup(t, { wait: 200 });
  voice(z.h, { define: 'silent' });
  const nr = await call(z.m.client, 'message_define', { id: 'a', lang: 'en', text: 'Hi', audio_base64: B64 });
  assert.equal(nr.s['reason'], 'no_reply');
  const q = await setup(t);
  voice(q.h, { refuse: 'not_owner' });
  const rf = await call(q.m.client, 'message_define', { id: 'a', lang: 'en', text: 'Hi', audio_base64: B64 });
  assert.equal(rf.s['reason'], 'refused');
  assert.equal(((rf.s['body'] as Record<string, unknown>)['refusal'] as { reason: string }).reason, 'not_owner');
});

test('MD2 one slot per key: the second Define is not published before the first one\'s audio reply', async (t) => {
  const x = await setup(t);
  voice(x.h, { audioDelayMs: 300 });
  const a = call(x.m.client, 'message_define', { id: 'one', lang: 'en', text: 'One', audio_base64: B64 });
  const b = call(x.m.client, 'message_define', { id: 'two', lang: 'en', text: 'Two', audio_base64: B64 });
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.isError, false, JSON.stringify(ra.s));
  assert.equal(rb.isError, false, JSON.stringify(rb.s));
  const order = nodePubs(x.h).map((p) => (p.topic.endsWith('/define') ? `define:${bodyOf(p.payload)['id'] as string}` : 'audio'));
  assert.deepEqual(order, ['define:one', 'audio', 'define:two', 'audio']);
});

test('MD3 audio input: both/none → bad_audio_input; over the cap → audio_too_large; no cap → sent, one log line; a path is read', async (t) => {
  const x = await setup(t);
  voice(x.h);
  const both = await call(x.m.client, 'message_define', { id: 'a', lang: 'en', text: 'Hi', audio_base64: B64, audio_path: '/x' });
  assert.equal(both.s['reason'], 'bad_audio_input');
  const none = await call(x.m.client, 'message_define', { id: 'a', lang: 'en', text: 'Hi' });
  assert.equal(none.s['reason'], 'bad_audio_input');
  x.h.runtime.audioMaxBytes = CLIP.length - 1;
  const big = await call(x.m.client, 'message_define', { id: 'a', lang: 'en', text: 'Hi', audio_base64: B64 });
  assert.equal(big.s['reason'], 'audio_too_large');
  assert.equal(x.h.relay.broker.published.length, 0);
  x.h.runtime.audioMaxBytes = null;
  const dir = mkdtempSync(path.join(tmpdir(), 'gw-clip-'));
  writeFileSync(path.join(dir, 'c.mp3'), CLIP);
  for (let i = 0; i < 2; i++) {
    const r = await call(x.m.client, 'message_define', { id: 'a', lang: 'en', text: 'Hi', audio_path: path.join(dir, 'c.mp3') });
    assert.equal(r.isError, false, JSON.stringify(r.s));
  }
  assert.equal(x.h.lines.filter((l) => l.startsWith('audio_max_bytes not set')).length, 1);
});

test('MD4 local text refusal: bad_text / bad_target, nothing published', async (t) => {
  const x = await setup(t);
  voice(x.h);
  assert.equal((await call(x.m.client, 'message_define', { id: 'a', lang: 'en', text: 'a<b', audio_base64: B64 })).s['reason'], 'bad_text');
  assert.equal((await call(x.m.client, 'message_define', { id: 'a', lang: 'en', text: 'a'.repeat(256), audio_base64: B64 })).s['reason'], 'text_too_long');
  assert.equal((await call(x.m.client, 'message_define', { id: 'a', lang: 'en', text: 'ok', target: 'x'.repeat(24), audio_base64: B64 })).s['reason'], 'bad_target');
  assert.equal(x.h.relay.broker.published.length, 0);
});

test('LANG the boat language: absent lang → boat_lang from the index; no boat_lang → English, reported', async (t) => {
  const x = await setup(t);
  voice(x.h, { boatLang: 'it', define: 'applied' });
  const r = await call(x.m.client, 'message_define', { id: 'a', text: 'Ciao', audio_base64: B64 });
  assert.equal(bodyOf(nodePubs(x.h)[0]!.payload)['lang'], 'it');
  assert.equal(r.s['lang_source'], 'boat_lang');
  const y = await setup(t);
  voice(y.h, { boatLang: null, define: 'applied' });
  const e = await call(y.m.client, 'message_define', { id: 'a', text: 'Hi', audio_base64: B64 });
  assert.equal(bodyOf(nodePubs(y.h)[0]!.payload)['lang'], 'en');
  assert.equal(e.s['lang_source'], 'fallback_en');
  assert.match(e.s['lang_note'] as string, /English/);
});

test('MS1 speak and delete pass the replies through; MS2 unknown_id adds the langs of the index', async (t) => {
  const x = await setup(t);
  voice(x.h, { lib: [{ id: 'hello', lang: 'fr', held_by: [V] }] });
  const sp = await call(x.m.client, 'message_speak', { id: 'hello', target: 'HELM' });
  assert.equal(sp.isError, false);
  assert.deepEqual(bodyOf(nodePubs(x.h).at(-1)!.payload), { rid: bodyOf(nodePubs(x.h).at(-1)!.payload)['rid'], id: 'hello', target: 'HELM' });
  const del = await call(x.m.client, 'message_delete', { id: 'hello', lang: 'fr' });
  assert.equal((del.s['delete'] as { r: string }).r, 'applied');
  const y = await setup(t);
  voice(y.h, { speak: { why: 'unknown_id' }, lib: [{ id: 'hello', lang: 'fr', held_by: [V] }] });
  const u = await call(y.m.client, 'message_speak', { id: 'hello' });
  assert.equal(u.s['reason'], 'unknown_id');
  const body = u.s['body'] as Record<string, unknown>;
  assert.deepEqual(body['langs'], ['fr']);
  assert.equal(body['boat_lang'], 'en');
  assert.match(body['note'] as string, /boat's language/);
});

test('ML1 message_list: the index and the storage notice as received (no cap_bytes accepted)', async (t) => {
  const x = await setup(t);
  voice(x.h, { lib: [{ id: 'a', lang: 'en' }] });
  x.h.relay.broker.retain('gw/v1/boat/node_storage', { library_bytes: 10, entries: 1, near_full: false, full: false });
  const r = await call(x.m.client, 'message_list');
  assert.equal(r.isError, false);
  assert.equal(((r.s['library'] as { entries: unknown[] }).entries).length, 1);
  assert.deepEqual(r.s['storage'], { library_bytes: 10, entries: 1, near_full: false, full: false });
});

test('FG1 feature gate: a master without node_messages → node_needs_update, nothing published', async (t) => {
  const x = await setup(t, { node: false });
  voice(x.h);
  for (const [tool, a] of [['message_define', { id: 'a', lang: 'en', text: 'Hi', audio_base64: B64 }], ['message_speak', { id: 'a' }], ['message_delete', { id: 'a' }]] as const) {
    assert.equal((await call(x.m.client, tool, a)).s['reason'], 'node_needs_update', tool);
  }
  assert.equal(nodePubs(x.h).length, 0);
});

test('SN1 say_now: expires_ms = now + expiry; no Speak while one addressed Voice is missing; Speak right after all hold', async (t) => {
  const x = await setup(t, { satellite: true, expiry: 5000 });
  const sc = voice(x.h, { holders: [V], heldDelayMs: 0 });
  // The satellite joins held_by 300 ms later.
  const b = x.h.relay.broker;
  const prev = b.onPublish!;
  b.onPublish = (p) => {
    prev(p);
    if (p.topic.includes('/node/audio/')) {
      setTimeout(() => {
        const e = sc.lib.at(-1)!;
        assert.equal(nodePubs(x.h).filter((q) => q.topic.endsWith('/speak')).length, 0, 'no Speak before all hold');
        e.held_by = [V, S2];
        const idx = { v: 1, entries: sc.lib, boat_lang: 'en' };
        b.retain(LIB, idx);
        b.publish(LIB, idx);
      }, 300);
    }
  };
  const r = await call(x.m.client, 'say_now', { text: 'Dinner is ready', audio_base64: B64 });
  assert.equal(r.isError, false, JSON.stringify(r.s));
  const def = bodyOf(nodePubs(x.h)[0]!.payload);
  assert.match(def['id'] as string, /^say_now_[0-9a-f]{32}$/);
  // The session's clock (the harness's, injected as deps.now).
  assert.equal(def['expires_ms'], x.h.clock.ms + 5000);
  assert.deepEqual(r.s['addressed'], [V, S2]);
  const sp = nodePubs(x.h).filter((q) => q.topic.endsWith('/speak'));
  assert.equal(sp.length, 1);
  assert.deepEqual(bodyOf(sp[0]!.payload)['require_held'], true, 'the master refuses unless every target it resolves holds (W3 F4)');
  assert.deepEqual(Object.keys(bodyOf(sp[0]!.payload)), ['rid', 'id', 'require_held'], 'no target: the record\'s own');
});

test('SN2 say_now expiry: one Voice never holds → no Speak; not_held_in_time names it', async (t) => {
  const x = await setup(t, { satellite: true, expiry: 600 });
  voice(x.h, { holders: [V] });
  const r = await call(x.m.client, 'say_now', { text: 'Dinner', audio_base64: B64 });
  assert.equal(r.s['reason'], 'not_held_in_time');
  assert.deepEqual((r.s['body'] as { missing: string[] }).missing, [S2]);
  assert.equal(nodePubs(x.h).filter((q) => q.topic.endsWith('/speak')).length, 0);
});

test('SN3 say_now not configured: either key missing → say_now_not_configured, no network', async (t) => {
  for (const [expiry, cap, missing] of [[null, 1000, ['say_now_expiry_ms']], [1000, null, ['audio_max_bytes']], [null, null, ['say_now_expiry_ms', 'audio_max_bytes']]] as const) {
    const x = await setup(t, { expiry, cap });
    const c = x.h.cloud.requests.length;
    const n = x.h.relay.requests.length;
    const r = await call(x.m.client, 'say_now', { text: 'Hi', audio_base64: B64 });
    assert.deepEqual(r, { isError: true, s: { reason: 'say_now_not_configured', body: [...missing] } });
    assert.equal(x.h.cloud.requests.length, c);
    assert.equal(x.h.relay.requests.length, n);
  }
});

test('SN4 no addressed Voice → no_target, nothing published', async (t) => {
  const x = await setup(t);
  voice(x.h);
  const r = await call(x.m.client, 'say_now', { text: 'Hi', target: 'NOWHERE', audio_base64: B64 });
  assert.equal(r.s['reason'], 'no_target');
  assert.equal(nodePubs(x.h).length, 0);
});

test('SN5 cancelled during the wait → cancelled at once, no Speak (S2 would hold later)', async (t) => {
  const x = await setup(t, { satellite: true, expiry: 5000 });
  // Both hold 600 ms after the audio reply: without the cancel the Speak would follow.
  voice(x.h, { holders: [V, S2], heldDelayMs: 600 });
  const ac = new AbortController();
  const p = sayNow(x.s, { text: 'Hi', audio_base64: B64 }, ac.signal);
  await new Promise((r) => setTimeout(r, 200));
  const t0 = Date.now();
  ac.abort();
  const r = await p;
  assert.ok(Date.now() - t0 < 300, 'ends at the cancel, not at the next index');
  assert.equal(r.isError, true);
  assert.equal((r.structuredContent as { reason: string }).reason, 'cancelled', JSON.stringify(r.structuredContent));
  await new Promise((r2) => setTimeout(r2, 700));
  assert.equal(nodePubs(x.h).filter((q) => q.topic.endsWith('/speak')).length, 0);
});

test('SN6 an index row without held_by counts as not held', async (t) => {
  const x = await setup(t, { expiry: 500 });
  voice(x.h, { holders: null });
  const r = await call(x.m.client, 'say_now', { text: 'Hi', audio_base64: B64 });
  assert.equal(r.s['reason'], 'not_held_in_time');
  assert.equal(nodePubs(x.h).filter((q) => q.topic.endsWith('/speak')).length, 0);
});

test('CS1 can_speak: true only with every factor', async (t) => {
  const x = await setup(t);
  voice(x.h);
  await call(x.m.client, 'message_list');
  assert.equal(canSpeak(x.s), true);
  assert.equal((await call(x.m.client, 'gv_status')).s['can_speak'], true);
  const boats = x.s.boats;
  x.s.boats = [{ ...boats[0]!, role: 'crew' }];
  assert.equal(canSpeak(x.s), false, 'not the owner');
  x.s.boats = boats;
  const y = await setup(t, { node: false });
  await call(y.m.client, 'message_list');
  assert.equal(canSpeak(y.s), false, 'no node_messages');
  const z = await setup(t);
  z.h.relay.broker.retain(`gw/v1/galvanicvoice/${V}/status`, { device_id: V, is_master: true, node_access: 0, features: { node_messages: 1 } });
  await call(z.m.client, 'message_list');
  assert.equal(canSpeak(z.s), false, 'block off');
  void (x.s satisfies Session);
});

// ---- W3 fix round, C5 review (w3-review-c5.md) ----

const speaks = (h: Harness) => nodePubs(h).filter((q) => q.topic.endsWith('/speak'));

test('C5-1a a feature Voice that appears during the wait is addressed: no Speak while it does not hold', async (t) => {
  const x = await setup(t, { expiry: 800 });
  voice(x.h, { holders: [V] });
  const b = x.h.relay.broker;
  const prev = b.onPublish!;
  b.onPublish = (p) => {
    prev(p);
    // PROBE A: S2 comes online (node_messages:1) as the Define goes out, and never holds the clip.
    if (p.topic.endsWith('/node/define')) {
      b.publish(`gw/v1/galvanicvoice/${S2}/status`, {
        device_id: S2,
        location: 'HELM',
        is_master: false,
        boot_epoch: EPOCH,
        node_access: 1,
        features: { signed_write_verify: 1, node_messages: 1 },
      });
    }
  };
  const r = await call(x.m.client, 'say_now', { text: 'Dinner', audio_base64: B64 });
  assert.equal(r.s['reason'], 'not_held_in_time', JSON.stringify(r.s));
  assert.deepEqual((r.s['body'] as { missing: string[] }).missing, [S2]);
  assert.equal(speaks(x.h).length, 0);
});

test('C5-1b the master refuses not_held (lacking): no success; say_now waits for the index and speaks again', async (t) => {
  const x = await setup(t, { satellite: true, expiry: 3000 });
  const sc = voice(x.h, { holders: [V, S2] });
  const b = x.h.relay.broker;
  const prev = b.onPublish!;
  let n = 0;
  b.onPublish = (p) => {
    if (!p.topic.endsWith('/node/speak')) return prev(p);
    const rid = bodyOf(p.payload)['rid'] as string;
    if (n++ === 0) {
      b.publish(`gw/v1/galvanicvoice/${V}/node/resp`, { rid, op: 'speak', r: 'rejected', why: 'not_held', lacking: [S2] });
      setTimeout(() => {
        const idx = { v: 1, entries: sc.lib.map((e) => ({ ...e, text: 't', severity: 'caution', target: 'all', bytes: 1, audio_sha256: SHA, defined_ms: 1, kid: 'k' })), boat_lang: 'en' };
        b.retain(LIB, idx);
        b.publish(LIB, idx);
      }, 200);
    } else b.publish(`gw/v1/galvanicvoice/${V}/node/resp`, { rid, op: 'speak', r: 'applied' });
  };
  const r = await call(x.m.client, 'say_now', { text: 'Dinner', audio_base64: B64 });
  assert.equal(r.isError, false, JSON.stringify(r.s));
  assert.equal(speaks(x.h).length, 2);
});

test('C5-2b/3 say_now adds one abort listener per call, however many index republishes', async (t) => {
  const run = async (republishes: number): Promise<number> => {
    const x = await setup(t, { satellite: true, expiry: 5000 });
    const sc = voice(x.h, { holders: null });
    const b = x.h.relay.broker;
    const prev = b.onPublish!;
    b.onPublish = (p) => {
      prev(p);
      if (!p.topic.includes('/node/audio/')) return;
      const pub = (held: string[]) => {
        const e = sc.lib.at(-1);
        if (e !== undefined) e.held_by = held;
        const idx = { v: 1, entries: sc.lib.map((x2) => ({ ...x2, text: 't', severity: 'caution', target: 'all', bytes: 1, audio_sha256: SHA, defined_ms: 1, kid: 'k' })), boat_lang: 'en' };
        b.retain(LIB, idx);
        b.publish(LIB, idx);
      };
      for (let i = 0; i < republishes; i++) setTimeout(() => pub([V]), 50 + i * 10);
      setTimeout(() => pub([V, S2]), 100 + republishes * 10);
    };
    const ac = new AbortController();
    let active = 0;
    const add = ac.signal.addEventListener.bind(ac.signal);
    const remove = ac.signal.removeEventListener.bind(ac.signal);
    const live = new Set<unknown>();
    ac.signal.addEventListener = ((type: string, fn: unknown, o?: unknown) => {
      if (type === 'abort' && !live.has(fn)) {
        live.add(fn);
        active = live.size;
      }
      return add(type as 'abort', fn as () => void, o as AddEventListenerOptions);
    }) as typeof ac.signal.addEventListener;
    ac.signal.removeEventListener = ((type: string, fn: unknown, o?: unknown) => {
      if (type === 'abort') live.delete(fn);
      return remove(type as 'abort', fn as () => void, o as EventListenerOptions);
    }) as typeof ac.signal.removeEventListener;
    const r = await sayNow(x.s, { text: 'Hi', audio_base64: B64 }, ac.signal);
    assert.notEqual(r.isError, true, JSON.stringify(r.structuredContent));
    void active;
    return live.size;
  };
  const none = await run(0);
  const many = await run(15);
  assert.equal(many, none, `listeners left: ${many} after 15 republishes, ${none} after none`);
});

test('C5-4 a shadow refusal of the own write is reported as shadow_refusal with its real reason', async (t) => {
  const x = await setup(t);
  voice(x.h, { define: { why: 'not_owner' } });
  const b = x.h.relay.broker;
  const prev = b.onPublish!;
  b.onPublish = (p) => {
    if (p.topic.endsWith('/node/define')) {
      const txt = p.payload.toString('utf8');
      const kid = /"a_kid":"([^"]+)"/.exec(txt)![1]!;
      const ctr = Number(/"a_ctr":(\d+)/.exec(txt)![1]);
      b.publish(`gw/v1/galvanicvoice/${V}/authz/refusal`, { door: 'node/define', reason: 'counter', kid, ctr, hw: 3, shadow: true });
    }
    prev(p);
  };
  const r = await call(x.m.client, 'message_define', { id: 'a', lang: 'en', text: 'Hi', audio_base64: B64 });
  assert.equal(r.s['reason'], 'not_owner');
  const reply = (r.s['body'] as { reply: { shadow_refusal?: { reason: string; shadow: boolean } } }).reply;
  assert.deepEqual([reply.shadow_refusal?.reason, reply.shadow_refusal?.shadow], ['counter', true], JSON.stringify(r.s));
});

test('C5-5 audio_path: the size is checked with stat before any read; a file that is not regular is refused', async (t) => {
  const x = await setup(t);
  voice(x.h);
  const dir = mkdtempSync(path.join(tmpdir(), 'gw-clip-'));
  // A sparse file past readFile's 2 GiB limit: read first, it fails as bad_audio_input; stat first, it is too large.
  const big = path.join(dir, 'big.mp3');
  writeFileSync(big, '');
  truncateSync(big, 2 ** 31 + 1);
  const r = await call(x.m.client, 'message_define', { id: 'a', lang: 'en', text: 'Hi', audio_path: big });
  assert.equal(r.s['reason'], 'audio_too_large', JSON.stringify(r.s));
  assert.deepEqual(r.s['body'], { bytes: 2 ** 31 + 1, audio_max_bytes: 1000 });
  const fifo = path.join(dir, 'f.mp3');
  execFileSync('mkfifo', [fifo]);
  const f = await Promise.race([
    call(x.m.client, 'message_define', { id: 'a', lang: 'en', text: 'Hi', audio_path: fifo }),
    new Promise<null>((res) => setTimeout(() => res(null), 2000)),
  ]);
  assert.ok(f !== null, 'a FIFO with no writer must not be opened');
  assert.equal(f.s['reason'], 'bad_audio_input');
  const d = await call(x.m.client, 'message_define', { id: 'a', lang: 'en', text: 'Hi', audio_path: dir });
  assert.equal(d.s['reason'], 'bad_audio_input');
  assert.equal(x.h.relay.broker.published.length, 0);
});

test('MP1 parts and chime false: one Speak with parts (no top-level id or target) and chime false, to a master that announces them', async (t) => {
  const x = await setup(t);
  voice(x.h, { speakOptions: ['parts', 'chime'], lib: [{ id: 'a', lang: 'en', held_by: [V] }, { id: 'b', lang: 'en', held_by: [S2] }] });
  const r = await call(x.m.client, 'message_speak', { parts: [{ id: 'a', target: 'SALON' }, { id: 'b', target: 'HELM' }], chime: false });
  assert.equal(r.isError, false);
  assert.deepEqual(r.s['parts'], [{ id: 'a', target: 'SALON' }, { id: 'b', target: 'HELM' }]);
  const pubs = nodePubs(x.h);
  assert.equal(pubs.length, 1, 'one Speak for every part');
  assert.match(pubs[0]!.topic, /\/node\/speak$/);
  const body = bodyOf(pubs[0]!.payload);
  assert.deepEqual(body, { rid: body['rid'], parts: [{ id: 'a', target: 'SALON' }, { id: 'b', target: 'HELM' }], chime: false });
  // chime true or absent: the plain body, as before.
  const p = await call(x.m.client, 'message_speak', { id: 'a', chime: true });
  assert.equal(p.isError, false);
  const plain = bodyOf(nodePubs(x.h).at(-1)!.payload);
  assert.deepEqual(plain, { rid: plain['rid'], id: 'a' });
});

test('MP2 a master that does not announce parts or chime: speak_option_needs_update, nothing published', async (t) => {
  const x = await setup(t);
  voice(x.h, { lib: [{ id: 'a', lang: 'en', held_by: [V] }] });
  const r = await call(x.m.client, 'message_speak', { parts: [{ id: 'a' }] });
  assert.equal(r.s['reason'], 'speak_option_needs_update');
  assert.deepEqual(r.s['body'], { missing: ['parts'], speak_options: [] });
  const c = await call(x.m.client, 'message_speak', { id: 'a', chime: false });
  assert.deepEqual(c.s['body'], { missing: ['chime'], speak_options: [] });
  assert.equal(nodePubs(x.h).length, 0);
  // Announcing only parts still refuses chime false.
  const y = await setup(t);
  voice(y.h, { speakOptions: ['parts'], lib: [{ id: 'a', lang: 'en', held_by: [V] }] });
  const d = await call(y.m.client, 'message_speak', { parts: [{ id: 'a' }], chime: false });
  assert.deepEqual(d.s['body'], { missing: ['chime'], speak_options: ['parts'] });
  assert.equal(nodePubs(y.h).length, 0);
});

test('MP3 local input: id and parts, neither, parts with a top-level target, empty parts → bad_speak_input, nothing published', async (t) => {
  const x = await setup(t);
  voice(x.h, { speakOptions: ['parts', 'chime'] });
  for (const a of [{ id: 'a', parts: [{ id: 'b' }] }, {}, { parts: [{ id: 'a' }], target: 'HELM' }, { parts: [] }]) {
    assert.equal((await call(x.m.client, 'message_speak', a)).s['reason'], 'bad_speak_input', JSON.stringify(a));
  }
  assert.equal(nodePubs(x.h).length, 0);
});

test('MP4 the master refuses parts_overlap: passed through as its word', async (t) => {
  const x = await setup(t);
  voice(x.h, { speakOptions: ['parts', 'chime'], speak: { why: 'parts_overlap' } });
  const r = await call(x.m.client, 'message_speak', { parts: [{ id: 'a' }, { id: 'b', target: 'SALON' }] });
  assert.equal(r.s['reason'], 'parts_overlap');
  assert.deepEqual((r.s['body'] as Record<string, unknown>)['parts'], [{ id: 'a' }, { id: 'b', target: 'SALON' }]);
  assert.equal((r.s['body'] as Record<string, unknown>)['langs'], undefined, 'no language lookup for a multi-part Speak');
});
