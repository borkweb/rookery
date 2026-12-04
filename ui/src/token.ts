// token.ts — the access token of `waystone ui --require-token` (R-UI-C3, DEFAULT D-92). Without --require-token the server
// needs no token, the printed URL has none, and the page sends its requests without one. With it, the page gets the token
// once, in the fragment of the URL that `waystone ui` printed or opened: `#token=<32 hex>`, and `&board=<name>` when --board
// was given. takeLaunch reads the fragment and at once replaces it with a route that holds no token, so the token leaves
// the address bar and the history. The token lives only in this module's memory: never in localStorage, sessionStorage
// or a cookie. A reload therefore has no token, and a server that requires one asks the person to open the URL again.

let token: string | null = null;
const listeners = new Set<() => void>();

// Called when takeLaunch takes a new token: the URL was opened again in a tab that already shows the page, which a browser
// treats as a change of the fragment only, with no reload.
export function onNewToken(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Only the printed URL's own shape is a launch: the fragment starts with token=. A route that holds `&token=` later on is
// not one, so it cannot replace the page's token.
export const hasLaunchFragment = (hash: string): boolean => /^#?token=/.test(hash);

export type Launch = { token: string | null; board: string | null };

const TOKEN_RE = /^[0-9a-f]{32}$/;
const BOARD_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function takeLaunch(win: Pick<Window, 'location' | 'history'> = window): Launch {
  const hash = win.location.hash.replace(/^#/, '');
  if (!hasLaunchFragment(hash)) return { token: null, board: null };
  const params = new URLSearchParams(hash);
  const raw = params.get('token');
  const b = params.get('board');
  const board = b && BOARD_RE.test(b) ? b : null;
  // The route that replaces the fragment: the board the URL named, else the board list.
  win.history.replaceState(null, '', `${win.location.pathname}${win.location.search}#/${board ? `b/${board}` : ''}`);
  // A malformed token leaves the page's token as it was: a page that had none still has none and shows the token page.
  if (raw && TOKEN_RE.test(raw)) {
    token = raw;
    for (const fn of listeners) fn();
  }
  return { token: raw && TOKEN_RE.test(raw) ? raw : null, board };
}

export const getToken = (): string | null => token;

// Tests only: forget the token, as a reload would.
export function forgetToken(): void {
  token = null;
}
