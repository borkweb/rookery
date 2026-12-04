// test_pull_paged.mjs — wave 5 Part D: the pull reads a paged thread read whole (R-BOUND-3, R-SNAP-3). It follows
// `next` as `?after=<next>` until a page has none, merges the replies and links of every page before it reconciles the
// stored thread, and takes `message` and `task` from page 1 only. A later page that is not a thread page sets the root
// aside as invalid; a 400 on a later page restarts once; the other errors act as on page 1. Against the fake server,
// whose thread reads a test answers page by page.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HANG, errorBody, taskView } from './fakeserver.mjs';
import { WEB, box, boardOf, cli, copyRows, isPath, msg, overCap, qid } from './test_pull_kit.mjs';

const threadOf = (e) => (isPath(e, /^\/boards\/[^/]+\/messages\/[^/]+$/) ? decodeURIComponent(e.path.split('?')[0].split('/')[4]) : null);
const reasonOf = (s) => [boardOf(s)?.status, boardOf(s)?.reason];
const aside = (b) => (copyRows(b, 'SELECT root, why FROM oversized WHERE board = ? ORDER BY root', [WEB]) ?? []).map((x) => [x.root, x.why]);
const dirty = (b) => (copyRows(b, 'SELECT root FROM dirty WHERE board = ?', [WEB]) ?? []).map((x) => x.root);
const stored = (b, root) => ({
  root: copyRows(b, 'SELECT json FROM messages WHERE board = ? AND id = ?', [WEB, root]).map((x) => JSON.parse(x.json).text),
  replies: copyRows(b, 'SELECT id FROM messages WHERE board = ? AND root = ? AND id != ? ORDER BY id', [WEB, root, root]).map((x) => x.id),
  task: copyRows(b, 'SELECT json FROM tasks WHERE board = ? AND id = ?', [WEB, root]).map((x) => JSON.parse(x.json).state),
  links: copyRows(b, 'SELECT id FROM links WHERE board = ? AND root = ? ORDER BY id', [WEB, root]).map((x) => x.id),
});

// A root with two replies in the copy (an unpaged read stored them), and a task event that makes it dirty again.
async function storedThread() {
  const { b, f, r } = await box();
  const root = f.post(WEB, { text: 'root' }).id;
  const r1 = f.post(WEB, { text: 'reply 1', re: root });
  const r2 = f.post(WEB, { text: 'reply 2', re: root });
  f.setTask(WEB, root, taskView('ready'));
  await cli(b, ['sync'], {}, r);
  assert.deepStrictEqual(stored(b, root).replies, [r1.id, r2.id].sort(), 'the unpaged read stored both replies');
  f.setTask(WEB, root, taskView('claimed'), 'task.claimed');
  return { b, f, r, root, r1, r2 };
}

// Serve the thread reads of `root` from `pages`: a function (after, n) => answer, where after is the token sent (null for
// page 1) and n counts the reads of this root from 0. Logs every `after` in `f.afters`.
function paged(f, root, pages) {
  let n = 0;
  f.afters = [];
  f.answer = (e) => {
    if (threadOf(e) !== root) return null;
    const after = f.query(e).get('after');
    f.afters.push(after);
    return pages(after, n++);
  };
}

const ok = (body) => ({ status: 200, body });
const first = (root, f, extra = {}) => ({ ref: qid(root), message: { ...msg('root', { id: root }), ...(extra.message ?? {}) }, replies: [], links: [], task: taskView('claimed'), cursor: f.cursor(), ...extra.body });
const later = (root, f, extra = {}) => ({ ref: qid(root), replies: [], links: [], cursor: f.cursor(), ...extra });
const link = (root, target) => {
  const id = `lnk_${'e'.repeat(12)}`;
  return { id, ref: qid(id), from: qid(root), to: qid(target), by: 'bob', createdAt: new Date().toISOString(), target: { ref: qid(target), board: WEB, id: target, status: 'message', stub: false, kind: 'message' } };
};

