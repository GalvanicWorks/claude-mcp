// The connector's own package.json, found by the package's name: dist/ in the
// published package, dist-test/src/ in the tests.
//
// Author: Piero Zucchelli

import { readFileSync } from 'node:fs';

export const PACKAGE_NAME = '@galvanicworks/galvanic-voice-mcp';

export interface OwnPackage {
  version: string;
  engines: { node: string };
}

export function ownPackage(): OwnPackage | null {
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const p = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as {
        name?: unknown;
        version?: unknown;
        engines?: { node?: unknown };
      };
      if (p.name === PACKAGE_NAME && typeof p.version === 'string' && typeof p.engines?.node === 'string') {
        return { version: p.version, engines: { node: p.engines.node } };
      }
    } catch {
      // try the next location (dist/ or dist-test/src/)
    }
  }
  return null;
}
