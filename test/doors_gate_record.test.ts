// The door table against the referee's classification rows, and ports of
// gate_test.dart, doors_voice_messages_test.dart, record_test.dart and the
// record cases of registrar_test.dart (same names, same assertions).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { DoorClass, classifyMqtt, classifyRest, isSelfNeed, needName } from '../src/signing/doors.js';
import { MAX_COUNTER, mqttUnsigned, signedWriteAuth } from '../src/signing/format.js';
import {
  KEY_KINDS,
  SignFacts,
  StatusObservation,
  ownBrokerStatus,
  signCopy,
  signingGate,
} from '../src/signing/gate.js';
import { HeldRecord, recordDroppedKid, recordKids } from '../src/signing/record.js';
import { type Json, loadVectors } from './helpers/vectors.js';

const v = loadVectors();

describe('classification vectors', () => {
  test('V9 classification: the door table agrees with every row', () => {
    const sites = new Set<number>();
    for (const r of v.classification.rows as Json[]) {
      sites.add(r.site);
      const why = JSON.stringify(r);
      if (r.transport === 'ble') {
        assert.equal(r.signed, false, why);
        continue;
      }
      const d = r.transport === 'rest' ? classifyRest(r.method, r.path) : classifyMqtt(r.topic, r.payload);
      assert.equal(d.door, r.fw_door, why);
      assert.equal(d.need === null ? null : needName(d.need), r.fw_need, why);
      // The referee's signed column decides, for every row alike.
      assert.equal(d.signed, r.signed, why);
      // R10: an anyone door is never signed.
      if (r.fw_need === 'anyone') assert.equal(r.signed, false, `an anyone door is never signed: ${why}`);
      assert.equal(d.udoor !== null, r.udoor, why);
    }
    assert.equal(sites.size, v.classification.sites);
  });

  test('V10 U-door marks: sail_inventory and set_channel only; motion_exposure_override never enveloped', () => {
    assert.equal(classifyMqtt('gw/v1/command/sail_inventory', '{"sails":[],"presets":[]}').udoor, 'sailInventory');
    assert.equal(classifyMqtt('gw/v1/galvanicvoice/gw-gv-2622-0001/cmd', '{"command":"set_channel"}').udoor, 'setChannel');
    const m = classifyMqtt('gw/v1/command/motion_exposure_override', '{"minutes":30}');
    assert.equal(m.signed, false);
    assert.equal(m.udoor, null);
  });
});

// ---- gate_test.dart ----

const EPOCH = '0f1e2d3c-4b5a-4968-8776-655443322110';

function status(o: { cpu?: string; epoch?: string | null; swv?: number | null; master?: boolean } = {}): Record<string, unknown> {
  const epoch = o.epoch === undefined ? EPOCH : o.epoch;
  const swv = o.swv === undefined ? 1 : o.swv;
  const features: Record<string, unknown> = {};
  if (swv !== null) features['signed_write_verify'] = swv;
  const s: Record<string, unknown> = {
    device_id: 'gw-gv-2622-0001',
    cpu_id: o.cpu ?? '0a1b2c3d',
    is_master: o.master ?? true,
  };
  if (epoch !== null) s['boot_epoch'] = epoch;
  s['features'] = features;
  return s;
}

function obs(
  s: Record<string, unknown>,
  o: { retained?: boolean; fromSession?: boolean; leaf?: string | null; gen?: number } = {},
): StatusObservation {
  return new StatusObservation({
    status: s,
    retained: o.retained ?? true,
    fromSession: o.fromSession ?? true,
    sessionBrokerCpu: o.leaf === undefined ? '0a1b2c3d' : o.leaf,
    connectGeneration: o.gen ?? 1,
  });
}

const reboot = classifyMqtt('gw/v1/galvanicvoice/gw-gv-2622-0001/cmd', '{"command":"reboot"}');
const sail = classifyMqtt('gw/v1/command/sail_inventory', '{"sails":[],"presets":[]}');
const setChannel = classifyMqtt('gw/v1/galvanicvoice/gw-gv-2622-0001/cmd', '{"command":"set_channel"}');

