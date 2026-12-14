// The tools' common result (W2 design §1.13): success → structuredContent is
// the tool's object and content its JSON text; failure → isError, with
// {reason, status?, body?, retry_after_s?, word_via?}. A refusal's reason is
// the relay's word verbatim.
//
// Author: Piero Zucchelli

import type { CallToolResult } from '@modelcontextprotocol/server';

import type { RelayFailure } from '../transport/relay.js';

export function ok(o: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(o) }], structuredContent: o };
}

export function failure(o: { reason: string; status?: number; body?: unknown; retry_after_s?: number; word_via?: string }): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(o) }], structuredContent: o };
}

export function relayFailure(f: RelayFailure): CallToolResult {
  switch (f.kind) {
    case 'refused':
      return failure({ reason: f.word, word_via: f.via });
    case 'http': {
      const o: { reason: string; status: number; body: string; retry_after_s?: number } = {
        reason: `http_${f.status}`,
        status: f.status,
        body: f.body,
      };
      if (f.retryAfterS !== undefined) o.retry_after_s = f.retryAfterS;
      return failure(o);
    }
    case 'closed':
      return failure({ reason: `closed_${f.code}`, body: f.reason });
    case 'network':
      return failure({ reason: 'network', body: f.message });
    case 'no_master_status':
      return failure({ reason: 'no_master_status' });
    case 'cancelled':
      return failure({ reason: 'cancelled' });
  }
}
