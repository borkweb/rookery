// W2-2 pull: what lets a pull run. The capability (R-VER-C8, G26), the name check before the first contact
// (R-ROUTE-C10, G3), the headers of each pull request, the marks (R-VER-C4) and the transport back-off (G22).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorBody, HANG, refusal } from './fakeserver.mjs';
import { ALICE, briefJson, serverOf, writeRouting } from './testkit.mjs';
import { KEY, T0, WEB, at, box, cli, pulledOf, boardOf, snapFake, keys } from './test_pull_kit.mjs';

const route = (e) => `${e.method} ${e.path.split('?')[0]}`;
const unavailable = () => ({ status: 503, body: errorBody('unavailable') });

test('W2-2 C15 R-VER-C8 no snapshot without board-snapshot', async () => {
  const { b, f, r } = await box({ snapshot: false });
  try {
    const w = await cli(b, ['post', 'c15', 'one'], {}, r);
    assert.strictEqual(w.result?.state, 'sent', `${w.out} ${w.err}`);
    const s = await cli(b, ['sync'], {}, r);
    assert.strictEqual(s.code, 0, `${s.out} ${s.err}`);
    assert.deepStrictEqual(f.log.map(route).filter((x) => x !== 'GET /meta' && x !== 'POST /batch'), [], 'a server without board-snapshot gets only /meta and /batch');
    const p = pulledOf(s);
    assert.ok(p?.boards?.some((x) => x.board === WEB), `the routed board is reported: ${s.out}`);
    for (const x of p.boards) assert.deepStrictEqual([x.board, x.status, x.reason], [x.board, 'capability_missing', 'board-snapshot']);
  } finally { await f.close(); }
});

test('W2-2 C16 R-ROUTE-C10 a follow-only server is checked first', async () => {
  for (const [what, name, ok] of [['the name matches', 'other', true], ['the name does not match', 'someone-else', false]]) {
    const { b, f, r } = await box();
    const g = await snapFake({ name, boards: ['ops'] });
    try {
      writeRouting(b, {
        servers: { example: { url: f.url, token: 'env:WAYSTONE_TOKEN' }, other: { url: g.url, token: 'env:WAYSTONE_TOKEN' } },
        projects: [{ remotes: [KEY], server: 'example', board: WEB }],
      });
      const fo = await cli(b, ['follow', 'other:ops']);
      assert.strictEqual(fo.code, 0, `${what}: follow: ${fo.out} ${fo.err}`);
      assert.deepStrictEqual(g.log, [], `${what}: follow runs no network`);
      await cli(b, ['sync'], {}, r);
      assert.ok(g.log.length >= 1, `${what}: sync contacts the followed server`);
      assert.strictEqual(route(g.log[0]), 'GET /meta', `${what}: the first request is GET /meta`);
      if (ok) assert.ok(g.snapshots('ops').length >= 1, `${what}: the snapshot follows the check: ${g.log.map(route)}`);
      else assert.deepStrictEqual(g.log.map(route), ['GET /meta'], `${what}: nothing follows a name mismatch`);
    } finally { await f.close(); await g.close(); }
  }
});

test('W2-2 C17 R-ROUTE-C9 pull headers: contract 0.4.0 and the bearer token, never wait or an agent', async () => {
  const { b, f, r } = await box();
  try {
    const root = f.post(WEB, { text: 'a task root' });
    await cli(b, ['sync'], {}, r);
    f.setTask(WEB, root.id, { state: 'completed', owner: 'bob', for: null, needs: [], claim: null, leaseMs: 1800000, result: null, reason: null, blockKind: null, requireVerified: false }, 'task.completed', { result: null });
    await cli(b, ['sync'], {}, r);
    const pulls = f.log.filter((e) => !['GET /meta', 'POST /batch'].includes(route(e)));
    for (const [kind, n] of [['snapshot', f.snapshots(WEB).length], ['events', f.pulls(WEB).length], ['thread read', f.threadReads(WEB).length], ['inbox', f.inboxReads().length]]) assert.ok(n >= 1, `a ${kind} request was sent: ${f.log.map(route)}`);
    for (const e of pulls) {
      const what = `${e.method} ${e.path}`;
      assert.strictEqual(e.headers['waystone-contract'], '0.4.0', what);
      assert.strictEqual(e.headers.authorization, `Bearer ${ALICE}`, what);
      assert.strictEqual(e.headers['waystone-agent'], undefined, what);
      assert.strictEqual(f.query(e).get('wait'), null, what);
    }
  } finally { await f.close(); }
});