test('Part D R-BOUND-3 the pull follows next to the last page and merges every page before it reconciles', async () => {
  const { b, f, r, root, r1, r2 } = await storedThread();
  try {
    const r3 = msg('reply 3', { re: root, replyTo: root });
    const target = f.post(WEB, { text: 'a link target' }).id;
    const l = link(root, target);
    // r1 only on page 1, r2 only on page 2, a new reply and a link on page 3.
    paged(f, root, (after) => {
      if (after === null) return ok({ ...first(root, f, { message: { text: 'root, as page 1 says' } }), replies: [r1], next: 't1' });
      if (after === 't1') return ok(later(root, f, { replies: [r2], next: 't2' }));
      if (after === 't2') return ok(later(root, f, { replies: [r3], links: [l] }));
      return { status: 400, body: errorBody('usage') };
    });
    const s = await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(reasonOf(s), ['ok', null], `${s.out} ${s.err}`);
    assert.deepStrictEqual(f.afters, [null, 't1', 't2'], 'each next is sent as after, in order, until a page has none');
    assert.deepStrictEqual(stored(b, root), { root: ['root, as page 1 says'], replies: [r1.id, r2.id, r3.id].sort(), task: ['claimed'], links: [l.id] },
      'every page merged: the reply only on page 2 survives, the root and task are page 1\'s');
    assert.deepStrictEqual([aside(b), dirty(b)], [[], []]);
    const shown = (await cli(b, ['read', qid(root)])).result;
    assert.deepStrictEqual(shown?.replies?.map((x) => x.id), [r1.id, r2.id, r3.id], 'read shows the merged thread in page order');
  } finally { await f.close(); }
});

test('Part D R-BOUND-3 a reply missing from every page goes; a reply on any page stays', async () => {
  const { b, f, r, root, r1, r2 } = await storedThread();
  try {
    paged(f, root, (after) => (after === null ? ok({ ...first(root, f), next: 't1' }) : ok(later(root, f, { replies: [r2] }))));
    await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(stored(b, root).replies, [r2.id], `r1 is on no page, so it goes; r2 is on page 2 (${r1.id})`);
  } finally { await f.close(); }
});

// A later page that is not a thread page, or a next that cannot continue the read: the root is set aside as invalid.
const NOT_A_PAGE = [
  ['a later page with a message', (root, f) => later(root, f, { message: msg('root', { id: root }) })],
  ['a later page with a task', (root, f) => later(root, f, { task: taskView('ready') })],
  ['a later page whose reply has a field of the wrong type', (root, f) => later(root, f, { replies: [msg('bad', { re: root, text: 1 })] })],
  ['a later page whose replies are not a list', (root, f) => later(root, f, { replies: {} })],
  ['a later page with no replies', (root, f) => { const p = later(root, f); delete p.replies; return p; }],
  ['a later page whose links are not a list', (root, f) => later(root, f, { links: 'none' })],
  ['a later page with no links', (root, f) => { const p = later(root, f); delete p.links; return p; }],
  ['a later page whose next is not a token', (root, f) => later(root, f, { next: 'not a token!' })],
  ['a later page whose next is 257 characters', (root, f) => later(root, f, { next: 'a'.repeat(257) })],
  ['a later page whose next is a number', (root, f) => later(root, f, { next: 7 })],
  ['a later page that hands back a token it gave before', (root, f) => later(root, f, { next: 't1' })],
  ['a later page that is an array', () => []],
  ['a later page that is null', () => null],
];

async function invalidPage(what, page2, { firstNext = 't1' } = {}) {
  const { b, f, r, root } = await storedThread();
  try {
    const kept = stored(b, root);
    paged(f, root, (after) => (after === null ? ok({ ...first(root, f), next: firstNext }) : ok(page2(root, f))));
    const s = await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(reasonOf(s), ['ok', 'thread_invalid'], `${what}: ${s.out} ${s.err}`);
    assert.deepStrictEqual(aside(b), [[root, 'invalid']], what);
    assert.deepStrictEqual(stored(b, root), kept, `${what}: the stored thread stays`);
    return f.afters;
  } finally { await f.close(); }
}

