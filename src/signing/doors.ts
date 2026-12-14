// Doc 3321 Q3, Q8: the door table. Which writes are signed and which are
// U-doors. Port of galvanic/packages/gw_signed_write/lib/src/doors.dart, line
// for line. It mirrors the firmware's classifier (galvanicvoice-firmware
// lib/authz/shadow.cpp `classify_mqtt`, `classify_rest`) and is checked row by
// row against the referee's classification vectors
// (test/fixtures/signed_write_vectors.json).
//
// A door is signed when its need is owner, captain, owner_or_captain,
// owner_under_flag, owner_always, or one of the step-5b self doors (self,
// self_or_captain). Never signed at step 5 (S2.6): the anchor safety actions,
// app_ack, time/set, the zone-walk Last Will, motion_exposure_override,
// deliverBoatRecord and Bluetooth; none of them is a door here.
//
// Author: Piero Zucchelli

/** The firmware's Need (include/galvanicvoice/authz/shadow.h `Need`), with the step-5b self doors appended. */
export type Need =
  | 'owner'
  | 'captain'
  | 'ownerOrCaptain'
  | 'ownerUnderFlag'
  | 'ownerAlways'
  | 'crew'
  | 'anyone'
  | 'refusedWhileHeld'
  /** The door's subject only (settings/captain/set take, subject captain_uid). */
  | 'self'
  /** The subject, or the captain's door (an owner, the hat wearer). */
  | 'selfOrCaptain';

export const NEEDS: readonly Need[] = [
  'owner',
  'captain',
  'ownerOrCaptain',
  'ownerUnderFlag',
  'ownerAlways',
  'crew',
  'anyone',
  'refusedWhileHeld',
  'self',
  'selfOrCaptain',
];

const NEED_NAMES: Record<Need, string> = {
  owner: 'owner',
  captain: 'captain',
  ownerOrCaptain: 'owner_or_captain',
  ownerUnderFlag: 'owner_under_flag',
  ownerAlways: 'owner_always',
  crew: 'crew',
  anyone: 'anyone',
  refusedWhileHeld: 'refused_while_held',
  self: 'self',
  selfOrCaptain: 'self_or_captain',
};

/** The Need's snake-case name, as the vectors write it. */
export function needName(n: Need): string {
  return NEED_NAMES[n];
}

const SIGNED_NEEDS: ReadonlySet<Need> = new Set<Need>([
  'owner',
  'captain',
  'ownerOrCaptain',
  'ownerUnderFlag',
  'ownerAlways',
  'self',
  'selfOrCaptain',
]);

/** The step-5b self doors (design B3): the signer may use the subject's crew-local key on them. */
export function isSelfNeed(n: Need | null): boolean {
  return n === 'self' || n === 'selfOrCaptain';
}

/**
 * The two doors older firmware does not tolerate (Q3): sailInventory
 * (gw/v1/command/sail_inventory) and setChannel (cmd set_channel).
 */
export type UDoor = 'sailInventory' | 'setChannel';

export class DoorClass {
  /** The firmware's door name, null for a write that is not a door. */
  readonly door: string | null;
  /** The door's need; crew for a /cmd crew verb, null for a non-door. */
  readonly need: Need | null;
  readonly udoor: UDoor | null;
  /**
   * The firmware's Door::door_only_when_enforced (shadow.cpp `classify_mqtt`):
   * judged only on an enforced boat, acted on unsigned elsewhere as before.
   */
  readonly onlyWhenEnforced: boolean;

  constructor(o: { door?: string | null; need?: Need | null; udoor?: UDoor | null; onlyWhenEnforced?: boolean } = {}) {
    this.door = o.door ?? null;
    this.need = o.need ?? null;
    this.udoor = o.udoor ?? null;
    this.onlyWhenEnforced = o.onlyWhenEnforced ?? false;
  }

  static readonly none = new DoorClass();

