// bounds_mcp.mjs — the resource bounds of the MCP endpoint, timed at full size (the B4/B5 brief's first ruling; see
// the README, "Resource bounds (B5)"): the request size, the sessions of one person, the fan-out of one tool call, the
// waits that waystone_events holds, and the card read of waystone_brief. As in bounds_tasks.mjs, no assertion is a fixed
// number of milliseconds, except a hang guard of 5 s:
//   - each timed case is the median of 3 runs, set against a baseline in the same run, the median of 5 runs of the
//     same request at a tenth of the size, within the growth it expects;
//   - work that runs in chunks must let a GET /meta answer in under half of its own time;
//   - every other GET /meta sent beside a request must answer.
// The statements whose work grows with stored rows are pinned by their query plan here too. npm run test:bounds runs
// this file alone; it is not in the parallel test:server glob.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { MAX_JSON_BYTES, MAX_WAITS_PER_PERSON } from './lib/http.mjs';
import { MAX_ATTACHMENTS, MAX_PROOF_ITEMS } from './lib/proof.mjs';
import { MAX_OPENED_PER_WINDOW, MAX_SESSIONS_PER_PERSON } from './lib/sessions.mjs';
import { BRIEF_CARD_SCAN } from './lib/tools.mjs';
import { client, CONTROL, mcpClient, scratchDir, sleep, spawnServer, start, testModeConfig } from './testkit.mjs';

const HANG_MS = 5000; // a hang guard only
const FLOOR_MS = 10; // a baseline below this counts as this, so that timer noise on a fast request is not a ratio
const BASE_RUNS = 5;
const CASE_RUNS = 3;
const BIG = 20 * BRIEF_CARD_SCAN; // messages with repo=big; repo=small has a tenth of them
const T0 = Date.parse('2030-01-01T00:00:00.000Z');

let dir;
let srv;
let m;

// Copies the message src (its row and label rows) n times in two statements. Returns nothing.
function cloneMessages(store, src, n, prefix) {
  const top = Number(store.get('SELECT MAX(seq) AS s FROM messages').s);
  store.run(
    `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ?)
     INSERT INTO messages (id, board, channel, text, by, created_at) SELECT printf('msg_%s%08d', ?, i), m.board, m.channel, m.text, m.by, m.created_at FROM c, messages m WHERE m.id = ? ORDER BY i`,
    n, prefix, src,
  );
  const seq = store.get('SELECT seq FROM messages WHERE id = ?', src).seq;
  store.run('INSERT INTO message_labels (msg, key, kv) SELECT n.seq, l.key, l.kv FROM messages n, message_labels l WHERE n.seq > ? AND l.msg = ? ORDER BY n.seq, l.rowid', top, seq);
}

// The query plan of each statement that store runs inside fn, as text.
function plansOf(store, fn) {
  store.trace = [];
  try {
    fn();
    return store.trace.map(([sql, args]) => store.all(`EXPLAIN QUERY PLAN ${sql}`, ...args).map((r) => r.detail).join(' | '));
  } finally {
    store.trace = null;
  }
}

