// write.ts — one write from a form. The form keeps one Idempotency-Key for as long as it sends the same request, so a
// double click or a retry after a lost answer is the same write, which the server applies once (R-IDEM-4). A changed
// request gets a new key, because the server would replay the first answer for the old one. A success ends the write:
// the next submit gets a new key. A second submit while one is in flight sends nothing.
import { useCallback, useRef, useState } from 'react';
import { api, ApiError, newKey } from './api';

export type Writer = {
  // Resolves to the answer, or to undefined when a write was already in flight. Rejects with an ApiError.
  send: <T = unknown>(path: string, body: unknown, opts?: { agent?: string | null }) => Promise<T | undefined>;
  busy: boolean;
  error: ApiError | null;
  clear: () => void;
};

export const asApiError = (e: unknown): ApiError =>
  e instanceof ApiError ? e : new ApiError(0, 'internal', String((e as Error)?.message ?? e), null);

export function useWrite(): Writer {
  const inFlight = useRef(false);
  const last = useRef<{ request: string; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const send = useCallback(async <T,>(path: string, body: unknown, opts: { agent?: string | null } = {}): Promise<T | undefined> => {
    if (inFlight.current) return undefined;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const request = JSON.stringify([path, opts.agent ?? null, body]);
    if (last.current?.request !== request) last.current = { request, key: newKey() };
    try {
      const out = await api<T>(path, { method: 'POST', body, agent: opts.agent, idempotencyKey: last.current.key });
      last.current = null;
      return out;
    } catch (e) {
      const err = asApiError(e);
      setError(err);
      throw err;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, []);
  const clear = useCallback(() => setError(null), []);
  return { send, busy, error, clear };
}

