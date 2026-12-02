// The 401 page: a page without a token, or one whose token the server refuses, says to open the URL that rookery ui printed.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { forgetToken, takeLaunch } from '../src/token';

const TOKEN = 'fedcba9876543210fedcba9876543210';

beforeEach(() => {
  forgetToken();
  history.replaceState(null, '', '/');
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('shows the token page and sends nothing when the page has no token, as after a reload', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  history.replaceState(null, '', '/#/b/general');
  takeLaunch(window);
  render(<App />);
  expect(await screen.findByRole('heading', { name: 'Open the URL that rookery ui printed' })).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
  expect(screen.queryByRole('searchbox')).toBeNull();
});

it('switches to the token page when the server answers 401', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(
    JSON.stringify({ reason: 'unauthenticated', message: 'this request has no valid Rookery-UI-Token', hint: 'open the URL that rookery ui printed', next: [] }),
    { status: 401, headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Rookery-UI-Token' } },
  )));
  history.replaceState(null, '', `/#token=${TOKEN}`);
  takeLaunch(window);
  render(<App />);
  expect(await screen.findByRole('heading', { name: 'Open the URL that rookery ui printed' })).toBeTruthy();
  expect(document.body.textContent).toContain('http://127.0.0.1:<port>/#token=…');
  expect(document.body.textContent).not.toContain(TOKEN);
});