test('W2-2 C26 R-VER-C4 no pull while marked', async () => {
  const { b, f, r } = await box();
  try {
    f.answer = (e) => {
      if (e.path !== '/batch') return null;
      f.meta.contract = { minimum: '0.5.0', current: '0.6.0' };
      return refusal({ upgrade: 'client' });
    };
    const w = await cli(b, ['post', 'c26', 'refused'], at(T0), r);
    assert.strictEqual(w.result?.reason, 'upgrade_required', `${w.out} ${w.err}`);
    f.clear();
    const s = await cli(b, ['sync'], at(T0 + 10_000), r);
    assert.deepStrictEqual(f.log, [], 'no request before the check is due');
    assert.deepStrictEqual(pulledOf(s), { boards: [], inbox: 'marked' }, s.out);
  } finally { await f.close(); }
});

test('W2-2 C28 R-VER-C4 no pull in back-off; a pull failure starts it', async () => {
  const { b, f, r } = await box();
  try {
    f.post(WEB, { text: 'first' });
    const s1 = await cli(b, ['sync'], at(T0), r);
    assert.strictEqual(boardOf(s1)?.status, 'ok', s1.out);
    f.post(WEB, { text: 'second' });
    f.answer = (e) => (e.path.startsWith('/events') ? unavailable() : null);
    await cli(b, ['sync'], at(T0 + 1000), r);
    assert.ok(f.pulls(WEB).length >= 2, 'sync 2 pulled the board');
    f.answer = null;
    f.clear();
    const w = await cli(b, ['post', 'c28', 'in the back-off'], at(T0 + 2000), r);
    assert.deepStrictEqual([w.code, w.result?.state, w.result?.reason], [0, 'queued', 'backoff'], `${w.out} ${w.err}`);
    assert.deepStrictEqual(f.log, [], 'the next write makes no request');
    const s3 = await cli(b, ['sync'], at(T0 + 3000), r);
    assert.deepStrictEqual(f.log, [], 'a plain sync in the back-off makes no request');
    assert.deepStrictEqual(keys(pulledOf(s3)), ['boards', 'inbox'], s3.out);
  } finally { await f.close(); }
});

test('W2-2 C26 C28 R-VER-C4 a mark or back-off that this sync\'s /batch starts stops its pull', async () => {
  const HOUR = 3_600_000;
  const cases = [
    ['426 upgrade_required', () => refusal({ upgrade: 'client' }), 'marked'],
    ['429', () => ({ status: 429, body: errorBody('rate_limited') }), 'unreachable'],
    ['503', unavailable, 'unreachable'],
  ];
  for (const [what, answer, inbox] of cases) {
    const { b, f, r } = await box();
    try {
      f.post(WEB, { text: 'copied' });
      const s1 = await cli(b, ['sync'], at(T0), r);
      assert.strictEqual(boardOf(s1)?.status, 'ok', `${what}: the first sync makes a copy: ${s1.out} ${s1.err}`);
      f.answer = (e) => (route(e) === 'POST /batch' ? HANG : null);
      const q = await cli(b, ['post', 'c26', what], { ...at(T0 + 1000), WAYSTONE_NET_TIMEOUT_MS: '500' }, r);
      assert.strictEqual(q.result?.state, 'queued', `${what}: ${q.out} ${q.err}`);
      f.answer = (e) => (route(e) === 'POST /batch' ? answer() : null);
      f.clear();
      const s = await cli(b, ['sync'], at(T0 + HOUR), r);
      const i = f.log.findIndex((e) => route(e) === 'POST /batch');
      assert.ok(i >= 0, `${what}: the sync sent the queued op: ${f.log.map(route)}`);
      const pulls = f.log.slice(i + 1).filter((e) => /^\/events|\/snapshot$|\/messages\/|^\/inbox/.test(e.path.split('?')[0]));
      assert.deepStrictEqual(pulls.map(route), [], `${what}: no pull request after the /batch`);
      assert.deepStrictEqual(pulledOf(s), { boards: [], inbox }, `${what}: ${s.out} ${s.err}`);
    } finally { await f.close(); }
  }
});

test('W2-2 C28 R-VER-C7 a deprecation mark does not stop a pull', async () => {
  const { b, f, r } = await box();
  try {
    f.headers.Deprecation = '@1796083200';
    const w = await cli(b, ['post', 'c28', 'deprecated'], {}, r);
    assert.strictEqual(w.result?.state, 'sent', `${w.out} ${w.err}`);
    assert.ok(serverOf(briefJson(b, {}, r), 'example').marks.some((m) => m.kind === 'deprecation'), 'the deprecation mark is set');
    f.clear();
    const s = await cli(b, ['sync'], {}, r);
    assert.ok(f.snapshots(WEB).length + f.pulls(WEB).length >= 1, `the board is pulled: ${f.log.map(route)}`);
    assert.strictEqual(boardOf(s)?.status, 'ok', s.out);
  } finally { await f.close(); }
});

