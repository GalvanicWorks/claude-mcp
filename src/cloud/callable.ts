// A Firebase callable function over plain HTTPS, as the galvanic app's
// callableOverHttp (galvanic lib/core/services/api/cloud_call.dart:111-162):
// POST {"data": ...} to <base><name>, the Firebase ID token as bearer when
// given; the answer is {"result": {...}} or {"error": {status, message,
// details}}. No X-Firebase-AppCheck header is ever sent (Doc 0132 §5.5,
// §10.1). Every call is bounded by CLOUD_WAIT_MS.
//
// Author: Piero Zucchelli

/** The app's kCloudWaitLimit (galvanic cloud_call.dart:21). */
export const CLOUD_WAIT_MS = 10_000;

export class CallableError extends Error {
  constructor(
    readonly status: string | null,
    readonly httpStatus: number,
    readonly reason: string | null,
    readonly details: unknown,
    message: string,
  ) {
    super(message);
    this.name = 'CallableError';
  }
}

export interface CallableOptions {
  base: string;
  idToken: string | null;
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** The caller's signal and the bound, as one signal. */
export function boundedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const t = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([t, signal]) : t;
}

export async function callCallable(
  name: string,
  data: Record<string, unknown>,
  o: CallableOptions,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (o.idToken !== null) headers['Authorization'] = `Bearer ${o.idToken}`;
  const f = o.fetch ?? fetch;
  const res = await f(o.base + name, {
    method: 'POST',
    headers,
    body: JSON.stringify({ data }),
    signal: boundedSignal(o.timeoutMs ?? CLOUD_WAIT_MS, o.signal),
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const error = body !== null && typeof body === 'object' ? (body as Record<string, unknown>)['error'] : undefined;
  if (error !== null && typeof error === 'object') {
    const e = error as Record<string, unknown>;
    const details = e['details'];
    const reason =
      details !== null && typeof details === 'object' && typeof (details as Record<string, unknown>)['reason'] === 'string'
        ? ((details as Record<string, unknown>)['reason'] as string)
        : null;
    throw new CallableError(
      typeof e['status'] === 'string' ? e['status'] : null,
      res.status,
      reason,
      details,
      typeof e['message'] === 'string' ? e['message'] : `HTTP ${res.status}`,
    );
  }
  if (res.status !== 200) throw new CallableError(null, res.status, null, null, `HTTP ${res.status}`);
  const result = body !== null && typeof body === 'object' ? (body as Record<string, unknown>)['result'] : undefined;
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new CallableError('INTERNAL', res.status, null, null, 'Response is missing data field.');
  }
  return result as Record<string, unknown>;
}

/** The word a tool reports for a callable refusal: details.reason, else http_<status>. */
export function callableReason(e: CallableError): string {
  return e.reason ?? `http_${e.httpStatus}`;
}
