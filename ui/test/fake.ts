// A fake waystone ui for component tests: routes answer from a table, and every request is recorded with its method, path,
// query, headers and body.
import { vi } from 'vitest';
import { forgetToken, takeLaunch } from '../src/token';

export type Sent = { method: string; path: string; query: URLSearchParams; headers: Record<string, string>; body: unknown };
export type Handler = (req: Sent) => { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }>;

export const TOKEN = 'ab'.repeat(16);

export function msg(id: string, o: Record<string, unknown> = {}) {
  return { id, channel: 'notes', text: `text of ${id}`, re: null, replyTo: null, by: 'user', labels: {}, reactions: {}, attachments: [], blocks: [], revision: 1, createdAt: '2026-12-01T00:00:00.000Z', ...o };
}

export function board(name: string, write = true) {
  return { name, ref: `local:${name}`, title: name, team: 'local', permissions: { read: true, write, claim: write, resolve: write, manage: false } };
}

// Starts a page with a token and a fake server. Each route is "METHOD /path" (no query); a missing route answers 404.
export function fakeServer(routes: Record<string, Handler>): Sent[] {
  forgetToken();
  history.replaceState(null, '', `/#token=${TOKEN}`);
  takeLaunch(window);
  const sent: Sent[] = [];
  vi.stubGlobal('scrollTo', () => {});
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const [path, qs] = url.split('?');
    const req: Sent = { method: init.method ?? 'GET', path, query: new URLSearchParams(qs ?? ''), headers: { ...(init.headers as Record<string, string>) }, body: init.body ? JSON.parse(String(init.body)) : undefined };
    sent.push(req);
    const h = routes[`${req.method} ${path}`];
    const out = h ? await h(req) : { status: 404, body: { reason: 'not_found', message: `no route ${req.method} ${path}`, hint: null, next: [] } };
    return new Response(JSON.stringify(out.body), { status: out.status ?? 200, headers: { 'Content-Type': 'application/json' } });
  }));
  return sent;
}

export const writes = (sent: Sent[]) => sent.filter((r) => r.method === 'POST');
