// WP-C4: the shipped trust anchors are the app's, unaltered.
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { GW_DEVICE_CA_PEM, GW_ROOT_CA_PEM } from '../src/transport/gw_ca.js';

test('GW1 both PEMs parse; the Device CA is issued by the Root and verifies; sha256 as in the header', () => {
  const dev = new X509Certificate(GW_DEVICE_CA_PEM);
  const root = new X509Certificate(GW_ROOT_CA_PEM);
  assert.ok(dev.checkIssued(root));
  assert.ok(dev.verify(root.publicKey));
  assert.match(dev.subject, /CN=Galvanic Works Device CA/);
  const src = readFileSync(fileURLToPath(new URL('../../src/transport/gw_ca.ts', import.meta.url)), 'utf8');
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  assert.ok(src.includes(`gw_device_ca.pem  sha256 ${sha(GW_DEVICE_CA_PEM)}`));
  assert.ok(src.includes(`gw_root_ca.pem    sha256 ${sha(GW_ROOT_CA_PEM)}`));
});
