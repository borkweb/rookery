// Thread pages (contract 0.4.0, R-BOUND-3): the thread screen follows `next` until it is absent, appends the replies and
// links of every page in order, holds the whole read to 20 MiB, and says so when the read is cut.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api';
import { ThreadScreen } from '../src/screens/Thread';
import { cutNote, MAX_THREAD_PAGES, readThreadPages, type SizedGet } from '../src/threadread';
import { board, fakeServer, msg } from './fake';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const PATH = '/boards/general/messages/msg_root0001';
const link = (id: string) => ({ id, from: 'msg_root0001', to: `local:general:${id}`, by: 'user', createdAt: '2026-12-01T00:00:00.000Z' });
const first = { ref: 'local:general:msg_root0001', message: msg('msg_root0001'), replies: [msg('msg_rep00001', { re: 'msg_root0001' })], links: [link('lnk_1')], cursor: 'c.1', next: 't1' };
const second = { ref: 'local:general:msg_root0001', replies: [msg('msg_rep00002', { re: 'msg_root0001' })], links: [link('lnk_2')], cursor: 'c.1' };

// A fake sized GET: each path answers from the table, with the size the caller gives or the JSON's length.
function fakeGet(table: Record<string, unknown | (() => unknown)>, sizes: Record<string, number> = {}) {
  const asked: string[] = [];
  const get: SizedGet = async (p) => {
    asked.push(p);
    const v = table[p];
    if (v === undefined) throw new ApiError(404, 'message_not_found', 'no such message', null);
    const data = typeof v === 'function' ? (v as () => unknown)() : v;
    return { data, bytes: sizes[p] ?? JSON.stringify(data).length };
  };
  return { get, asked };
}

it('follows next and appends the replies and links of each page in order', async () => {
  const { get, asked } = fakeGet({ [PATH]: first, [`${PATH}?after=t1`]: second });
  const r = await readThreadPages(PATH, get);
  expect(asked).toEqual([PATH, `${PATH}?after=t1`]);
  expect(r.cut).toBeNull();
  expect(r.pages).toBe(2);
  expect(r.thread.message.id).toBe('msg_root0001');
  expect(r.thread.replies.map((x) => x.id)).toEqual(['msg_rep00001', 'msg_rep00002']);
  expect(r.thread.links.map((x) => x.id)).toEqual(['lnk_1', 'lnk_2']);
  expect('next' in r.thread).toBe(false);
  expect(cutNote(r)).toBeNull();
});

it('a single page (the local profile) is one request', async () => {
  const { next: _n, ...one } = first;
  const { get, asked } = fakeGet({ [PATH]: one });
  const r = await readThreadPages(PATH, get);
  expect(asked).toEqual([PATH]);
  expect(r.thread.replies).toHaveLength(1);
});

it('cuts the read at 20 MiB over all its pages, and says so', async () => {
  const MiB = 1024 * 1024;
  const third = { ...second, replies: [msg('msg_rep00003')], links: [], next: undefined };
  const { get, asked } = fakeGet(
    { [PATH]: first, [`${PATH}?after=t1`]: { ...second, next: 't2' }, [`${PATH}?after=t2`]: third },
    { [PATH]: 8 * MiB, [`${PATH}?after=t1`]: 8 * MiB, [`${PATH}?after=t2`]: 8 * MiB },
  );
  const r = await readThreadPages(PATH, get);
  expect(asked).toHaveLength(3);
  expect(r.cut).toBe('too_large');
  expect(r.pages).toBe(2);
  expect(r.thread.replies.map((x) => x.id)).toEqual(['msg_rep00001', 'msg_rep00002']);
  expect(cutNote(r)).toMatch(/^This thread is cut: it is over 20 MiB, so the page shows only its first 2 pages \(2 replies and 2 links\)/);
});

