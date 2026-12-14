// The last value per topic received during one relay read (W2 design §1.11,
// as amended: no standing stream, so a cache lives for one tool call).
//
// A zero-length payload deletes the topic (MQTT: an empty retained message
// clears it). Growth is logged when the topic count reaches a power of two
// above the highest count already logged by this process (the GrowthLog is
// shared across reads), so stderr grows logarithmically. cache_max_topics set:
// a new topic beyond it evicts the entry received longest ago; evictions are
// logged at counts 1, 2, 4, ... Absent: no cap, growth logged only.
//
// Author: Piero Zucchelli

export interface CacheEntry {
  topic: string;
  received_ms: number;
  retained: boolean;
  /** Parsed JSON when the bytes are valid UTF-8 JSON, else the UTF-8 text as received. */
  payload: unknown;
}

/** Shared across caches: the highest topic count logged, and the evictions counted. */
export interface GrowthLog {
  highestLogged: number;
  evictions: number;
}

export function newGrowthLog(): GrowthLog {
  return { highestLogged: 0, evictions: 0 };
}

const isPow2 = (n: number): boolean => n > 0 && (n & (n - 1)) === 0;

const utf8 = new TextDecoder('utf-8', { fatal: true });

export function decodePayload(bytes: Uint8Array): unknown {
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    return Buffer.from(bytes).toString('utf8');
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** MQTT topic filter matching: + one level, # the rest (MQTT 3.1.1 §4.7). */
export function topicMatches(filter: string, topic: string): boolean {
  const f = filter.split('/');
  const t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    const p = f[i];
    if (p === '#') return true;
    if (i >= t.length) return false;
    if (p !== '+' && p !== t[i]) return false;
  }
  return f.length === t.length;
}

export class TopicCache {
  readonly #entries = new Map<string, CacheEntry & { bytes: number }>();
  readonly #max: number | null;
  readonly #log: (l: string) => void;
  readonly #growth: GrowthLog;

  constructor(o: { maxTopics: number | null; log: (l: string) => void; growth?: GrowthLog }) {
    this.#max = o.maxTopics;
    this.#log = o.log;
    this.#growth = o.growth ?? newGrowthLog();
  }

  get size(): number {
    return this.#entries.size;
  }

  put(topic: string, bytes: Uint8Array, retained: boolean, nowMs: number): void {
    if (bytes.length === 0) {
      this.#entries.delete(topic);
      return;
    }
    const isNew = !this.#entries.has(topic);
    if (isNew && this.#max !== null && this.#entries.size >= this.#max) this.#evictOldest();
    this.#entries.set(topic, { topic, received_ms: nowMs, retained, payload: decodePayload(bytes), bytes: bytes.length });
    const n = this.#entries.size;
    if (isNew && isPow2(n) && n > this.#growth.highestLogged) {
      this.#growth.highestLogged = n;
      let total = 0;
      for (const e of this.#entries.values()) total += e.bytes;
      this.#log(`topic cache: ${n} topics, ${total} payload bytes`);
    }
  }

  #evictOldest(): void {
    let oldest: string | null = null;
    let at = Infinity;
    for (const e of this.#entries.values()) {
      if (e.received_ms < at) {
        at = e.received_ms;
        oldest = e.topic;
      }
    }
    if (oldest === null) return;
    this.#entries.delete(oldest);
    this.#growth.evictions++;
    if (isPow2(this.#growth.evictions)) {
      this.#log(`topic cache: ${this.#growth.evictions} evictions (cache_max_topics ${this.#max})`);
    }
  }

  /** Entries matching any filter, newest first, received at or after now - maxAgeS when given. */
  values(filters: readonly string[], maxAgeS: number | undefined, nowMs: number): CacheEntry[] {
    const out: CacheEntry[] = [];
    for (const e of this.#entries.values()) {
      if (!filters.some((f) => topicMatches(f, e.topic))) continue;
      if (maxAgeS !== undefined && e.received_ms < nowMs - maxAgeS * 1000) continue;
      out.push({ topic: e.topic, received_ms: e.received_ms, retained: e.retained, payload: e.payload });
    }
    return out.sort((a, b) => b.received_ms - a.received_ms);
  }

  clear(): void {
    this.#entries.clear();
  }
}
