// The connector's configuration file, <configDir>/config.json (design C1 D10).
//
// label_max_bytes: the bound of the key label in UTF-8 bytes. Absent by
// default: the label is not cut, one line is logged, and a label over the
// cloud's bound is answered label_too_long, after which the registrar
// registers with the app name alone.
//
// Author: Piero Zucchelli

import { readFileSync } from 'node:fs';
import path from 'node:path';

export interface ConnectorConfig {
  labelMaxBytes: number | null;
}

export const CONFIG_FILE = 'config.json';

export function readConfig(dir: string, log: (line: string) => void): ConnectorConfig {
  let raw: unknown = null;
  let unread = '';
  try {
    raw = JSON.parse(readFileSync(path.join(dir, CONFIG_FILE), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') unread = ` (${CONFIG_FILE} not read: ${(e as Error).message})`;
  }
  const v =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)['label_max_bytes']
      : undefined;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return { labelMaxBytes: v };
  log(`label_max_bytes not set: the key label is not cut${unread}`);
  return { labelMaxBytes: null };
}