  get signed(): boolean {
    return this.door !== null && this.need !== null && SIGNED_NEEDS.has(this.need);
  }
}

function object(payload: string | null | undefined): Record<string, unknown> | null {
  if (payload === null || payload === undefined) return null;
  try {
    const j: unknown = JSON.parse(payload);
    return j !== null && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function own(j: Record<string, unknown> | null, key: string): unknown {
  return j !== null && Object.prototype.hasOwnProperty.call(j, key) ? j[key] : undefined;
}

function topString(j: Record<string, unknown> | null, key: string): string | null {
  const v = own(j, key);
  return typeof v === 'string' ? v : null;
}

// identify (issue #1363, "Find me") is crew, as the relay agent's push of it.
const CREW_VERBS = new Set([
  'check_update', 'publish_status', 'publish_topology', 'reconnect_mqtt',
  'wifi_scan', 'wifi_list_saved', 'test_alert', 'identify',
]);
const OWNER_VERBS = new Set([
  'set_boat', 'update_boat', 'release_claim', 'leave_boat', 'reboot', 'wifi_change',
  'wifi_switch', 'wifi_forget', 'wifi_forget_ssid', 'wifi_ap_mode', 'set_channel',
  'wifi_change_boat', 'wifi_seal_boat_network', 'wifi_ap_password_key', 'wifi_ap_password_change',
]);

// shadow.cpp `cmd_door`.
function cmd(payload: string | null | undefined): DoorClass {
  const j = object(payload);
  const verb = topString(j, 'command') ?? topString(j, 'action') ?? '';
  if (CREW_VERBS.has(verb)) return new DoorClass({ need: 'crew' });
  if (verb === 'factory_reset') return new DoorClass({ door: 'cmd:factory_reset', need: 'ownerAlways' });
  // Piero's ruling R10: anyone may trigger the install of a signed bundle; never signed.
  if (verb === 'install_update') return new DoorClass({ door: 'cmd:install_update', need: 'anyone' });
  // R4: owner or captain.
  if (verb === 'set_volume') return new DoorClass({ door: 'cmd:set_volume', need: 'ownerOrCaptain' });
  if (verb === 'set_channel') return new DoorClass({ door: 'cmd:set_channel', need: 'owner', udoor: 'setChannel' });
  if (OWNER_VERBS.has(verb)) return new DoorClass({ door: `cmd:${verb}`, need: 'owner' });
  return new DoorClass({ door: 'cmd:unlisted', need: 'owner' });
}

/** The door of an MQTT write of payload on topic. */
export function classifyMqtt(topic: string, payload: string | null | undefined): DoorClass {
  const p = topic.split('/');
  // galvanicvoice/<id>/ota/command (Appendix A.2): "install" is a door
  // (anyone, R10), "status" a read.
  if (p.length === 4 && p[0] === 'galvanicvoice' && p[2] === 'ota' && p[3] === 'command') {
    return topString(object(payload), 'action') === 'install'
      ? new DoorClass({ door: 'ota/command:install', need: 'anyone' })
      : DoorClass.none;
  }
  if (p.length >= 5 && p[0] === 'gw' && p[1] === 'v1' && p[2] === 'galvanicvoice') {
    if (p.length === 5 && p[3] === 'local' && p[4] === 'depth_mode') {
      // 14 Nov ruling: depth announcements, captain.
      return new DoorClass({ door: 'local/depth_mode', need: 'captain' });
    }
    if (p.length === 5 && p[4] === 'cmd') return cmd(payload);
    if (p.length === 6 && p[4] === 'config' && p[5] === 'set') {
      return new DoorClass({ door: 'config/set', need: 'ownerOrCaptain' });
    }
    if (p.length === 6 && p[4] === 'voice_messages' && p[5] === 'set') {
      // Doc 2814a §3.2: the Voice-messages switches, owner or captain.
      return new DoorClass({ door: 'voice_messages/set', need: 'ownerOrCaptain' });
    }
    if (p.length === 6 && p[4] === 'param' && p[5] === 'set') {
      return new DoorClass({ door: 'param/set', need: 'ownerOrCaptain' });
    }
    if (p.length === 7 && p[4] === 'settings' && p[5] === 'captain' && p[6] === 'set') {
      return topString(object(payload), 'op') === 'take'
        ? // Step 5b R1: take is the taker's own (subject captain_uid).
          new DoorClass({ door: 'settings/captain/set:take', need: 'self' })
        : new DoorClass({ door: 'settings/captain/set', need: 'owner' });
    }
    if (p.length === 6 && p[4] === 'bracelet' && p[5] === 'register') {
      return new DoorClass({ door: 'bracelet/register', need: 'captain' });
    }
    if (p.length === 6 && p[4] === 'bracelet' && p[5] === 'unregister') {
      return new DoorClass({ door: 'bracelet/unregister', need: 'ownerOrCaptain' });
    }
    if (p.length === 6 && p[4] === 'voice' && (p[5] === 'register' || p[5] === 'unregister')) {
      return new DoorClass({ door: `voice/${p[5]}`, need: 'owner' });
    }
    return DoorClass.none;
  }
  if (topic === 'gw/v1/config/fleet') {
    // The owner's door whatever the list carries; an unmarked list is a door
    // only on an enforced boat (shadow.cpp `fleet_list_app_push`).
    return new DoorClass({
      door: 'config/fleet',
      need: 'owner',
      onlyWhenEnforced: own(object(payload), 'app_push') !== true,
    });
  }
  if (p.length === 5 && p[0] === 'gw' && p[1] === 'v1' && p[2] === 'bracelet' && p[4] === 'command') {
    return topString(object(payload), 'type') === 'UNPAIR'
      ? new DoorClass({ door: 'bracelet/command:UNPAIR', need: 'ownerOrCaptain' })
      : DoorClass.none;
  }
  if (topic.startsWith('gw/v1/commissioning/') && p.length === 4) {
    const a = p[3];
    // Step 5b R2: oneself, or the captain for anyone else.
    if (a === 'assign_crew' || a === 'release_crew') {
      return new DoorClass({ door: `commissioning/${a}`, need: 'selfOrCaptain' });
    }
    if (a === 'pair' || a === 'confirm' || a === 'rename') {
      return new DoorClass({ door: `commissioning/${a}`, need: 'captain' });
    }
    if (a === 'unpair') return new DoorClass({ door: 'commissioning/unpair', need: 'ownerOrCaptain' });
    return DoorClass.none;
  }
  if (topic === 'gw/v1/crew/remove') return new DoorClass({ door: 'crew/remove', need: 'captain' });
  if (p.length === 6 && p[0] === 'gw' && p[1] === 'v1' && p[2] === 'crew' && p[4] === 'pulse_proposal' && p[5] === 'confirm') {
    // Step 5b R2: the crew member's own Confirm.
    return new DoorClass({ door: 'crew/pulse_proposal/confirm', need: 'selfOrCaptain' });
  }
  if (topic === 'gw/v1/crew/watch_schedule') {
    // A watch_stopped member is the captain's door; the app's Stop
    // (generated_blocks there and holding no block) is the captain's door only
    // on an enforced boat; a Voice's re-assertion and the schedule fields are none.
    const j = object(payload);
    if (j === null) return DoorClass.none;
    if (Object.prototype.hasOwnProperty.call(j, 'watch_stopped')) {
      return new DoorClass({ door: 'crew/watch_schedule:watch_stopped', need: 'captain' });
    }
    const blocks = own(j, 'generated_blocks');
    const isMap = (b: unknown): boolean => b !== null && typeof b === 'object' && !Array.isArray(b);
    if (Array.isArray(blocks) && !blocks.some(isMap) && own(j, 'reassert') !== true) {
      return new DoorClass({ door: 'crew/watch_schedule:watch_stopped', need: 'captain', onlyWhenEnforced: true });
    }
    return DoorClass.none;
  }
  if (topic === 'gw/v1/command/sail_inventory') {
    // 14 Nov ruling: owner; a U-door (Q3).
    return new DoorClass({ door: 'command/sail_inventory', need: 'owner', udoor: 'sailInventory' });
  }
  if (topic === 'gw/v1/command/instrument_forget') {
    // 14 Nov ruling: owner only (§3.4).
    return new DoorClass({ door: 'command/instrument_forget', need: 'owner' });
  }
  return DoorClass.none;
}

/** The door of a REST write (shadow.cpp `classify_rest`). */
export function classifyRest(method: string, path: string): DoorClass {
  const m = method.toUpperCase();
  if (m === 'GET') return DoorClass.none;
  const exact = (mm: string, pp: string): boolean => m === mm && path === pp;
  const under = (mm: string, prefix: string): boolean =>
    m === mm && path.startsWith(prefix) && path.length > prefix.length;
  // Piero's ruling R10: anyone may install a signed bundle; never signed.
  if (exact('POST', '/api/v1/ota/install')) return new DoorClass({ door: 'POST /api/v1/ota/install', need: 'anyone' });
  if (exact('POST', '/api/v1/ota/install-channel')) {
    return new DoorClass({ door: 'POST /api/v1/ota/install-channel', need: 'anyone' });
  }
  if (exact('POST', '/api/v1/reboot')) return new DoorClass({ door: 'POST /api/v1/reboot', need: 'owner' });
  if (exact('POST', '/api/v1/wifi')) return new DoorClass({ door: 'POST /api/v1/wifi', need: 'owner' });
  if (exact('POST', '/api/v1/time/phone_zone')) {
    return new DoorClass({ door: 'POST /api/v1/time/phone_zone', need: 'crew' });
  }
  if (exact('POST', '/api/v1/maintenance/items')) {
    // R3: items are the owner's or the captain's.
    return new DoorClass({ door: 'POST /api/v1/maintenance/items', need: 'ownerOrCaptain' });
  }
  if (under('PUT', '/api/v1/maintenance/items/')) {
    return new DoorClass({ door: 'PUT /api/v1/maintenance/items/{id}', need: 'ownerOrCaptain' });
  }
  if (under('DELETE', '/api/v1/maintenance/items/')) {
    return new DoorClass({ door: 'DELETE /api/v1/maintenance/items/{id}', need: 'ownerOrCaptain' });
  }
  if (exact('POST', '/api/v1/maintenance/events')) {
    return new DoorClass({ door: 'POST /api/v1/maintenance/events', need: 'crew' });
  }
  if (under('PUT', '/api/v1/maintenance/events/')) {
    // R3: the author (author_pub) or the captain.
    return new DoorClass({ door: 'PUT /api/v1/maintenance/events/{id}', need: 'selfOrCaptain' });
  }
  if (under('DELETE', '/api/v1/maintenance/events/')) {
    return new DoorClass({ door: 'DELETE /api/v1/maintenance/events/{id}', need: 'selfOrCaptain' });
  }
  if (exact('POST', '/api/v1/log-notes')) return new DoorClass({ door: 'POST /api/v1/log-notes', need: 'crew' });
  if (under('PUT', '/api/v1/log-notes/')) {
    // Step 5b: the author's author_pub, or the captain.
    return new DoorClass({ door: 'PUT /api/v1/log-notes/{id}', need: 'selfOrCaptain' });
  }
  if (under('DELETE', '/api/v1/log-notes/')) {
    return new DoorClass({ door: 'DELETE /api/v1/log-notes/{id}', need: 'selfOrCaptain' });
  }
  if (m === 'PUT' && path.startsWith('/api/v1/anchor-sessions/') && path.endsWith('/fuel')) {
    return new DoorClass({ door: 'PUT /api/v1/anchor-sessions/{id}/fuel', need: 'crew' });
  }
  return DoorClass.none;
}
