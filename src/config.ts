// The connector's configuration file, <configDir>/config.json (design C1 D10).
//
// label_max_bytes: the bound of the key label in UTF-8 bytes. Absent by
// default: the label is not cut, one line is logged, and a label over the
// cloud's bound is answered label_too_long, after which the registrar
// registers with the app name alone.
//
// Runtime keys (W2 design §1.3, as amended after DESIGN):
//   signin_poll_seconds  the interval between nodeSignInExchange polls while
//                        gv_sign_in waits; absent: 5 s, the app's own interval
//                        for "waiting for the user to finish elsewhere"
//                        (galvanic email_verification_screen.dart:39).
//   cache_max_topics     the most topics one relay read keeps; absent: no cap,
//                        growth is logged (src/boat/cache.ts).
//   endpoints            an object whose string members replace the
//                        production hosts member by member (src/endpoints.ts);
//                        each replaced member is logged once.
//   say_now_expiry_ms    W3 C5: the expiry say_now gives its Define (now +
//                        this), and so the longest it waits for every
//                        addressed Voice to hold the clip (Doc 0132 §6.3).
//                        At most 2^31 - 1 (a Node timer's largest delay).
//   audio_max_bytes      W3 C5: the largest clip message_define and say_now
//                        send. Absent: not checked, one line logged.
// Both are set by the Doc 0132 §7.5 / §7.2 measurement (M2); no default.
// say_now refuses (say_now_not_configured) until both are set.
//
// Author: Piero Zucchelli

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { PRODUCTION_ENDPOINTS, type Endpoints } from './endpoints.js';

export interface ConnectorConfig {
  labelMaxBytes: number | null;
}

export const CONFIG_FILE = 'config.json';

/** config.json as an object (null when absent or not an object), and why it was not read. */
export function readConfigObject(dir: string): { raw: Record<string, unknown> | null; unread: string } {
  let raw: unknown = null;
  let unread = '';
  try {
    raw = JSON.parse(readFileSync(path.join(dir, CONFIG_FILE), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') unread = ` (${CONFIG_FILE} not read: ${(e as Error).message})`;
  }
  return {
    raw: raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null,
    unread,
  };
}

export function readConfig(dir: string, log: (line: string) => void): ConnectorConfig {
  const { raw, unread } = readConfigObject(dir);
  const v = raw !== null ? raw['label_max_bytes'] : undefined;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return { labelMaxBytes: v };
  log(`label_max_bytes not set: the key label is not cut${unread}`);
  return { labelMaxBytes: null };
}

/** The galvanic app's interval while waiting for the user elsewhere (email_verification_screen.dart:39). */
export const DEFAULT_SIGNIN_POLL_SECONDS = 5;

export interface RuntimeConfig {
  signinPollSeconds: number;
  cacheMaxTopics: number | null;
  endpoints: Endpoints;
  /** say_now_expiry_ms; null when absent. */
  sayNowExpiryMs: number | null;
  /** audio_max_bytes; null when absent. */
  audioMaxBytes: number | null;
}

function positiveInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
}

/** The largest delay a Node timer takes (setTimeout: a larger one is set to 1 ms). */
export const TIMER_MAX_MS = 2 ** 31 - 1;

/** A positive integer a timer can wait; a larger one is refused (null). */
function timerMs(v: unknown): number | null {
  const n = positiveInt(v);
  return n !== null && n <= TIMER_MAX_MS ? n : null;
}

export function readRuntimeConfig(dir: string, log: (line: string) => void): RuntimeConfig {
  const { raw } = readConfigObject(dir);
  const endpoints: Endpoints = { ...PRODUCTION_ENDPOINTS };
  const over = raw !== null ? raw['endpoints'] : undefined;
  if (over !== null && typeof over === 'object' && !Array.isArray(over)) {
    for (const k of Object.keys(PRODUCTION_ENDPOINTS) as (keyof Endpoints)[]) {
      const v = (over as Record<string, unknown>)[k];
      if (typeof v === 'string' && v.length > 0) {
        endpoints[k] = v;
        log(`endpoints.${k} overridden by ${CONFIG_FILE}`);
      }
    }
  }
  return {
    signinPollSeconds: positiveInt(raw?.['signin_poll_seconds']) ?? DEFAULT_SIGNIN_POLL_SECONDS,
    cacheMaxTopics: positiveInt(raw?.['cache_max_topics']),
    endpoints,
    sayNowExpiryMs: timerMs(raw?.['say_now_expiry_ms']),
    audioMaxBytes: positiveInt(raw?.['audio_max_bytes']),
  };
}
