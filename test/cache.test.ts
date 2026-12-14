// TopicCache (W2 design §1.11).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { newGrowthLog, TopicCache, topicMatches } from '../src/boat/cache.js';

const b = (s: string): Uint8Array => new TextEncoder().encode(s);

test('CA1 + and # matching; max_age_s filter; retained kept; newest value per topic, newest first', () => {
  assert.ok(topicMatches('gw/v1/+/nav/state', 'gw/v1/gw-1/nav/state'));
  assert.ok(!topicMatches('gw/v1/+/nav/state', 'gw/v1/a/b/nav/state'));
  assert.ok(topicMatches('gw/v1/#', 'gw/v1/a/b/c'));
  assert.ok(topicMatches('gw/v1/crew/+/fatigue', 'gw/v1/crew/u1/fatigue'));
  assert.ok(!topicMatches('gw/v1/crew/+/fatigue', 'gw/v1/crew/u1/fatigue/history'));
  assert.ok(!topicMatches('gw/v1/nav/anchor', 'gw/v1/nav/anchor_predict'));
  const c = new TopicCache({ maxTopics: null, log: () => undefined });
  c.put('gw/v1/a/nav/state', b('{"v":1}'), true, 1000);
  c.put('gw/v1/a/nav/state', b('{"v":2}'), false, 5000);
  c.put('gw/v1/b/nav/state', b('{"v":3}'), true, 3000);
  c.put('gw/v1/other', b('1'), true, 9000);
  assert.deepEqual(c.values(['gw/v1/+/nav/state'], undefined, 10_000), [
    { topic: 'gw/v1/a/nav/state', received_ms: 5000, retained: false, payload: { v: 2 } },
    { topic: 'gw/v1/b/nav/state', received_ms: 3000, retained: true, payload: { v: 3 } },
  ]);
  assert.deepEqual(
    c.values(['gw/v1/+/nav/state'], 6, 10_000).map((e) => e.topic),
    ['gw/v1/a/nav/state'],
  );
});

test('CA2 a zero-length payload deletes the entry', () => {
  const c = new TopicCache({ maxTopics: null, log: () => undefined });
  c.put('t/a', b('1'), true, 1);
  c.put('t/a', new Uint8Array(0), true, 2);
  assert.equal(c.size, 0);
  assert.deepEqual(c.values(['#'], undefined, 3), []);
});

test('CA3 a JSON payload is parsed; text and invalid UTF-8 are kept as text', () => {
  const c = new TopicCache({ maxTopics: null, log: () => undefined });
  c.put('j', b('{"a":[1,2]}'), true, 1);
  c.put('t', b('hello'), true, 1);
  c.put('x', new Uint8Array([0xff, 0x41]), true, 1);
  const v = Object.fromEntries(c.values(['#'], undefined, 2).map((e) => [e.topic, e.payload]));
  assert.deepEqual(v['j'], { a: [1, 2] });
  assert.equal(v['t'], 'hello');
  assert.equal(typeof v['x'], 'string');
});

test('(F) CA4 growth lines only at powers of two (1000 topics → 10 lines), and not again in a later read of the process', () => {
  const lines: string[] = [];
  const growth = newGrowthLog();
  const c = new TopicCache({ maxTopics: null, log: (l) => lines.push(l), growth });
  for (let i = 0; i < 1000; i++) c.put(`t/${i}`, b('x'), true, i);
  assert.equal(lines.length, 10);
  assert.match(lines[9]!, /^topic cache: 512 topics, 512 payload bytes$/);
  const again = new TopicCache({ maxTopics: null, log: (l) => lines.push(l), growth });
  for (let i = 0; i < 1000; i++) again.put(`t/${i}`, b('x'), true, i);
  assert.equal(lines.length, 10);
});

test('CA5 cache_max_topics set → the entry received longest ago is evicted, evictions logged at 1, 2, 4...; absent → none', () => {
  const lines: string[] = [];
  const c = new TopicCache({ maxTopics: 3, log: (l) => lines.push(l) });
  for (let i = 0; i < 8; i++) c.put(`t/${i}`, b('x'), true, 100 + i);
  assert.equal(c.size, 3);
  assert.deepEqual(c.values(['#'], undefined, 1000).map((e) => e.topic), ['t/7', 't/6', 't/5']);
  assert.deepEqual(
    lines.filter((l) => l.includes('evictions')),
    ['topic cache: 1 evictions (cache_max_topics 3)', 'topic cache: 2 evictions (cache_max_topics 3)', 'topic cache: 4 evictions (cache_max_topics 3)'],
  );
  const free = new TopicCache({ maxTopics: null, log: () => undefined });
  for (let i = 0; i < 100; i++) free.put(`t/${i}`, b('x'), true, i);
  assert.equal(free.size, 100);
});
