// Doc 0132 §6.1 session tools: gv_status, gv_sign_in, gv_sign_out,
// gv_select_boat (W2 design §1.13).
//
// Author: Piero Zucchelli

import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod';

import type { Session } from '../auth/session.js';
import { failure, ok } from './result.js';

/** The gv_status object; reads local state only, never the network. */
export async function statusObject(session: Session): Promise<Record<string, unknown>> {
  await session.localView();
  const boat = session.selectedBoat;
  const t = session.transport;
  const voices =
    boat === null
      ? []
      : [...t.state(boat).voices.values()].map((v) => ({ id: v.id, location: v.location, is_master: v.is_master, features: v.features }));
  return {
    signed_in: session.state === 'signedIn',
    user_uuid: session.userUuid,
    boats: session.boats.map((b) => ({ boat_uuid: b.boat_uuid, name: b.name, role: b.role })),
    selected_boat: boat,
    transport: session.state === 'signedIn' && boat !== null ? 'relay' : 'none',
    reason: session.state === 'withdrawn' ? 'key_withdrawn' : session.lastReason,
    message: session.state === 'withdrawn' ? null : session.lastMessage,
    master_id: boat === null ? null : t.masterId(boat),
    voices,
    key: session.key,
    can_speak: false,
    third_party_apps: boat === null ? 'unknown' : t.thirdPartyApps(boat),
  };
}

export function registerSessionTools(server: McpServer, session: Session, log: (l: string) => void): void {
  server.registerTool(
    'gv_status',
    {
      description:
        'The connector state: signed in or not, the boats of the account, the selected boat, the Voices of the last read, ' +
        "this connector's key, and third_party_apps (on, off, needs_update, unknown) as the relay or the Voice answered. " +
        'Makes no network request.',
      inputSchema: z.object({}),
    },
    async () => ok(await statusObject(session)),
  );

  server.registerTool(
    'gv_sign_in',
    {
      description:
        'Signs in to the Galvanic account: opens the sign-in page in the browser and waits until the sign-in is completed there, ' +
        'the cloud ends it (expired, no_account, rate_limited, ...) or the request is cancelled. The page URL is also sent as a ' +
        'progress notification. Signing in after the owner withdrew the key discards it and registers a new one.',
      inputSchema: z.object({}),
    },
    async (_args, ctx: ServerContext) => {
      const token = ctx.mcpReq._meta?.progressToken;
      const announce = async (url: string, challenge: string): Promise<void> => {
        log(`sign-in: open ${url} (code ${challenge})`);
        if (token !== undefined) {
          await ctx.mcpReq.notify({
            method: 'notifications/progress',
            params: { progressToken: token, progress: 0, message: `Open ${url} to sign in (code ${challenge})` },
          });
        }
      };
      const r = await session.signIn(ctx.mcpReq.signal, announce);
      return r.signed_in ? ok(r) : failure({ reason: r.reason ?? 'not_signed_in' });
    },
  );

  server.registerTool(
    'gv_sign_out',
    {
      description: "Signs out: discards this connector's key and the stored session on this computer. No cloud call.",
      inputSchema: z.object({}),
    },
    async () => {
      await session.signOut();
      return ok({ signed_in: false });
    },
  );

  server.registerTool(
    'gv_select_boat',
    {
      description:
        'Selects the boat the read tools use. After a relay refusal (third_party_apps_off, node_needs_update, forbidden, ...) ' +
        'nothing is opened for the boat until it is selected again; selecting it re-issues the relay token. Returns gv_status.',
      inputSchema: z.object({ boat_uuid: z.string() }),
    },
    async ({ boat_uuid }) => {
      const r = await session.selectBoat(boat_uuid);
      if (!r.ok) return failure({ reason: r.reason });
      return ok(await statusObject(session));
    },
  );
}
