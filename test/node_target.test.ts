// W3 C5: target resolution = firmware node_target.h; the feature test =
// boat_wifi_order.h voice_status_map_has.
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hasNodeMessages, resolveTargets, type VoiceNode } from '../src/node/target.js';

const V = (deviceId: string, nodeMessages: boolean, location: string): VoiceNode => ({ deviceId, nodeMessages, location });

test('TG1 target resolution = node_target.h', () => {
  const voices = [V('gw-gv-2622-0002', true, 'HELM'), V('GW-GV-2622-0003', true, 'SALOON'), V('gw-gv-2606-0005', false, 'HELM')];
  assert.deepEqual(resolveTargets('all', voices), ['gw-gv-2622-0002', 'GW-GV-2622-0003']);
  assert.deepEqual(resolveTargets('GW-GV-2622-0002', voices), ['gw-gv-2622-0002']);
  assert.deepEqual(resolveTargets('gw-gv-2622-0003', voices), ['GW-GV-2622-0003']);
  assert.deepEqual(resolveTargets('gw-gv-2606-0005', voices), [], 'an id without the feature names nobody');
  assert.deepEqual(resolveTargets('HELM', voices), ['gw-gv-2622-0002']);
  assert.deepEqual(resolveTargets('helm', voices), [], 'location is byte-equal');
  assert.deepEqual(resolveTargets('Owner cabin', voices), []);
  for (const [f, want] of [[{ node_messages: 0 }, false], [{}, false], [{ node_messages: '1' }, false], [{ node_messages: 2 }, true], [{ node_messages: 1 }, true], [{ node_messages: 1.5 }, false]] as const) {
    assert.equal(hasNodeMessages({ features: f }), want, JSON.stringify(f));
  }
  assert.equal(hasNodeMessages({}), false);
  assert.equal(hasNodeMessages(null), false);
});