before(async () => {
  dir = scratchDir();
  const s = await start(testModeConfig(dir.dir));
  try {
    assert.equal((await s.reset()).status, 200);
    const post = async (body) => (await s.req('POST', '/boards/alpha/messages', { person: 'alice', body })).body.message.id;
    const card = (repo) => s.req('POST', '/boards/alpha/cards', { person: 'alice', body: { channel: 'cards/x', status: 'done', asked: 'a', did: 'd', next: 'n', repo, proof: [{ kind: 'url', url: 'https://ci.example.test/1' }] } });
    for (const repo of ['big', 'small', 'tiny']) for (let i = 0; i < 5; i++) assert.equal((await card(repo)).status, 201);
    const big = await post({ channel: 'noise/x', text: 'noise', labels: { repo: 'big' } });
    const small = await post({ channel: 'noise/x', text: 'noise', labels: { repo: 'small' } });
    const st = s.app.store;
    st.write(() => {
      cloneMessages(st, big, BIG - 1, 'big');
      cloneMessages(st, small, BIG / 10 - 1, 'sml');
      // dave has opened one session short of the window's cap.
      st.run(
        `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ?)
         INSERT INTO mcp_prefixes (person, prefix, opened_at) SELECT 'dave', printf('%08x', i), ? FROM c`,
        MAX_OPENED_PER_WINDOW - 1, T0,
      );
      // erin is at the cap, for the plan of a refused open.
      st.run(
        `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ?)
         INSERT INTO mcp_prefixes (person, prefix, opened_at) SELECT 'erin', printf('%08x', i), ? FROM c`,
        MAX_OPENED_PER_WINDOW, T0,
      );
    });
    // The statements of an open and of the brief's card read use their indexes, and scan no table.
    const sessionPlans = plansOf(st, () => s.app.sessions.open('carol', 'plan', T0));
    for (const p of sessionPlans) assert.doesNotMatch(p, /SCAN mcp_prefixes(?! USING)/, p);
    assert.ok(sessionPlans.some((p) => /USING (COVERING )?INDEX sqlite_autoindex_mcp_prefixes_1|USING (COVERING )?INDEX mcp_prefixes_opened|PRIMARY KEY/.test(p)), sessionPlans.join('\n'));
    // A refused open past the window cap also reads its oldest row for Retry-After, through mcp_prefixes_opened.
    const refusedPlans = plansOf(st, () => assert.throws(() => s.app.sessions.open('erin', 'plan', T0), (e) => e.reason === 'rate_limited'));
    assert.equal(refusedPlans.length, 3, refusedPlans.join('\n'));
    for (const p of refusedPlans) assert.doesNotMatch(p, /SCAN mcp_prefixes(?! USING)/, p);
    assert.match(refusedPlans[2], /SEARCH mcp_prefixes USING COVERING INDEX mcp_prefixes_opened/, refusedPlans[2]);
    const { callTool } = await import('./lib/tools.mjs');
    st.trace = [];
    await callTool({ app: s.app, person: 'alice', session: { agent: 'mcp:plan:00000000' } }, 'waystone_brief', { board: 'alpha', repo: 'big' });
    const trace = st.trace;
    st.trace = null;
    const cardSql = trace.filter(([sql]) => /message_labels l WHERE l.kv/.test(sql));
    assert.ok(cardSql.length >= 1);
    for (const [sql, args] of cardSql) {
      const plan = st.all(`EXPLAIN QUERY PLAN ${sql}`, ...args).map((r) => r.detail).join(' | ');
      assert.match(plan, /SEARCH l USING (COVERING )?INDEX message_labels_kv/, plan);
      assert.doesNotMatch(plan, /SCAN (m|messages|message_labels)\b(?! USING)/, plan);
    }
  } finally {
    await s.close();
  }
  srv = await spawnServer(testModeConfig(dir.dir), join(dir.dir, 'bounds.json'));
  srv.req = client(srv.url);
  m = mcpClient(srv);
  assert.equal((await srv.req('PUT', '/test/clock', { token: CONTROL, body: { now: new Date(T0).toISOString() } })).status, 200);
});

after(async () => {
  if (srv) {
    const gone = new Promise((r) => { if (srv.child.exitCode !== null) r(); else srv.child.once('exit', r); });
    srv.child.kill('SIGTERM');
    const timer = setTimeout(() => srv.child.kill('SIGKILL'), 3000);
    await gone;
    clearTimeout(timer);
  }
  dir.cleanup();
});

