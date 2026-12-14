// W3 C5: the connector's text and target filters equal the firmware's
// (5088de177 tests/unit/node/test_node_message.cpp :90-121, :152-160,
// transcribed case by case).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TARGET_MAX_BYTES, TEXT_MAX_BYTES, targetCheck, textCheck } from '../src/text/plain.js';

const b = (...x: number[]) => Buffer.from(x);
const s = (t: string) => Buffer.from(t, 'utf8');

test('TP1 text filter = firmware cases', () => {
  // TextFilterEveryRefusedClass
  const refused = [
    Buffer.concat([s('a'), b(0xc3)]),
    Buffer.concat([s('a'), b(0xc0, 0xaf)]),
    Buffer.concat([s('a'), b(0xed, 0xa0, 0x80)]),
    b(0x61, 0x00, 0x62),
    b(0x61, 0x1f),
    b(0x61, 0x7f),
    ...['a"b', 'a\\b', 'a<b', 'a>b', 'a[b', 'a]b', 'a|b', 'a%Db', 'a%sb', 'a%db'].map(s),
  ];
  for (const r of refused) assert.deepEqual(textCheck(r), { ok: false, why: 'bad_text' }, r.toString('hex'));
  assert.equal(textCheck('50%').ok, true);
  assert.equal(textCheck('%x is fine').ok, true);
  assert.equal(textCheck('Café € 😀').ok, true);
  assert.deepEqual(textCheck(''), { ok: false, why: 'bad_text' });
  assert.deepEqual(textCheck('    '), { ok: false, why: 'bad_text' });
  // TextTrimAndLength
  assert.deepEqual(textCheck('  Hello.  '), { ok: true, text: 'Hello.' });
  assert.equal(TEXT_MAX_BYTES, 255);
  const t255 = textCheck(`  ${'a'.repeat(255)}  `);
  assert.ok(t255.ok && t255.text.length === 255);
  assert.deepEqual(textCheck('a'.repeat(256)), { ok: false, why: 'text_too_long' });
  const mb = '€'.repeat(85);
  assert.equal(textCheck(mb).ok, true);
  assert.deepEqual(textCheck(`${mb}a`), { ok: false, why: 'text_too_long' });
  // TargetSyntax
  assert.equal(TARGET_MAX_BYTES, 23);
  for (const okT of ['all', 'HELM', 'gw-gv-2622-0002', 'c'.repeat(23), 'Owner cabin']) assert.equal(targetCheck(okT), null, okT);
  for (const bad of ['', 'c'.repeat(24), 'a"b', 'a\x01']) assert.equal(targetCheck(bad), 'bad_target', bad);
});
