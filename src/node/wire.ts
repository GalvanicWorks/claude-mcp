// Doc 0132 §5.2: the node message library's topics and bodies, as the
// firmware's include/galvanicvoice/node/node_wire.h (5088de177 + W3 F4)
// builds and reads them. Bodies carry strings and integers only. Reason words
// are passed through verbatim: a word the firmware adds reaches the user
// unchanged.
//
// Author: Piero Zucchelli

export const LIBRARY_TOPIC = 'gw/v1/node/library';
export const STORAGE_TOPIC = 'gw/v1/boat/node_storage';
/** Every Voice's reply topic, for a session's filters. */
export const RESP_FILTER = 'gw/v1/galvanicvoice/+/node/resp';

const node = (deviceId: string, leaf: string): string => `gw/v1/galvanicvoice/${deviceId}/node/${leaf}`;
export const defineTopic = (m: string): string => node(m, 'define');
export const speakTopic = (m: string): string => node(m, 'speak');
export const deleteTopic = (m: string): string => node(m, 'delete');
export const respTopic = (m: string): string => node(m, 'resp');
export const audioTopic = (m: string, sha: string): string => `${node(m, 'audio')}/${sha}`;

export interface DefineFields {
  rid: string;
  id: string;
  lang: string;
  text: string;
  severity?: string;
  target?: string;
  expires_ms?: number;
  audio_sha256: string;
  audio_bytes: number;
}

/** Members in the Doc §5.2 order; absent optional members are not written. */
export function defineBody(d: DefineFields): string {
  const o: Record<string, unknown> = { rid: d.rid, id: d.id, lang: d.lang, text: d.text };
  if (d.severity !== undefined) o['severity'] = d.severity;
  if (d.target !== undefined) o['target'] = d.target;
  if (d.expires_ms !== undefined) o['expires_ms'] = d.expires_ms;
  o['audio_sha256'] = d.audio_sha256;
  o['audio_bytes'] = d.audio_bytes;
  return JSON.stringify(o);
}

/**
 * require_held (W3 F4, firmware node_message.h Speak::require_held, appended): the master refuses
 * not_held, with `lacking`, unless every target it resolves holds the clip. Written only when true.
 */
export function speakBody(s: { rid: string; id: string; target?: string; require_held?: true }): string {
  const o: Record<string, unknown> = { rid: s.rid, id: s.id };
  if (s.target !== undefined) o['target'] = s.target;
  if (s.require_held === true) o['require_held'] = true;
  return JSON.stringify(o);
}

export function deleteBody(d: { rid: string; id: string; lang?: string }): string {
  return JSON.stringify(d.lang === undefined ? { rid: d.rid, id: d.id } : { rid: d.rid, id: d.id, lang: d.lang });
}

export interface Reply {
  rid: string;
  op: string;
  r: string;
  why?: string;
  /** W3 F4: the addressed Voices without the clip, only with why "not_held" (node_wire.h resp_json). */
  lacking?: string[];
}

const obj = (text: string): Record<string, unknown> | null => {
  try {
    const j: unknown = JSON.parse(text);
    return j !== null && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** {"rid","op","r","why"?,"lacking"?} (node_wire.h resp_json); null when not that shape. */
export function parseReply(payload: string): Reply | null {
  const j = obj(payload);
  if (j === null) return null;
  const { rid, op, r, why, lacking } = j;
  if (typeof rid !== 'string' || typeof op !== 'string' || typeof r !== 'string') return null;
  const out: Reply = typeof why === 'string' ? { rid, op, r, why } : { rid, op, r };
  if (Array.isArray(lacking) && lacking.every((x) => typeof x === 'string')) out.lacking = lacking as string[];
  return out;
}

export interface IndexEntry {
  id: string;
  lang: string;
  /** The Voices that hold the clip; [] when the member is absent ("not known to be held", Doc §9). */
  held_by: string[];
  raw: Record<string, unknown>;
}

export interface LibraryIndex {
  entries: IndexEntry[];
  /** W3 F4: the boat's language, optional (node_wire.h index_json); null when absent. */
  boat_lang: string | null;
}

/** v must be 1 and entries an array (node_wire.h parse_index); rows without a string id and lang are skipped. */
export function parseIndex(payload: string): LibraryIndex | null {
  const j = obj(payload);
  if (j === null || j['v'] !== 1 || !Array.isArray(j['entries'])) return null;
  const entries: IndexEntry[] = [];
  for (const row of j['entries'] as unknown[]) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    const r = row as Record<string, unknown>;
    if (typeof r['id'] !== 'string' || typeof r['lang'] !== 'string') continue;
    const hb = r['held_by'];
    entries.push({
      id: r['id'],
      lang: r['lang'],
      held_by: Array.isArray(hb) ? hb.filter((x): x is string => typeof x === 'string') : [],
      raw: r,
    });
  }
  const bl = j['boat_lang'];
  return { entries, boat_lang: typeof bl === 'string' && bl.length > 0 ? bl : null };
}