// Sends the request, then a GET /meta 20 ms later. Asserts that GET /meta answers and that the request ends within the
// hang guard. Returns the answer with its time and the time of GET /meta, and prints both.
async function beside(send, what) {
  const t = Date.now();
  const main = send().then((r) => ({ ...r, ms: Date.now() - t }));
  await sleep(20);
  const mt = Date.now();
  const meta = await srv.req('GET', '/meta', { version: null, signal: AbortSignal.timeout(30000) }).then((r) => ({ status: r.status, ms: Date.now() - mt }));
  const r = await main;
  process.stdout.write(`${what}: ${r.status} in ${r.ms} ms; GET /meta ${meta.ms} ms\n`);
  assert.equal(meta.status, 200, `GET /meta beside ${what}`);
  assert.ok(r.ms < HANG_MS, `${what} took ${r.ms} ms, past the hang guard`);
  return { ...r, metaMs: meta.ms };
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

function within(what, cases, bases, k) {
  const [c, b] = [median(cases.map((r) => r.ms)), median(bases.map((r) => r.ms))];
  process.stdout.write(`${what}: median ${c} ms against a baseline of ${b} ms (${(c / Math.max(b, FLOOR_MS)).toFixed(1)}x; at most ${k}x)\n`);
  assert.ok(c <= k * Math.max(b, FLOOR_MS), `${what}: ${c} ms is more than ${k} times the baseline of ${b} ms`);
}

const rpcBody = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const initBody = rpcBody('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bounds', version: '1' } });

