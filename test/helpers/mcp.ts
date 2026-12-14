// An MCP client connected in-process to buildServer(session).
//
// Author: Piero Zucchelli

import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';

import type { Session } from '../../src/auth/session.js';
import { buildServer } from '../../src/server.js';

export async function connect(session: Session): Promise<{ client: Client; close(): Promise<void> }> {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = buildServer(session);
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

export type Structured = Record<string, unknown>;

export async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; s: Structured }> {
  const r = await client.callTool({ name, arguments: args });
  return { isError: r.isError === true, s: (r.structuredContent ?? {}) as Structured };
}
