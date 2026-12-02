// pages.ts — the threads of several channels, newest first, paged by each channel's own cursor. GET .../threads reads one
// channel, newest root first, and takes `before=<id>` for the next page. The page asks for one more than it shows, so it
// knows whether a channel has more. "Older" fetches the next page only of the channels that have more.
//
// The merged list is complete down to a cutoff: the newest of the oldest loaded roots of the channels that have more. A
// thread older than the cutoff may have newer neighbors not yet loaded in another channel, so it waits for "Older".
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { api, ApiError, seg } from './api';
import { RefreshContext } from './hooks';
import type { ThreadSummary } from './types';
import { asApiError } from './write';

export const PAGE = 30;
const MAX_PAGE = 500;

type Channel = { threads: ThreadSummary[]; more: boolean };
type State = { key: string | null; channels: Record<string, Channel>; loading: boolean; error: ApiError | null };

const newer = (a: ThreadSummary, b: ThreadSummary) =>
  a.message.createdAt < b.message.createdAt ? 1 : a.message.createdAt > b.message.createdAt ? -1 : a.message.id < b.message.id ? 1 : -1;

// The threads to show: every loaded thread at or after the cutoff, newest first, and whether any channel has more.
export function merge(channels: Record<string, Channel>): { threads: ThreadSummary[]; more: boolean } {
  const list = Object.values(channels);
  let cutoff: string | null = null;
  for (const c of list) {
    const oldest = c.threads.at(-1)?.message.createdAt;
    if (c.more && oldest && (cutoff === null || oldest > cutoff)) cutoff = oldest;
  }
  const all = list.flatMap((c) => c.threads).filter((t) => cutoff === null || t.message.createdAt >= cutoff);
  return { threads: all.sort(newer), more: list.some((c) => c.more) };
}

export function useThreadPages(board: string, channels: string[] | null, labels: string[]) {
  const refresh = useContext(RefreshContext);
  const key = channels === null ? null : JSON.stringify([board, channels, labels]);
  const [state, setState] = useState<State>({ key: null, channels: {}, loading: channels !== null, error: null });
  const loaded = useRef<Record<string, Channel>>({});
  loaded.current = state.key === key ? state.channels : {};

  const url = (channel: string, limit: number, before?: string) => {
    const q = new URLSearchParams({ channel, limit: String(limit) });
    for (const l of labels) q.append('label', l);
    if (before) q.set('before', before);
    return `/boards/${seg(board)}/threads?${q}`;
  };
  const fetchPage = async (channel: string, limit: number, before: string | undefined, signal?: AbortSignal): Promise<Channel> => {
    const { threads } = await api<{ threads: ThreadSummary[] }>(url(channel, limit + 1, before), { signal });
    return { threads: threads.slice(0, limit), more: threads.length > limit };
  };

  // The first page of each channel, or, after a refresh, as many threads as were loaded, so the list keeps its depth.
  useEffect(() => {
    if (key === null || channels === null) { setState({ key, channels: {}, loading: false, error: null }); return undefined; }
    const ac = new AbortController();
    const depth = loaded.current;
    setState((s) => ({ key, channels: s.key === key ? s.channels : {}, loading: true, error: null }));
    Promise.all(channels.map(async (c) => [c, await fetchPage(c, Math.min(MAX_PAGE - 1, Math.max(PAGE, depth[c]?.threads.length ?? 0)), undefined, ac.signal)] as const)).then(
      (pairs) => { if (!ac.signal.aborted) setState({ key, channels: Object.fromEntries(pairs), loading: false, error: null }); },
      (e) => { if (!ac.signal.aborted) setState({ key, channels: {}, loading: false, error: asApiError(e) }); },
    );
    return () => ac.abort();
  }, [key, refresh]);

  const older = useCallback(async () => {
    const have = loaded.current;
    const forKey = key;
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const next = await Promise.all(Object.entries(have).map(async ([c, ch]) =>
        [c, ch.more ? await fetchPage(c, PAGE, ch.threads.at(-1)?.message.id) : null] as const));
      setState((s) => {
        if (s.key !== forKey) return s;
        const channelsNext = { ...s.channels };
        for (const [c, page] of next) if (page) channelsNext[c] = { threads: [...s.channels[c].threads, ...page.threads], more: page.more };
        return { ...s, channels: channelsNext, loading: false };
      });
    } catch (e) {
      setState((s) => (s.key === forKey ? { ...s, loading: false, error: asApiError(e) } : s));
    }
  }, [key]);

  // No channel list yet is still loading, not an empty board: an empty board has a list, [].
  const current = key !== null && state.key === key;
  const merged = current ? merge(state.channels) : { threads: [], more: false };
  return { ready: current && !(state.loading && !Object.keys(state.channels).length) && state.error === null, ...merged, loading: state.loading || !current, error: current ? state.error : null, older };
}
