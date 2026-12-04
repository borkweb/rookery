// The 401 page: a page without a token, or one whose token the server refuses, says to open the URL that waystone ui printed.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { unlock } from '../src/api';
import { App } from '../src/App';
import { forgetToken, takeLaunch } from '../src/token';

const TOKEN = 'fedcba9876543210fedcba9876543210';

beforeEach(() => {
  forgetToken();
  unlock(); // no test inherits the page lock of an earlier one
  history.replaceState(null, '', '/');
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('without a token the page sends its requests with no Waystone-UI-Token and shows no token page (the default, no --require-token)', async () => {
  const fetch = vi.fn((_path: string, _init: RequestInit) => new Promise<Response>(() => {}));
  vi.stubGlobal('fetch', fetch);
  history.replaceState(null, '', '/#/b/general');
  takeLaunch(window);
  render(<App />);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  for (const [, init] of fetch.mock.calls) {
    expect(init.headers).not.toHaveProperty('Waystone-UI-Token');
    expect(init.headers).toHaveProperty('Waystone-Contract');
  }
  expect(screen.queryByRole('heading', { level: 1, name: 'Open the URL that waystone ui printed' })).toBeNull();
  expect(screen.getByRole('searchbox')).toBeTruthy();
});

it('without a token, a server started with --require-token answers 401 and the page shows the token page', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(
    JSON.stringify({ reason: 'unauthenticated', message: 'this request has no valid Waystone-UI-Token', hint: 'open the URL that waystone ui printed', next: [] }),
    { status: 401, headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Waystone-UI-Token' } },
  )));
  history.replaceState(null, '', '/#/b/general');
  takeLaunch(window);
  render(<App />);
  expect(await screen.findByRole('heading', { level: 1, name: 'Open the URL that waystone ui printed' })).toBeTruthy();
  expect(document.body.textContent).toContain('--require-token');
  expect(screen.queryByRole('searchbox')).toBeNull();
});

it('switches to the token page when the server answers 401', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(
    JSON.stringify({ reason: 'unauthenticated', message: 'this request has no valid Waystone-UI-Token', hint: 'open the URL that waystone ui printed', next: [] }),
    { status: 401, headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Waystone-UI-Token' } },
  )));
  history.replaceState(null, '', `/#token=${TOKEN}`);
  takeLaunch(window);
  render(<App />);
  expect(await screen.findByRole('heading', { name: 'Open the URL that waystone ui printed' })).toBeTruthy();
  expect(document.body.textContent).toContain('http://127.0.0.1:<port>/#token=…');
  expect(document.body.textContent).not.toContain(TOKEN);
});

it('takes a new token when the printed URL is opened again in the same tab, which changes only the fragment', async () => {
  const seen: string[] = [];
  // A server started with --require-token: 401 without the token, 200 with it.
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const token = (init.headers as Record<string, string>)['Waystone-UI-Token'];
    if (token !== TOKEN) {
      return new Response(JSON.stringify({ reason: 'unauthenticated', message: 'no token', hint: null, next: [] }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    }
    seen.push(token);
    return new Response(JSON.stringify({ server: 'local', boards: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  history.replaceState(null, '', '/#/');
  takeLaunch(window);
  render(<App />);
  expect(await screen.findByRole('heading', { name: 'Open the URL that waystone ui printed' })).toBeTruthy();
  history.replaceState(null, '', `/#token=${TOKEN}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
  expect(await screen.findByText(/No boards yet/)).toBeTruthy();
  expect(location.href).not.toContain(TOKEN);
  expect(location.hash).toBe('#/');
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.every((t) => t === TOKEN)).toBe(true);
});