describe('the bounds of the MCP endpoint', () => {
  test(`request size: a body of ${MAX_JSON_BYTES} bytes is read and answered; one byte more is 413 request_too_large`, async () => {
    const sid = await m.init('alice');
    const at = JSON.stringify(rpcBody('tools/call', { name: 'waystone_post', arguments: { board: 'alpha', channel: 'size/x', text: '' } }));
    const pad = (n) => at.replace('"text":""', `"text":"${'x'.repeat(n - at.length)}"`);
    const fits = await beside(() => m.rpc('alice', sid, undefined, { raw: pad(MAX_JSON_BYTES) }), `a tools/call of ${MAX_JSON_BYTES} bytes`);
    assert.equal(fits.status, 200);
    assert.match(fits.body.result.content[0].text, /^text_too_long: /, 'the post op refuses text over its limit');
    const over = await beside(() => m.rpc('alice', sid, undefined, { raw: pad(MAX_JSON_BYTES + 1) }), `a tools/call of ${MAX_JSON_BYTES + 1} bytes`);
    assert.deepEqual([over.status, over.body?.reason], [413, 'request_too_large']);
  });

  // No time gate on open: the work that grows with live sessions is an in-memory sweep of at most
  // MAX_SESSIONS_PER_PERSON entries, well under a millisecond, which no ratio over a request can see (a median of a
  // few ms falls to FLOOR_MS). What bounds an open is that cap and the query-plan pin of its mcp_prefixes statements
  // in before(). The last open under the cap and the refused one each have a GET /meta beside them.
  test(`sessions: ${MAX_SESSIONS_PER_PERSON} live sessions of one person, the next is 429 rate_limited`, async () => {
    const open = (person) => srv.req('POST', '/mcp', { version: null, person, body: initBody });
    // A day on, every earlier session of alice is idle and ends: she holds none.
    assert.equal((await srv.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 86400001 } })).status, 200);
    for (let i = 0; i < MAX_SESSIONS_PER_PERSON - 1; i++) assert.equal((await open('alice')).status, 200);
    assert.equal((await beside(() => open('alice'), `an open beside ${MAX_SESSIONS_PER_PERSON - 1} live sessions`)).status, 200);
    const r = await beside(() => open('alice'), `an open beside ${MAX_SESSIONS_PER_PERSON} live sessions`);
    assert.deepEqual([r.status, r.body.error.code, r.body.error.data.reason], [429, -32000, 'rate_limited']);
    assert.equal(r.headers.get('retry-after'), '60');
    assert.equal(r.headers.get('mcp-session-id'), null);
    assert.equal((await open('bob')).status, 200, "alice's cap is hers");
    // A session that went idle frees its place: the cap counts live sessions.
    assert.equal((await srv.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 86400001 } })).status, 200);
    assert.equal((await open('alice')).status, 200);
  });

  test(`sessions opened: ${MAX_OPENED_PER_WINDOW} in the prefix window, the next is 429 rate_limited, with Retry-After until the oldest open leaves the window`, async () => {
    const open = () => srv.req('POST', '/mcp', { version: null, person: 'dave', body: initBody });
    // dave was seeded one short of the cap, at the reset time; the clock has since moved by two days, inside the window.
    const last = await beside(open, `the open that reaches ${MAX_OPENED_PER_WINDOW}`);
    assert.equal(last.status, 200);
    const refused = await beside(open, `an open past ${MAX_OPENED_PER_WINDOW}`);
    assert.deepEqual([refused.status, refused.body.error.data.reason], [429, 'rate_limited']);
    assert.match(refused.body.error.message, new RegExp(`opened ${MAX_OPENED_PER_WINDOW} MCP sessions`));
    // B5 review NIT-3: Retry-After is the time until the oldest row (opened at T0) leaves the window, not a fixed 60 s.
    const { limits } = (await srv.req('GET', '/meta', { version: null })).body;
    const now = Date.parse((await srv.req('GET', '/test/clock', { token: CONTROL })).body.now);
    const wait = Math.ceil((T0 + Math.max(limits.maxCheckoutLeaseMs, limits.idempotencyRetentionMs) - now) / 1000);
    assert.ok(wait > 86400, `the lockout here lasts days: ${wait} s`);
    assert.equal(refused.headers.get('retry-after'), String(wait));
    assert.match(refused.body.error.data.hint, new RegExp(`the next place frees in ${wait} s`));
    assert.equal((await srv.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: (wait - 1) * 1000 } })).status, 200);
    assert.equal((await open()).status, 429, 'a second before Retry-After, still refused');
    assert.equal((await srv.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 1000 } })).status, 200);
    assert.equal((await open()).status, 200, 'at Retry-After, a place is free');
  });

  test(`fan-out: a tool call uploads at most ${MAX_ATTACHMENTS} inline files; ${MAX_ATTACHMENTS + 1}, or ${MAX_PROOF_ITEMS + 1} proof items, store nothing; inline files that fill the body are uploaded in turns, and GET /meta answers in under half the call's time`, async () => {
    const sid = await m.init('bob');
    const item = (i, size = 64) => ({ kind: 'file', contentBase64: Buffer.alloc(size, i + 1).toString('base64'), name: `f${i}.txt` });
    const url = (i) => ({ kind: 'url', url: `https://ci.example.test/${i}` });
    const card = (proof) => m.tool('bob', sid, 'waystone_card', { board: 'alpha', channel: 'cards/x', status: 'done', asked: 'a', did: 'd', proof });
    const files = async (items) => {
      let n = 0;
      for (const it of items) n += (await srv.req('HEAD', `/files/${createHash('sha256').update(Buffer.from(it.contentBase64, 'base64')).digest('hex')}`, { person: 'bob' })).status === 200 ? 1 : 0;
      return n;
    };
    const eleven = Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => item(i));
    assert.match((await card(eleven)).text, new RegExp(`^usage: ${MAX_ATTACHMENTS + 1} inline files; at most ${MAX_ATTACHMENTS}`));
    const many = Array.from({ length: MAX_PROOF_ITEMS + 1 }, (_, i) => (i < MAX_ATTACHMENTS ? item(i) : url(i)));
    assert.match((await card(many)).text, /^invalid_card: /);
    assert.equal(await files(eleven), 0, 'no upload for a list refused for its length');
    const full = Array.from({ length: MAX_PROOF_ITEMS }, (_, i) => (i < MAX_ATTACHMENTS ? item(i) : url(i)));
    const ok = await card(full);
    assert.equal(ok.isError, false, ok.text);
    assert.equal(await files(full.filter((p) => p.contentBase64)), MAX_ATTACHMENTS);
    // The largest inline call: as many items of maxInlineFileBytes as the body holds.
    const most = (await srv.req('GET', '/meta', { version: null })).body.limits.maxInlineFileBytes;
    const fit = Math.min(MAX_ATTACHMENTS, Math.floor((MAX_JSON_BYTES - 4096) / (Math.ceil(most / 3) * 4 + 64)));
    const big = Array.from({ length: fit }, (_, i) => item(100 + i, most));
    const body = rpcBody('tools/call', { name: 'waystone_card', arguments: { board: 'alpha', channel: 'cards/x', status: 'done', asked: 'a', did: 'd', proof: big } });
    const r = await beside(() => m.rpc('bob', sid, body), `a card with ${fit} inline files of ${most} bytes`);
    assert.equal(r.status, 200);
    assert.equal(r.body.result.isError, false, r.body.result.content[0].text);
    assert.ok(r.metaMs < r.ms / 2, `GET /meta took ${r.metaMs} ms beside a call of ${r.ms} ms`);
  });

  test(`waits: waystone_events with wait counts against the ${MAX_WAITS_PER_PERSON} open long-polls of a person, shared with GET /events`, async () => {
    const sid = await m.init('carol');
    const headOf = async () => (await srv.req('GET', '/events/head', { person: 'carol' })).body.cursor;
    const after_ = await headOf();
    const ctl = new AbortController();
    const held = Array.from({ length: MAX_WAITS_PER_PERSON }, (_, i) => srv.req('POST', '/mcp', {
      version: null, person: 'carol', signal: ctl.signal, headers: { 'Mcp-Session-Id': sid },
      body: rpcBody('tools/call', { name: 'waystone_events', arguments: { boards: ['beta'], after: after_, wait: 3000 } }, i + 1),
    }).catch(() => null));
    await sleep(300);
    const over = await beside(() => m.tool('carol', sid, 'waystone_events', { boards: ['beta'], after: after_, wait: 3000 }), `waystone_events past ${MAX_WAITS_PER_PERSON} waits`);
    assert.match(over.text, /^rate_limited: /);
    const http = await srv.req('GET', `/events?boards=beta&after=${after_}&wait=1000`, { person: 'carol' });
    assert.deepEqual([http.status, http.body.reason], [429, 'rate_limited'], 'GET /events shares the count');
    assert.equal((await m.tool('carol', sid, 'waystone_events', { boards: ['beta'], after: after_ })).isError, false, 'a pull without wait is not counted');
    const done = await Promise.all(held);
    ctl.abort();
    assert.ok(done.every((r) => r?.status === 200), 'each held call answered after its wait');
    assert.equal((await m.tool('carol', sid, 'waystone_events', { boards: ['beta'], after: after_, wait: 1 })).isError, false, 'the waits were released');
  });

  test(`the brief's cards: it reads at most the newest ${BRIEF_CARD_SCAN} messages of the repo, so over ${BIG} it costs at most 3 times over ${BIG / 10}, and says what it did not read`, async () => {
    const sid = await m.init('alice');
    const brief = (repo) => () => m.rpc('alice', sid, rpcBody('tools/call', { name: 'waystone_brief', arguments: { board: 'alpha', repo } }));
    const tiny = JSON.parse((await brief('tiny')()).body.result.content[0].text);
    assert.equal(tiny.cards.length, 5, 'under the scan, the cards are listed');
    assert.deepEqual(tiny.warnings, []);
    const bases = [];
    for (let i = 0; i < BASE_RUNS; i++) bases.push(await beside(brief('small'), `a brief over ${BIG / 10} messages of its repo`));
    const cases = [];
    for (let i = 0; i < CASE_RUNS; i++) cases.push(await beside(brief('big'), `a brief over ${BIG} messages of its repo`));
    for (const r of [...bases, ...cases]) {
      const b = JSON.parse(r.body.result.content[0].text);
      assert.deepEqual(b.cards, [], 'the cards are older than the scan');
      assert.match(b.warnings.join('\n'), new RegExp(`cards older than the newest ${BRIEF_CARD_SCAN} messages`));
    }
    within(`a brief over ${BIG} messages of its repo`, cases, bases, 3);
  });
});
