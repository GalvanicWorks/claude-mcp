#!/usr/bin/env node
// The connector's entry point (W2 design §1.14): stdio MCP server. stdout
// carries the protocol only; every log line goes to stderr.
//
// Author: Piero Zucchelli

import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

import { configDir } from './auth/paths.js';
import { Session } from './auth/session.js';
import { readRuntimeConfig } from './config.js';
import { buildServer } from './server.js';

const log = (l: string): void => {
  process.stderr.write(`[galvanic-voice-mcp] ${l}\n`);
};

const dir = configDir();
const session = new Session({ dir, runtime: readRuntimeConfig(dir, log), log });
void session.resume();
const server = buildServer(session);

let closing = false;
const shutdown = (): void => {
  if (closing) return;
  closing = true;
  session.close();
  void server.close().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.stdin.on('end', shutdown);

await server.connect(new StdioServerTransport());
