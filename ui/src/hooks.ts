// hooks.ts — loading data from the API, with an abort when the inputs change and a reload that the top bar's refresh
// button and each write can trigger.
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api, ApiError, apiSized } from './api';
import { readThreadPages, type ThreadRead } from './threadread';

export const RefreshContext = createContext(0);
// Called after a write succeeds: every loaded view reloads, so counts, lists and the inbox show the change.
export const WroteContext = createContext<() => void>(() => {});

export type Load<T> = { data: T | null; error: ApiError | null; loading: boolean; reload: () => void };

export function useApi<T>(path: string | null): Load<T> {
  const refresh = useContext(RefreshContext);
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ data: T | null; error: ApiError | null; loading: boolean; key: string | null }>({ data: null, error: null, loading: path !== null, key: null });
  useEffect(() => {
    if (path === null) {
      setState({ data: null, error: null, loading: false, key: null });
      return undefined;
    }
    const ac = new AbortController();
    setState((s) => ({ data: s.key === path ? s.data : null, error: null, loading: true, key: path }));
    api<T>(path, { signal: ac.signal }).then(
      (data) => { if (!ac.signal.aborted) setState({ data, error: null, loading: false, key: path }); },
      (e) => {
        if (ac.signal.aborted) return;
        setState({ data: null, error: e instanceof ApiError ? e : new ApiError(0, 'internal', String(e?.message ?? e), null), loading: false, key: path });
      },
    );
    return () => ac.abort();
  }, [path, refresh, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data: state.data, error: state.error, loading: state.loading, reload };
}

// One thread, every page of it (R-BOUND-3): the load ends only when the last page is in, or when the read is cut.
export function useThreadRead(path: string): Load<ThreadRead> {
  const refresh = useContext(RefreshContext);
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ data: ThreadRead | null; error: ApiError | null; loading: boolean; key: string | null }>({ data: null, error: null, loading: true, key: null });
  useEffect(() => {
    const ac = new AbortController();
    setState((s) => ({ data: s.key === path ? s.data : null, error: null, loading: true, key: path }));
    readThreadPages(path, (p, signal) => apiSized<unknown>(p, { signal }), { signal: ac.signal }).then(
      (data) => { if (!ac.signal.aborted) setState({ data, error: null, loading: false, key: path }); },
      (e) => {
        if (ac.signal.aborted) return;
        setState({ data: null, error: e instanceof ApiError ? e : new ApiError(0, 'internal', String(e?.message ?? e), null), loading: false, key: path });
      },
    );
    return () => ac.abort();
  }, [path, refresh, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data: state.data, error: state.error, loading: state.loading, reload };
}

// Many paths at once, as one load: every answer, or the first error.
export function useApiAll<T>(paths: string[] | null): Load<T[]> {
  const key = paths === null ? null : JSON.stringify(paths);
  const refresh = useContext(RefreshContext);
  const [state, setState] = useState<{ data: T[] | null; error: ApiError | null; loading: boolean; key: string | null }>({ data: null, error: null, loading: paths !== null, key: null });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (key === null) {
      setState({ data: null, error: null, loading: false, key: null });
      return undefined;
    }
    const list = JSON.parse(key) as string[];
    const ac = new AbortController();
    // New inputs drop the old answers at once; a reload of the same inputs keeps them on screen until the new ones arrive.
    setState((s) => ({ data: s.key === key ? s.data : null, error: null, loading: true, key }));
    Promise.all(list.map((p) => api<T>(p, { signal: ac.signal }))).then(
      (data) => { if (!ac.signal.aborted) setState({ data, error: null, loading: false, key }); },
      (e) => { if (!ac.signal.aborted) setState({ data: null, error: e instanceof ApiError ? e : new ApiError(0, 'internal', String(e?.message ?? e), null), loading: false, key }); },
    );
    return () => ac.abort();
  }, [key, refresh, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const current = state.key === key;
  return { data: current ? state.data : null, error: current ? state.error : null, loading: current ? state.loading : key !== null, reload };
}