function gate(
  door: DoorClass,
  f: SignFacts | null,
  o: { reg?: boolean; onBoat?: boolean; listed?: boolean; target?: boolean; gen?: number; host?: boolean } = {},
) {
  return signingGate({
    door,
    keyRegistered: o.reg ?? true,
    target: f,
    connectGeneration: o.gen ?? 1,
    onHeldBoat: o.onBoat ?? true,
    kidListed: o.listed ?? true,
    targetListed: o.target ?? true,
    targetIsSessionHost: o.host ?? true,
  });
}

describe('SignFacts', () => {
  test('a retained /status with the feature opens G-status', () => {
    const f = SignFacts.fromObservation(obs(status(), { fromSession: false }));
    assert.equal(f.gStatus, true);
    assert.equal(f.bootEpoch, EPOCH);
  });

  test('no feature, feature 0, or no boot_epoch: G-status closed', () => {
    assert.equal(SignFacts.fromObservation(obs(status({ swv: null }))).gStatus, false);
    assert.equal(SignFacts.fromObservation(obs(status({ swv: 0 }))).gStatus, false);
    assert.equal(SignFacts.fromObservation(obs(status({ epoch: null }))).gStatus, false);
  });

  test('an own-broker retained /status sets uProof', () => {
    const f = SignFacts.fromObservation(obs(status({ cpu: '0A1B2C3D' })));
    assert.equal(f.uProofOn(1), true);
  });

  test("a satellite's retained /status (cpu_id differs from the leaf) gives G-status without uProof", () => {
    const f = SignFacts.fromObservation(obs(status({ cpu: 'ffff0000' })));
    assert.equal(f.gStatus, true);
    assert.equal(f.uProofOn(1), false);
  });

  test('a live /status sets uProof over WSS (no leaf)', () => {
    const f = SignFacts.fromObservation(obs(status(), { retained: false, leaf: null }));
    assert.equal(f.uProofOn(1), true);
    assert.equal(SignFacts.fromObservation(obs(status(), { retained: true, leaf: null })).uProofOn(1), false);
  });

  test('a reconnect voids uProof', () => {
    const f = SignFacts.fromObservation(obs(status(), { gen: 1 }));
    assert.equal(f.uProofOn(2), false);
  });

  test('a fan-out event never sets uProof, live or retained', () => {
    assert.equal(SignFacts.fromObservation(obs(status(), { fromSession: false, retained: false })).uProofOn(1), false);
    assert.equal(SignFacts.fromObservation(obs(status(), { fromSession: false })).uProofOn(1), false);
  });

  test('a later observation without a proof keeps it only while the facts are unchanged', () => {
    const f = SignFacts.fromObservation(obs(status()));
    assert.equal(f.observe(obs(status(), { fromSession: false })).uProofOn(1), true);
    assert.equal(
      f.observe(obs(status({ epoch: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5e' }), { fromSession: false })).uProofOn(1),
      false,
    );
  });

  test('ownBrokerStatus', () => {
    assert.equal(ownBrokerStatus(status(), '0a1b2c3d'), true);
    assert.equal(ownBrokerStatus(status(), null), false);
    assert.equal(ownBrokerStatus({ device_id: 'x' }, '0a1b2c3d'), false);
  });
});

describe('Gate', () => {
  const good = SignFacts.fromObservation(obs(status()));

  test("signs a listed member's write toward a Voice with the feature", () => {
    assert.equal(gate(reboot, good).sign, true);
  });

  test('no signing while unregistered, off the session boat, with an unlisted kid or target', () => {
    assert.equal(gate(reboot, good, { reg: false }).sign, false);
    assert.equal(gate(reboot, good, { onBoat: false }).sign, false);
    assert.equal(gate(reboot, good, { listed: false }).sign, false); // a walk-on captain
    assert.equal(gate(reboot, good, { target: false }).sign, false);
  });

  test("a target without facts, or a 4a Voice (no feature), gets today's bytes", () => {
    assert.equal(gate(reboot, null).sign, false);
    const fourA = SignFacts.fromObservation(obs(status({ swv: null })));
    assert.equal(gate(reboot, fourA).sign, false);
  });

  test("a listed member captain signs captain doors (the gate looks only at kid listing)", () => {
    const assign = classifyMqtt('gw/v1/commissioning/assign_crew', '{"mac":"AA"}');
    assert.equal(gate(assign, good).sign, true);
  });

  test('safety rows and motion_exposure_override are never enveloped', () => {
    for (const t of [
      'gw/v1/galvanicvoice/local/anchor/command',
      'gw/v1/gw-gv-2622-0001/alerts/app_ack',
      'gw/v1/galvanicvoice/gw-gv-2622-0001/time/set',
      'gw/v1/zonewalk/walk',
      'gw/v1/command/motion_exposure_override',
    ]) {
      assert.equal(gate(classifyMqtt(t, '{}'), good).sign, false, t);
    }
  });

  test("config/fleet is the owner's door; unmarked, only on an enforced boat, as shadow.cpp classify_mqtt", () => {
    const t = 'gw/v1/config/fleet';
    const push = classifyMqtt(t, '{"app_push":true,"fleet":[]}');
    assert.equal(push.door, 'config/fleet');
    assert.equal(push.onlyWhenEnforced, false);
    assert.equal(gate(push, good).sign, true);
    for (const p of ['{"version":0,"devices":[]}', '{"app_push":false}', '{"app_push":"true"}', '{}', 'x', null]) {
      const d = classifyMqtt(t, p);
      assert.equal(d.door, 'config/fleet', String(p));
      assert.equal(d.need, 'owner', String(p));
      assert.equal(d.onlyWhenEnforced, true, String(p));
      assert.equal(gate(d, good).sign, true, String(p));
    }
  });

  test("watch_schedule: the app Stop is the captain's door only on an enforced boat; reassert and schedules none", () => {
    const t = 'gw/v1/crew/watch_schedule';
    const stop = classifyMqtt(t, '{"generated_blocks":[],"start_time":1,"timestamp":1}');
    assert.equal(stop.door, 'crew/watch_schedule:watch_stopped');
    assert.equal(stop.need, 'captain');
    assert.equal(stop.onlyWhenEnforced, true);
    assert.equal(stop.signed, true);
    const member = classifyMqtt(t, '{"watch_stopped":true}');
    assert.equal(member.door, 'crew/watch_schedule:watch_stopped');
    assert.equal(member.onlyWhenEnforced, false);
    for (const p of [
      '{"generated_blocks":[],"reassert":true}',
      '{"generated_blocks":[{"crew_id":"a"}]}',
      '{"schedule":[]}',
      'x',
      null,
    ]) {
      assert.equal(classifyMqtt(t, p).door, null, String(p));
    }
  });

  test("REST install doors are anyone's, never signed (R10)", () => {
    for (const path of ['/api/v1/ota/install', '/api/v1/ota/install-channel']) {
      const d = classifyRest('POST', path);
      assert.equal(d.need, 'anyone', path);
      assert.equal(d.signed, false, path);
    }
  });

  test('publish_status stays unsigned (Q3 relies on it)', () => {
    const d = classifyMqtt('gw/v1/galvanicvoice/gw-gv-2622-0001/cmd', '{"command":"publish_status"}');
    assert.equal(gate(d, good).sign, false);
  });
});

describe('Gate: transient or permanent (design A1)', () => {
  const good = SignFacts.fromObservation(obs(status()));

  test('no facts, no boot_epoch, no U-proof, the session boat not known yet: transient', () => {
    assert.equal(gate(reboot, null).transient, true);
    assert.equal(gate(reboot, SignFacts.fromObservation(obs(status({ epoch: null })))).transient, true);
    const f = SignFacts.fromObservation(obs(status({ cpu: 'ffff0000' })));
    assert.equal(gate(setChannel, f).transient, true);
    const unknownBoat = signingGate({
      door: reboot,
      keyRegistered: true,
      target: good,
      connectGeneration: 1,
      onHeldBoat: false,
      onHeldBoatTransient: true,
      kidListed: true,
      targetListed: true,
    });
    assert.equal(unknownBoat.transient, true);
  });

  test('unregistered, another boat, an unlisted kid or target, a satellite sail host: permanent', () => {
    assert.equal(gate(reboot, good, { reg: false }).permanent, true);
    assert.equal(gate(reboot, good, { onBoat: false }).permanent, true);
    assert.equal(gate(reboot, good, { listed: false }).permanent, true);
    assert.equal(gate(reboot, good, { target: false }).permanent, true);
    const sat = SignFacts.fromObservation(obs(status({ master: false })));
    assert.equal(gate(sail, sat).permanent, true);
  });

  test('a target that does not verify is told apart, whatever else fails', () => {
    const old = SignFacts.fromObservation(obs(status({ swv: null })));
    assert.equal(gate(reboot, old).targetDoesNotVerify, true);
    assert.equal(gate(reboot, old, { reg: false, listed: false }).targetDoesNotVerify, true);
    assert.equal(gate(reboot, good).targetDoesNotVerify, false);
    assert.equal(gate(reboot, null).targetDoesNotVerify, false);
  });

  test('a signed verdict is neither', () => {
    const verdict = gate(reboot, good);
    assert.equal(verdict.sign, true);
    assert.equal(verdict.transient, false);
    assert.equal(verdict.permanent, false);
  });
});

describe('UDoor', () => {
  const own = SignFacts.fromObservation(obs(status()));

  test('own-broker proof opens the U-door', () => {
    assert.equal(gate(sail, own).sign, true);
    assert.equal(gate(setChannel, own).sign, true);
  });

  test('a retained /status whose cpu_id differs from the leaf CN does not', () => {
    const f = SignFacts.fromObservation(obs(status({ cpu: 'ffff0000' })));
    const verdict = gate(setChannel, f);
    assert.equal(verdict.sign, false);
    assert.equal(verdict.uProofMissing, true);
  });

  test('a live proof opens it over WSS', () => {
    const f = SignFacts.fromObservation(obs(status(), { retained: false, leaf: null }));
    assert.equal(gate(sail, f).sign, true);
  });

  test('the proof is void after a reconnect', () => {
    assert.equal(gate(sail, own, { gen: 2 }).sign, false);
  });

  test('sail_inventory toward a host that is not master, or not the session host, is unsigned', () => {
    const sat = SignFacts.fromObservation(obs(status({ master: false })));
    assert.equal(gate(sail, sat).sign, false);
    assert.equal(gate(sail, sat).uProofMissing, false);
    assert.equal(gate(sail, own, { host: false }).sign, false);
  });

  test('over the relay, the first U-door write goes unsigned and asks for publish_status', () => {
    const retainedOnly = SignFacts.fromObservation(obs(status(), { retained: true, leaf: null }));
    const verdict = gate(setChannel, retainedOnly);
    assert.equal(verdict.sign, false);
    assert.equal(verdict.uProofMissing, true);
    const after = retainedOnly.observe(obs(status(), { retained: false, leaf: null }));
    assert.equal(gate(setChannel, after).sign, true);
  });

  test('an unsigned outer set_channel carries unsigned copies; a copy needs its own G-status', () => {
    const copyOk = SignFacts.fromObservation(obs(status({ cpu: 'ffff0000' }), { fromSession: false }));
    assert.equal(signCopy({ outerSigned: false, copyTarget: copyOk }), false);
    assert.equal(signCopy({ outerSigned: true, copyTarget: copyOk }), true);
    assert.equal(signCopy({ outerSigned: true, copyTarget: SignFacts.fromObservation(obs(status({ swv: null }))) }), false);
    assert.equal(signCopy({ outerSigned: true, copyTarget: null }), false);
  });
});

describe('Format', () => {
  const auth = signedWriteAuth({ target: 'gw-gv-2622-0001', boat: 'b', kid: 'k', counter: 1, epoch: 'e' });

  test('a non-object body, or one carrying gw_auth or sig, is refused', () => {
    for (const b of ['[]', '"x"', '42', 'null', '{"gw_auth":{}}', '{"a":1,"sig":"x"}', '{ }', '{"a":1} ', 'not json']) {
      assert.equal(mqttUnsigned({ topic: 't', body: b, auth }), null, b);
    }
  });

  test('the counter range of S2.6', () => {
    const base = { target: 't', boat: 'b', kid: 'k', epoch: 'e' };
    assert.throws(() => signedWriteAuth({ ...base, counter: 0 }), RangeError);
    assert.throws(() => signedWriteAuth({ ...base, counter: MAX_COUNTER + 1 }), RangeError);
    assert.equal(signedWriteAuth({ ...base, counter: MAX_COUNTER }).counter, MAX_COUNTER);
  });
});

describe('ota/command door: the top-level action the network service reads (shadow.cpp ota_command_action, R10)', () => {
  const t = 'galvanicvoice/gw-gv-2622-0001/ota/command';
  const door = (payload: string) => classifyMqtt(t, payload);

  test('a flat install is an anyone door, never signed; a status is not a door', () => {
    const d = door('{"action":"install","url":"https://u"}');
    assert.equal(d.door, 'ota/command:install');
    assert.equal(d.need, 'anyone');
    assert.equal(d.signed, false);
    assert.equal(door('{"action":"status"}').door, null);
  });

  test('only the top-level member of a payload that parses counts', () => {
    assert.equal(door('{"x":{"action":"install"}}').door, null);
    assert.equal(door('{"action" \t:  "install"').door, null);
    assert.equal(door('{"action":"status"}\n{"action":"install"}').door, null);
    assert.equal(door('{"action":install}').door, null);
    assert.equal(door('{"action":"INSTALL"}').door, null);
    assert.equal(door('').door, null);
  });

  test('cmd install_update is an anyone door, never signed (R10)', () => {
    const d = classifyMqtt('gw/v1/galvanicvoice/gw-gv-2622-0001/cmd', '{"command":"install_update"}');
    assert.equal(d.door, 'cmd:install_update');
    assert.equal(d.need, 'anyone');
    assert.equal(d.signed, false);
  });
});

describe('Gate: keyKind (design B3)', () => {
  const take = classifyMqtt(
    'gw/v1/galvanicvoice/gw-gv-2622-0001/settings/captain/set',
    '{"op":"take","captain_uid":"u-1","by_uid":"u-1","req_id":"r"}',
  );
  const assign = classifyMqtt('gw/v1/commissioning/assign_crew', '{"mac":"AA:BB:CC:DD:EE:01","crew_id":"c-7"}');
  const keys = (crewKeys: number) => new SignFacts({ bootEpoch: EPOCH, signedWriteVerify: 1, crewKeys, isMaster: true });

  test('crew_keys is read from /status features, 0 when absent', () => {
    const s = status();
    s['features'] = { signed_write_verify: 1, crew_keys: 1 };
    assert.equal(SignFacts.fromObservation(obs(s)).crewKeys, 1);
    assert.equal(SignFacts.fromObservation(obs(status())).crewKeys, 0);
  });

  test('the self doors are signed doors', () => {
    assert.equal(take.need, 'self');
    assert.equal(take.signed, true);
    assert.equal(assign.need, 'selfOrCaptain');
    assert.equal(assign.signed, true);
    assert.equal(isSelfNeed(assign.need), true);
    assert.equal(isSelfNeed(reboot.need), false);
  });

  test('attested: neither the kid nor the target need be listed', () => {
    const verdict = signingGate({
      door: take,
      keyRegistered: true,
      target: keys(1),
      connectGeneration: 1,
      onHeldBoat: true,
      kidListed: false,
      targetListed: false,
      keyKind: 'attested',
    });
    assert.equal(verdict.sign, true);
  });

  test('crew-local: no registration, no listing', () => {
    const verdict = signingGate({
      door: assign,
      keyRegistered: false,
      target: keys(1),
      connectGeneration: 1,
      onHeldBoat: true,
      kidListed: false,
      targetListed: false,
      keyKind: 'crewLocal',
    });
    assert.equal(verdict.sign, true);
  });

  test('attested or crew-local toward a Voice without crew_keys: not signed, permanent', () => {
    for (const k of ['attested', 'crewLocal'] as const) {
      const verdict = signingGate({
        door: assign,
        keyRegistered: true,
        target: keys(0),
        connectGeneration: 1,
        onHeldBoat: true,
        kidListed: false,
        targetListed: false,
        keyKind: k,
      });
      assert.equal(verdict.sign, false, k);
      assert.equal(verdict.permanent, true, k);
    }
  });

  test('listed keeps its rules: an unlisted kid is not signed', () => {
    const verdict = signingGate({
      door: assign,
      keyRegistered: true,
      target: keys(1),
      connectGeneration: 1,
      onHeldBoat: true,
      kidListed: false,
      targetListed: true,
    });
    assert.equal(verdict.sign, false);
  });

  test('the session boat not known yet stays transient for every kind', () => {
    for (const k of KEY_KINDS) {
      const verdict = signingGate({
        door: assign,
        keyRegistered: true,
        target: keys(1),
        connectGeneration: 1,
        onHeldBoat: false,
        onHeldBoatTransient: true,
        kidListed: false,
        targetListed: false,
        keyKind: k,
      });
      assert.equal(verdict.transient, true, k);
    }
  });
});

// ---- doors_voice_messages_test.dart ----

describe('voice_messages/set', () => {
  const SET = 'gw/v1/galvanicvoice/gw-gv-2622-0001/voice_messages/set';
  const BODY = '{"rid":"r1","sent_ms":1,"set":[{"scope":"block","name":"weather","state":"off"}]}';

  test('voice_messages/set is the owner-or-captain door, signed', () => {
    const d = classifyMqtt(SET, BODY);
    assert.equal(d.door, 'voice_messages/set');
    assert.equal(d.need, 'ownerOrCaptain');
    assert.equal(d.signed, true);
    assert.equal(d.onlyWhenEnforced, false);
    assert.equal(d.udoor, null);
  });

  test('the payload does not change the door', () => {
    assert.equal(classifyMqtt(SET, null).door, 'voice_messages/set');
    assert.equal(classifyMqtt(SET, 'not json').need, 'ownerOrCaptain');
  });

  test('the readback and the reply are not doors', () => {
    assert.equal(classifyMqtt('gw/v1/galvanicvoice/gw-gv-2622-0001/voice_messages', '{}').door, null);
    assert.equal(classifyMqtt('gw/v1/galvanicvoice/gw-gv-2622-0001/voice_messages/resp', '{}').door, null);
  });
});

// ---- record_test.dart ----

function record(o: { enforcement?: unknown; omit?: boolean } = {}): string {
  const r: Record<string, unknown> = {
    boat_uuid: '6b7f2d4e-1c3a-4e5f-9a8b-7c6d5e4f3a2b',
    devices: [{ serial: 'GW-GV-2622-0001' }],
    members: [{ user_uuid: 'u', role: 'owner', keys: [{ kid: 'k1' }] }],
    owner_writes_need_signature: false,
  };
  if (!o.omit) r['enforcement'] = o.enforcement ?? null;
  return JSON.stringify(r);
}

describe('HeldRecord', () => {
  test('"on" is enforced', () => {
    const r = HeldRecord.parse(record({ enforcement: 'on' }))!;
    assert.equal(r.enforcement, 'on');
    assert.equal(r.enforced, true);
  });

  test('"off", "announced", a missing member or a non-string is not enforced', () => {
    for (const e of ['off', 'announced', 7, null]) {
      assert.equal(HeldRecord.parse(record({ enforcement: e }))!.enforced, false, String(e));
    }
    assert.equal(HeldRecord.parse(record({ omit: true }))!.enforced, false);
  });

  test('the rest of the parse is unchanged', () => {
    const r = HeldRecord.parse(record({ enforcement: 'on' }))!;
    assert.deepEqual([...r.kids], ['k1']);
    assert.equal(r.listsDevice('gw-gv-2622-0001'), true);
    assert.equal(HeldRecord.parse('{"boat_uuid":"x"}'), null);
  });

  test('design B3: owner kids and the issuer kid', () => {
    const j = JSON.parse(record({ enforcement: 'off' }));
    j.issuer_kid = 'iss';
    j.members.push({ user_uuid: 'c', role: 'crew', keys: [{ kid: 'k2' }] });
    const r = HeldRecord.parse(JSON.stringify(j))!;
    assert.deepEqual(new Set(r.kids), new Set(['k1', 'k2']));
    assert.deepEqual(new Set(r.ownerKids), new Set(['k1']));
    assert.equal(r.issuerKid, 'iss');
    assert.equal(HeldRecord.parse(record())!.issuerKid, '');
  });
});

// ---- registrar_test.dart:215, :223 ----

describe('record trigger', () => {
  test('record trigger: only a record that stops listing a kid the previous one listed', () => {
    assert.equal(recordDroppedKid({ before: new Set(['a', 'k']), after: new Set(['a']), kid: 'k' }), true);
    assert.equal(recordDroppedKid({ before: new Set(['a']), after: new Set(['a']), kid: 'k' }), false); // not yet listed
    assert.equal(recordDroppedKid({ before: new Set(['a', 'k']), after: new Set(['a', 'k']), kid: 'k' }), false);
    assert.equal(recordDroppedKid({ before: null, after: new Set(['a']), kid: 'k' }), false);
    assert.equal(recordDroppedKid({ before: new Set(['k']), after: null, kid: 'k' }), false);
  });

  test('recordKids and HeldRecord read the record fields (serialise.ts:16-46)', () => {
    const rec =
      '{"v":1,"counter":3,"boat_uuid":"7b0e2a4c-1d3f-4a5b-9c8d-0e1f2a3b4c5d",' +
      '"issuer_kid":"x","issuer_cert":"y",' +
      '"devices":[{"serial":"gw-gv-2622-0001","cn":"galvanicvoice-0a1b2c3d","binding":"verified"}],' +
      '"members":[{"user_uuid":"u1","role":"owner","remote_access":true,' +
      '"keys":[{"kid":"k1","pub":"p","label":"l"},{"kid":"k2","pub":"p","label":"l"}]},' +
      '{"user_uuid":"u2","role":"crew","remote_access":false,"keys":[]}],' +
      '"owner_writes_need_signature":false,"enforcement":"off","sig":"s"}';
    assert.deepEqual(new Set(recordKids(rec)), new Set(['k1', 'k2']));
    const h = HeldRecord.parse(rec)!;
    assert.equal(h.boatUuid, '7b0e2a4c-1d3f-4a5b-9c8d-0e1f2a3b4c5d');
    assert.equal(h.listsDevice('GV-2622-0001'), true);
    assert.equal(h.listsDevice('gw-gv-2622-0002'), false);
    assert.equal(recordKids(null), null);
    assert.equal(recordKids('not json'), null);
    assert.equal(recordKids('{"boat_uuid":"b"}'), null);
  });
});
