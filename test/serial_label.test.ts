// canonical_serial and the key label against the referee vectors and the
// Dart registrar's label cases.
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { keyLabel } from '../src/signing/key_label.js';
import { canonicalSerial, isVoiceSerial } from '../src/signing/serial.js';
import { loadVectors } from './helpers/vectors.js';

const v = loadVectors();
const utf8 = new TextEncoder();

test('L1 canonical_serial pairs', () => {
  for (const r of v.canonical_serial) {
    assert.equal(canonicalSerial(r.input), r.output, JSON.stringify(r.input));
    if (r.output !== '') assert.ok(isVoiceSerial(r.output));
  }
});

test('L2 key label', () => {
  for (const r of v.key_label) {
    const model: string =
      'device_model' in r ? r.device_model : String.fromCharCode(...(r.device_model_utf16 as number[]));
    assert.equal(keyLabel(r.app_name, model, r.max_bytes), r.label, JSON.stringify(r));
  }
});

test('L3 a device model with refused characters registers with a sanitised label', () => {
  assert.equal(keyLabel('Galvanic Sailing', 'Pixel "8"\n\\Pro', null), 'Galvanic Sailing Pixel 8Pro');
});

test('L3 with the bound null the label is sanitised, not cut', () => {
  const long = 'samsung ' + 'X'.repeat(80);
  assert.equal(keyLabel('Galvanic Sailing', long, null), `Galvanic Sailing ${long}`);
});

test('L3 a longer label is cut at a code point boundary, not refused', () => {
  // The bounds are the fixture rows' max_bytes, not chosen here.
  const cut = v.key_label.filter((r: { label: string; app_name: string; device_model?: string }) =>
    r.device_model !== undefined && r.label !== keyLabel(r.app_name, r.device_model, null));
  assert.ok(cut.length > 0);
  for (const r of cut) {
    const label = keyLabel(r.app_name, r.device_model, r.max_bytes);
    assert.equal(label, r.label);
    assert.ok(utf8.encode(label).length <= r.max_bytes);
    assert.ok(keyLabel(r.app_name, r.device_model, null).startsWith(label));
    assert.ok(!/[\ud800-\udfff]$/.test(label) || /[\ud800-\udbff][\udc00-\udfff]$/.test(label));
  }
});
