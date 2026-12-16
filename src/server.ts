// The MCP server of the Galvanic Voice connector (W2 design §1.14): the
// session tools of Doc 0132 §6.1, the read tools ashore of §6.2 and the
// owner's commands of §6.4 (WP-C6).
// charts_official is not registered (Doc 0132 §12).
//
// Author: Piero Zucchelli

import { readFileSync } from 'node:fs';

import { McpServer } from '@modelcontextprotocol/server';

import type { Session } from './auth/session.js';
import { registerCommandTools } from './tools/commands.js';
import { registerMessageTools } from './tools/messages.js';
import { registerReadTools } from './tools/read.js';
import { registerSessionTools } from './tools/session.js';
import { registerWeatherTools } from './tools/weather.js';

function packageVersion(): string {
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const p = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as { name?: unknown; version?: unknown };
      if (p.name === '@galvanicworks/galvanic-voice-mcp' && typeof p.version === 'string') return p.version;
    } catch {
      // try the next location (dist/ or dist-test/src/)
    }
  }
  return '0.0.0';
}

export function buildServer(session: Session, o: { fetch?: typeof fetch } = {}): McpServer {
  const server = new McpServer({ name: 'galvanic-voice', version: packageVersion() });
  registerSessionTools(server, session, session.log);
  registerReadTools(server, session);
  registerCommandTools(server, session);
  registerMessageTools(server, session);
  registerWeatherTools(server, session, o.fetch ?? session.deps.fetch ?? fetch);
  return server;
}
