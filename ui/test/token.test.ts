// The access token (R-UI-C3): read from the fragment, removed from the URL at once, kept in memory only, and sent with the
// handshake header on every request.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, CONTRACT } from '../src/api';
import { forgetToken, getToken, takeLaunch } from '../src/token';

const TOKEN = '0123456789abcdef0123456789abcdef';

function everythingStored(): string {
  const parts: string[] = [document.cookie];
  for (const s of [localStorage, sessionStorage]) {
    for (let i = 0; i < s.length; i++) parts.push(`${s.key(i)}=${s.getItem(s.key(i)!)}`);
  }
  return parts.join('\n');
}

beforeEach(() => {
  forgetToken();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
});
afterEach(() => vi.unstubAllGlobals());

describe('takeLaunch', () => {
  it('reads the token and the board from the fragment and replaces the fragment with a route', () => {
    history.replaceState(null, '', `/#token=${TOKEN}&board=alpha`);
    const before = history.length;
    const launch = takeLaunch(window);
    expect(launch).toEqual({ token: TOKEN, board: 'alpha' });
    expect(getToken()).toBe(TOKEN);
    expect(location.hash).toBe('#/b/alpha');
    expect(location.href).not.toContain(TOKEN);
    expect(history.length).toBe(before);
  });

  it('goes to the board list when the URL names no board', () => {
    history.replaceState(null, '', `/#token=${TOKEN}`);
    takeLaunch(window);
    expect(location.hash).toBe('#/');
    expect(location.href).not.toContain('token');
  });

  it('never stores the token in localStorage, sessionStorage or a cookie', () => {
    history.replaceState(null, '', `/#token=${TOKEN}`);
    takeLaunch(window);
    localStorage.setItem('waystone.theme', 'dark');
    expect(everythingStored()).not.toContain(TOKEN);
  });

  it('drops a token that is not 32 hex characters, and still removes it from the URL', () => {
    history.replaceState(null, '', '/#token=not-a-token');
    expect(takeLaunch(window).token).toBeNull();
    expect(getToken()).toBeNull();
    expect(location.href).not.toContain('not-a-token');
  });

  it('leaves a route fragment alone, so a reload has no token', () => {
    history.replaceState(null, '', '/#/b/general');
    expect(takeLaunch(window)).toEqual({ token: null, board: null });
    expect(location.hash).toBe('#/b/general');
    expect(getToken()).toBeNull();
  });
});

describe('api', () => {
  it('sends the token and the contract version on a read, and the actor on a write', async () => {
    history.replaceState(null, '', `/#token=${TOKEN}`);
    takeLaunch(window);
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    await api('/boards');
    await api('/boards/general/tasks/msg_00000000/release', { method: 'POST', body: {}, agent: 'claude:1a2b3c4d' });
    expect(calls[0].url).toBe('/boards');
    expect(calls[0].init.headers).toMatchObject({ 'Waystone-UI-Token': TOKEN, 'Waystone-Contract': CONTRACT });
    expect(calls[0].init.headers).not.toHaveProperty('Waystone-Agent');
    expect(calls[1].init.method).toBe('POST');
    expect(calls[1].init.headers).toMatchObject({ 'Waystone-UI-Token': TOKEN, 'Waystone-Contract': CONTRACT, 'Waystone-Agent': 'claude:1a2b3c4d', 'Content-Type': 'application/json' });
    expect(calls[1].init.credentials).toBe('omit');
  });
});

describe('a later fragment', () => {
  it('is a launch only when it starts with token=, so a route with &token= keeps the page token', () => {
    history.replaceState(null, '', `/#token=${TOKEN}`);
    takeLaunch(window);
    history.replaceState(null, '', '/#/search?q=a&token=0123');
    expect(takeLaunch(window)).toEqual({ token: null, board: null });
    expect(location.hash).toBe('#/search?q=a&token=0123');
    expect(getToken()).toBe(TOKEN);
  });

  it('keeps the page token when the new one is malformed', () => {
    history.replaceState(null, '', `/#token=${TOKEN}`);
    takeLaunch(window);
    history.replaceState(null, '', '/#token=nothex');
    takeLaunch(window);
    expect(location.hash).toBe('#/');
    expect(getToken()).toBe(TOKEN);
  });
});

describe('unlock', () => {
  it('forgets a read_only refusal, since the server may have started again without WAYSTONE_READONLY', async () => {
    const { isReadOnly, unlock } = await import('../src/api');
    history.replaceState(null, '', `/#token=${TOKEN}`);
    takeLaunch(window);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ reason: 'read_only', message: 'refused', hint: null, next: [] }), { status: 403 })));
    await api('/x', { method: 'POST', body: {} }).catch(() => {});
    expect(isReadOnly()).toBe(true);
    unlock();
    expect(isReadOnly()).toBe(false);
  });
});