test('Part D R-BOUND-3 A2 a later page that is not a thread page sets the root aside as invalid and keeps the stored thread', async () => {
  for (const [what, page2] of NOT_A_PAGE) assert.deepStrictEqual(await invalidPage(what, page2), [null, 't1'], `${what}: no read after it`);
});

test('Part D R-BOUND-3 a page-1 next that is not a token sets the root aside as invalid, with no second read', async () => {
  for (const bad of ['not a token!', 'a'.repeat(257), '', 7, null]) {
    const afters = await invalidPage(`page 1 next ${JSON.stringify(bad)}`, () => { throw new Error('no later read'); }, { firstNext: bad });
    assert.deepStrictEqual(afters, [null], `page 1 next ${JSON.stringify(bad)}: no later read`);
  }
  // 256 characters of the token set is a token.
  const { b, f, r, root } = await storedThread();
  try {
    const long = `${'A'.repeat(250)}._~-09`;
    paged(f, root, (after) => (after === null ? ok({ ...first(root, f), next: long }) : ok(later(root, f))));
    assert.deepStrictEqual(reasonOf(await cli(b, ['sync'], {}, r)), ['ok', null]);
    assert.deepStrictEqual(f.afters, [null, long], 'a 256-character token is followed');
  } finally { await f.close(); }
});

test('Part D R-BOUND-3 a thread that never ends is set aside as invalid after 1,000 pages', async () => {
  const { b, f, r, root } = await storedThread();
  try {
    paged(f, root, (after) => ok(after === null ? { ...first(root, f), next: 'p0' } : later(root, f, { next: `p${Number(after.slice(1)) + 1}` })));
    const s = await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(reasonOf(s), ['ok', 'thread_invalid'], `${s.out} ${s.err}`);
    assert.deepStrictEqual(aside(b), [[root, 'invalid']]);
    assert.ok(f.afters.length >= 1000 && f.afters.length <= 1002, `about 1,000 pages read: ${f.afters.length}`);
  } finally { await f.close(); }
});

test('Part D R-BOUND-3 a 400 on a later page reads the thread again from page 1, once', async () => {
  const { b, f, r, root, r1, r2 } = await storedThread();
  try {
    paged(f, root, (after, n) => {
      if (after === null) return ok({ ...first(root, f), replies: [r1], next: n === 0 ? 'old' : 'new' });
      if (after === 'old') return { status: 400, body: errorBody('usage') };
      return ok(later(root, f, { replies: [r2] }));
    });
    const s = await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(reasonOf(s), ['ok', null], `${s.out} ${s.err}`);
    assert.deepStrictEqual(f.afters, [null, 'old', null, 'new'], 'page 1 again, then its own next');
    assert.deepStrictEqual(stored(b, root).replies, [r1.id, r2.id].sort());
    assert.deepStrictEqual([aside(b), dirty(b)], [[], []]);
  } finally { await f.close(); }
});

test('Part D R-BOUND-3 a second 400 leaves the root dirty and the stored thread kept, and the board ok with no reason', async () => {
  const { b, f, r, root } = await storedThread();
  try {
    const kept = stored(b, root);
    paged(f, root, (after) => (after === null ? ok({ ...first(root, f, { message: { text: 'not stored' } }), next: 't1' }) : { status: 400, body: errorBody('usage') }));
    const s = await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(reasonOf(s), ['ok', null], `${s.out} ${s.err}`);
    assert.deepStrictEqual(f.afters, [null, 't1', null, 't1'], 'one restart, no more');
    assert.deepStrictEqual([stored(b, root), aside(b), dirty(b)], [kept, [], [root]], 'the stored thread stays, and the root stays dirty');
    // The next sync tries it again.
    f.afters = [];
    await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(f.afters, [null, 't1', null, 't1'], 'the next sync reads it again');
  } finally { await f.close(); }
});

