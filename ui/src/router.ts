// router.ts — the page's routes live in the URL fragment, after the token is gone from it. A path route would reach the
// API's own paths (/boards, /search) on a reload, so the app never uses one.
import { useEffect, useState } from 'react';
import { hasLaunchFragment, takeLaunch } from './token';

export type Route =
  | { name: 'boards' }
  | { name: 'board'; board: string; repo: string | null; channel: string | null; view: 'tasks' | 'threads' | 'cards'; state: string | null }
  | { name: 'thread'; board: string; id: string }
  | { name: 'graph'; board: string; id: string }
  | { name: 'search'; q: string; board: string | null }
  | { name: 'inbox' }
  | { name: 'reports'; board: string; repo: string | null }
  | { name: 'missing'; path: string };

export function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#/, '');
  const qi = raw.indexOf('?');
  const path = qi < 0 ? raw : raw.slice(0, qi);
  const q = new URLSearchParams(qi < 0 ? '' : raw.slice(qi + 1));
  const parts = path.split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  if (parts.length === 0) return { name: 'boards' };
  if (parts[0] === 'inbox' && parts.length === 1) return { name: 'inbox' };
  if (parts[0] === 'reports' && parts.length === 1) return { name: 'reports', board: q.get('board') ?? 'general', repo: q.get('repo') };
  if (parts[0] === 'search' && parts.length === 1) return { name: 'search', q: q.get('q') ?? '', board: q.get('board') };
  if (parts[0] === 'b' && parts.length === 2) {
    const v = q.get('view');
    return { name: 'board', board: parts[1], repo: q.get('repo'), channel: q.get('channel'), view: v === 'threads' || v === 'cards' ? v : 'tasks', state: q.get('state') };
  }
  if (parts[0] === 'b' && parts.length === 4 && parts[2] === 'm') return { name: 'thread', board: parts[1], id: parts[3] };
  if (parts[0] === 'b' && parts.length === 5 && parts[2] === 'm' && parts[4] === 'graph') return { name: 'graph', board: parts[1], id: parts[3] };
  return { name: 'missing', path };
}

const enc = encodeURIComponent;
function query(o: Record<string, string | null | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const href = {
  boards: () => '#/',
  inbox: () => '#/inbox',
  reports: (board?: string | null, repo?: string | null) => `#/reports${query({ board: board && board !== 'general' ? board : null, repo })}`,
  board: (board: string, o: { repo?: string | null; channel?: string | null; view?: string | null; state?: string | null } = {}) =>
    `#/b/${enc(board)}${query({ repo: o.repo, channel: o.channel, view: o.view === 'tasks' ? null : o.view, state: o.state })}`,
  thread: (board: string, id: string) => `#/b/${enc(board)}/m/${enc(id)}`,
  graph: (board: string, id: string) => `#/b/${enc(board)}/m/${enc(id)}/graph`,
  search: (q: string, board?: string | null) => `#/search${query({ q, board })}`,
};

// A qualified or board reference (local:<board>:<id>, <board>:<id>) as a route, or null.
export function refHref(ref: string, board: string): string | null {
  const parts = ref.split(':');
  const id = parts[parts.length - 1];
  if (parts.length > 3 || !/^msg_[0-9a-z]{8,64}$/.test(id)) return null;
  return href.thread(parts.length >= 2 ? parts[parts.length - 2] : board, id);
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const on = () => {
      // The printed URL opened again in this tab: take its token, which also replaces the fragment with a route.
      if (hasLaunchFragment(window.location.hash)) takeLaunch(window);
      setRoute(parseRoute(window.location.hash));
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}
