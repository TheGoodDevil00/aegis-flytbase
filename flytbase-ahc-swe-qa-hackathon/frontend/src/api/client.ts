import { RUNTIME_FLAGS_HEADER, type BugId } from '@cockpit/protocol';
import { config } from '../config';

export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  token?: string | null;
  timeoutMs?: number;
}

type FlagsListener = (flags: BugId[]) => void;
const flagsListeners = new Set<FlagsListener>();

export function onRuntimeFlagsHeader(cb: FlagsListener): () => void {
  flagsListeners.add(cb);
  return () => {
    flagsListeners.delete(cb);
  };
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'ApiError';
  }
}

export async function apiFetch<T = unknown>(path: string, opts: ApiOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;

  const res = await fetch(`${config.apiUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    ...(signal ? { signal } : {}),
  });

  const rawFlags = res.headers?.get?.(RUNTIME_FLAGS_HEADER);
  if (rawFlags !== null && rawFlags !== undefined) {
    const parsed = rawFlags
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean) as BugId[];
    for (const cb of flagsListeners) cb(parsed);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  let json: (T & { error?: string; message?: string }) | undefined;
  try {
    json = (await res.json()) as T & { error?: string; message?: string };
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    const code = json?.error ?? `http_${res.status}`;
    throw new ApiError(res.status, code, json?.message ?? json?.error ?? `request failed (${res.status})`);
  }
  return json as T;
}