test('Part D R-BOUND-3 a later page over 20 MiB sets the root aside as too_large', async () => {
  const { b, f, r, root } = await storedThread();
  try {
    const kept = stored(b, root);
    const pad = overCap();
    paged(f, root, (after) => ok(after === null ? { ...first(root, f), next: 't1' } : later(root, f, { pad })));
    const s = await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(reasonOf(s), ['ok', 'thread_too_large'], `${s.out} ${s.err}`);
    assert.deepStrictEqual([aside(b), stored(b, root)], [[[root, 'too_large']], kept]);
  } finally { await f.close(); }
});

test('Part D R-BOUND-3 a read whose pages are each under 20 MiB but over it in all sets the root aside as too_large', async () => {
  const { b, f, r, root } = await storedThread();
  try {
    const kept = stored(b, root);
    // Six pages of about 4 MiB each: 40 replies of 100 KiB on each page, about 24 MiB in all.
    const page = (k) => Array.from({ length: 40 }, (_, i) => msg(`${k}.${i} ${'x'.repeat(100 * 1024)}`, { re: root, replyTo: root }));
    paged(f, root, (after) => {
      if (after === null) return ok({ ...first(root, f), replies: page(0), next: 'p1' });
      const k = Number(after.slice(1));
      return ok(later(root, f, { replies: page(k), ...(k < 5 ? { next: `p${k + 1}` } : {}) }));
    });
    const s = await cli(b, ['sync'], {}, r);
    assert.deepStrictEqual(reasonOf(s), ['ok', 'thread_too_large'], `${s.out.slice(0, 400)} ${s.err}`);
    assert.deepStrictEqual([aside(b), stored(b, root)], [[[root, 'too_large']], kept], 'set aside, and the stored thread stays');
  } finally { await f.close(); }
});

test('Part D R-BOUND-3 a 404 or 409 on a later page drops the thread, as on page 1', async () => {
  for (const [status, body] of [[404, errorBody('message_not_found')], [409, errorBody('message_moved', { location: `example:ops:x` })]]) {
    const { b, f, r, root } = await storedThread();
    try {
      paged(f, root, (after) => (after === null ? ok({ ...first(root, f), next: 't1' }) : { status, body }));
      const s = await cli(b, ['sync'], {}, r);
      assert.strictEqual(boardOf(s)?.status, 'ok', `${status}: ${s.out}`);
      assert.deepStrictEqual(stored(b, root), { root: [], replies: [], task: [], links: [] }, `${status}: the thread is dropped`);
    } finally { await f.close(); }
  }
});

test('Part D R-BOUND-3 a 403 or another status on a later page sets the board status as on page 1', async () => {
  for (const [status, body] of [[403, errorBody('forbidden')], [500, errorBody('internal')], [503, errorBody('unavailable')]]) {
    const statusOf = async (onPage1) => {
      const { b, f, r, root } = await storedThread();
      try {
        paged(f, root, (after) => (onPage1 || after !== null ? { status, body } : ok({ ...first(root, f), next: 't1' })));
        return reasonOf(await cli(b, ['sync'], {}, r));
      } finally { await f.close(); }
    };
    const [p1, p2] = [await statusOf(true), await statusOf(false)];
    assert.notDeepStrictEqual(p1, ['ok', null], `${status} on page 1 sets a status`);
    assert.deepStrictEqual(p2, p1, `${status} on a later page sets what it sets on page 1`);
  }
});

test('Part D R-BOUND-3 a later page that hangs is the time-out of page 1', async () => {
  const statusOf = async (onPage1) => {
    const { b, f, r, root } = await storedThread();
    try {
      paged(f, root, (after) => (onPage1 || after !== null ? HANG : ok({ ...first(root, f), next: 't1' })));
      return reasonOf(await cli(b, ['sync'], { WAYSTONE_NET_TIMEOUT_MS: '300' }, r));
    } finally { await f.close(); }
  };
  assert.deepStrictEqual(await statusOf(false), await statusOf(true));
});