it('a page token that comes back is cut as repeated, never a loop, and the note says so', async () => {
  const { get, asked } = fakeGet({ [PATH]: first, [`${PATH}?after=t1`]: { ...second, next: 't1' } });
  const r = await readThreadPages(PATH, get);
  expect(asked).toHaveLength(2);
  expect(r.cut).toBe('repeated');
  expect(cutNote(r)).toMatch(/^This thread is cut: after page 2 the server sent a page token it had sent before/);
  expect(cutNote(r)).not.toMatch(/could not be read/);
});

it('a thread of more than 1,000 pages is cut as too_many, and the note says so', async () => {
  const asked: string[] = [];
  const get: SizedGet = async (p) => {
    asked.push(p);
    const n = Number(new URL(`http://x${p}`).searchParams.get('after')?.slice(1) ?? 0);
    const page = n === 0 ? first : { ...second, replies: [msg(`msg_r${String(n).padStart(9, '0')}`)], links: [], next: `t${n + 1}` };
    return { data: page, bytes: 10 };
  };
  const r = await readThreadPages(PATH, get);
  expect(r.cut).toBe('too_many');
  expect(r.pages).toBe(MAX_THREAD_PAGES);
  expect(asked).toHaveLength(MAX_THREAD_PAGES);
  expect(cutNote(r)).toMatch(/^This thread is cut: it has more than 1,000 pages, the most this page reads\. The page shows 1,000 replies/);
  expect(cutNote(r)).not.toMatch(/could not be read/);
});

it('a later page with a message is not a thread page', async () => {
  const { get } = fakeGet({ [PATH]: first, [`${PATH}?after=t1`]: { ...second, message: msg('msg_other001') } });
  const r = await readThreadPages(PATH, get);
  expect(r.cut).toBe('invalid');
  expect(r.thread.replies).toHaveLength(1);
});

it('a 400 on a later page reads the thread again from page 1, once', async () => {
  let fails = 1;
  const { get, asked } = fakeGet({
    [PATH]: first,
    [`${PATH}?after=t1`]: () => { if (fails-- > 0) throw new ApiError(400, 'usage', 'bad token', null); return second; },
  });
  const r = await readThreadPages(PATH, get);
  expect(asked).toEqual([PATH, `${PATH}?after=t1`, PATH, `${PATH}?after=t1`]);
  expect(r.cut).toBeNull();
  expect(r.thread.replies).toHaveLength(2);
  const again = fakeGet({ [PATH]: first, [`${PATH}?after=t1`]: () => { throw new ApiError(400, 'usage', 'bad token', null); } });
  await expect(readThreadPages(PATH, again.get)).rejects.toMatchObject({ status: 400 });
});

it('the thread screen shows the replies of both pages, and the cut note when the read is cut', async () => {
  const sent = fakeServer({
    'GET /boards/general': () => ({ body: board('general', false) }),
    [`GET ${PATH}`]: (req) => ({ body: req.query.get('after') === 't1' ? second : first }),
    [`GET ${PATH}/backlinks`]: () => ({ body: { backlinks: [], next: null, cursor: 'c.1' } }),
  });
  render(<ThreadScreen board="general" id="msg_root0001" onChanged={() => {}} />);
  expect(await screen.findByText('text of msg_rep00002', { selector: 'p' })).toBeTruthy();
  expect(screen.getByText('text of msg_rep00001', { selector: 'p' })).toBeTruthy();
  expect(sent.filter((r) => r.path === PATH).map((r) => r.query.get('after'))).toEqual([null, 't1']);
  expect(screen.queryByText(/This thread is cut/)).toBeNull();
  cleanup();
  vi.unstubAllGlobals();
  fakeServer({
    'GET /boards/general': () => ({ body: board('general', false) }),
    [`GET ${PATH}`]: (req) => ({ body: req.query.get('after') === 't1' ? { ...second, next: 't1' } : first }),
    [`GET ${PATH}/backlinks`]: () => ({ body: { backlinks: [], next: null, cursor: 'c.1' } }),
  });
  render(<ThreadScreen board="general" id="msg_root0001" onChanged={() => {}} />);
  expect(await screen.findByText(/This thread is cut: after page 2 the server sent a page token it had sent before/)).toBeTruthy();
});
