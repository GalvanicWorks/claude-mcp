// The vendored fixture is the exact copy PROVENANCE.md names, and has the
// cases this port was written against.
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { PROVENANCE_URL, fixtureBytes, loadVectors } from './helpers/vectors.js';

const COUNTS = {
  keys: 6,
  contexts: 5,
  mqtt_cases: 40,
  rest_cases: 14,
  rest_body_binding: 3,
  canonical_serial: 17,
  classification_rows: 100,
  classification_sites: 53,
  path_rule: 10,
  key_label: 15,
  set_channel_copies: 11,
  registration_refusal: 12,
  field_updater_cases: 4,
  person_key_attestation_cases: 8,
  captain_grant_cases: 5,
};

test("I1 the vendored fixture's sha256 equals PROVENANCE.md", () => {
  const prov = readFileSync(fileURLToPath(PROVENANCE_URL), 'utf8');
  const m = /^- sha256: ([0-9a-f]{64})$/m.exec(prov);
  assert.ok(m, 'PROVENANCE.md has no sha256 line');
  assert.equal(createHash('sha256').update(fixtureBytes()).digest('hex'), m[1]);
});

test('I2 counts: the fixture has the cases this port was written against', () => {
  const v = loadVectors();
  assert.equal(v.schema, 'gw-signed-write-vectors');
  assert.equal(v.version, 1);
  assert.deepEqual(v.counts, COUNTS);
  assert.equal(v.keys.length, COUNTS.keys);
  assert.equal(Object.keys(v.contexts).length, COUNTS.contexts);
  assert.equal(v.mqtt_cases.length, COUNTS.mqtt_cases);
  assert.equal(v.rest_cases.length, COUNTS.rest_cases);
  assert.equal(v.rest_body_binding.length, COUNTS.rest_body_binding);
  assert.equal(v.canonical_serial.length, COUNTS.canonical_serial);
  assert.equal(v.classification.rows.length, COUNTS.classification_rows);
  assert.equal(v.classification.sites, COUNTS.classification_sites);
  assert.equal(v.path_rule.length, COUNTS.path_rule);
  assert.equal(v.key_label.length, COUNTS.key_label);
  assert.equal(v.set_channel_copies.copies.length, COUNTS.set_channel_copies);
  assert.equal(v.registration_refusal.length, COUNTS.registration_refusal);
  assert.equal(v.field_updater.cases.length, COUNTS.field_updater_cases);
  assert.equal(v.person_key_attestation.cases.length, COUNTS.person_key_attestation_cases);
  assert.equal(v.captain_grant.cases.length, COUNTS.captain_grant_cases);
});
