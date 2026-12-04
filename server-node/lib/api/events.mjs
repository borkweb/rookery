// events.mjs — GET /events and GET /events/head (R-EVT-2 to R-EVT-13, R-PERM-5, R-LINK-6, R-LABEL-6).
//
// One server-wide order: an event's position is its cursor `c<pos>` (R-EVT-2, R-TIME-3). A pull reads the head and
// its page in one snapshot, so the page and its cursor agree (R-EVT-4). A long-poll holds no transaction while it
// waits; each commit wakes it to read again (R-EVT-7).
import { labelSql } from '../labels.mjs';
import { fail, usage } from '../errors.mjs';
import { BOARD_RE } from '../config.mjs';
import { boardRow, CURSOR_RE, cursorOf, eventOf, MESSAGE_ID_RE, notHiddenSql, permissionsOf, posOf } from '../model.mjs';
import { jsonBytes, pageBudget } from '../pages.mjs';
import { CHANNEL_FILTER_RE, labelFilters } from './messages.mjs';
import { nextLapse, recordLapses } from '../tasks.mjs';

const TYPE_RE = /^[a-z]+(\.[a-z_]+)+$/;
const INT_RE = /^(0|[1-9][0-9]{0,15})$/;
// A pull scans the log to the head in windows of SCAN_WINDOW positions, each one indexed query (B1R-3). It always
// reaches the head or a full page, so the cursor and more keep R-EVT-4's meaning; a long-poll's wake scans only the
// positions after its last empty page.
export const SCAN_WINDOW = 5000;

const list = (v) => (v ? v.split(',').filter((x) => x !== '') : []);

function readable(ctx, cache, board) {
  if (!cache.has(board)) cache.set(board, !!boardRow(ctx.store, board) && permissionsOf(ctx.store, board, ctx.person).read);
  return cache.get(board);
}

// The WHERE clause of a pull, every filter in SQL. Rows of a board the person cannot read come only through ids, and
// the narrowing filters (channel, re, label) never match them, so they cannot probe hidden content.
function filterSql(ctx, a) {
  const where = [];
  const params = [];
  const select = [];
  if (a.boards.length) { select.push(`e.board IN (${a.boards.map(() => '?').join(', ')})`); params.push(...a.boards); }
  // An ids entry names a board and an ID; it matches only while the message is on that board (B1R-8).
  const ids = a.ids.filter(({ board, id }) => ctx.store.get('SELECT 1 FROM messages WHERE id = ? AND board = ?', id, board)).map((x) => x.id);
  if (ids.length) {
    const ph = ids.map(() => '?').join(', ');
    select.push(`e.root_id IN (${ph})`, `e.message_id IN (${ph})`);
    params.push(...ids, ...ids);
  }
  if (!select.length) return null;
  where.push(`(${select.join(' OR ')})`);
  if (a.types.length) { where.push(`e.type IN (${a.types.map(() => '?').join(', ')})`); params.push(...a.types); }
  if (a.channel || a.re || a.labels.length) {
    const open = ctx.store.all('SELECT name FROM boards').map((r) => r.name).filter((b) => permissionsOf(ctx.store, b, ctx.person).read);
    if (!open.length) return null;
    where.push(`e.board IN (${open.map(() => '?').join(', ')})`);
    params.push(...open);
  }
  if (a.channel) {
    if (a.channel.endsWith('/')) {
      where.push('(e.channel = ? OR substr(e.channel, 1, ?) = ?)');
      params.push(a.channel.slice(0, -1), [...a.channel].length, a.channel);
    } else {
      where.push('e.channel = ?');
      params.push(a.channel);
    }
  }
  if (a.re) { where.push('e.root_id = ?'); params.push(a.re); }
  // R-LABEL-6: each key equals its value on the message itself (as stored right after the event) or on its root now.
  // Label keys match ^[a-z0-9][a-z0-9_.-]{0,63}$, and the JSON path is a parameter. R-SHARE-15: the stored message's
  // labels are matched only when the reader can see it, so a filter cannot probe a hidden reply's labels (its events
  // reach the reader as stubs). The root is never hidden, so its labels match as before. The other narrowing filters
  // match only what the reader already sees of a hidden reply: types (its stubs keep their type), channel and re (the
  // root's, which an ids pull of the root shows with the stubs).
  for (const [k, v] of a.labels) {
    where.push(`e.message IS NOT NULL AND ((json_extract(e.message, ?) = ? AND ${notHiddenSql('e.message_id')}) OR ${labelSql('m.seq')})`);
    params.push(`$.labels."${k}"`, v, ctx.person ?? '', ctx.person ?? '', k, v);
  }
  return { sql: `SELECT e.pos AS pos, e.board AS board FROM events e LEFT JOIN messages m ON m.id = e.root_id WHERE e.pos > ? AND e.pos <= ? AND ${where.join(' AND ')} ORDER BY e.pos LIMIT ?`, params };
}

// One page of matching events after `after`, read in one snapshot. Applies the checks of step 9 first: a position the
// server never reached is 400 usage (R-EVT-5); a position below the watermark of deleted events, or one whose next
// event is older than the retention, is 410 cursor_expired (R-EVT-13). `scanFrom` is a position at or after `after`
// up to which the caller already knows that nothing matches: a long-poll passes the head of its last empty page, so a
// wake scans only the new events (B1R-3).
export function readPage(ctx, a, scanFrom = null) {
  return ctx.store.read(() => {
    const head = ctx.store.head();
    const base = Number(ctx.store.meta('base', '0'));
    const watermark = Number(ctx.store.meta('watermark', '0'));
    const after = a.after ?? base;
    if (after > head) usage(`the cursor ${cursorOf(after)} names a position this server never reached`, 'use a cursor that this server returned');
    const expired = (message) => fail('cursor_expired', message, "read the boards again and continue from the read's cursor");
    if (after < watermark) expired(`events after the cursor ${cursorOf(after)} were deleted`);
    const first = ctx.store.get('SELECT created_at FROM events WHERE pos > ? ORDER BY pos LIMIT 1', after);
    const retention = ctx.state.limits.eventRetentionMs;
    if (first && ctx.clock.now() - Number(first.created_at) > retention) expired(`the cursor ${cursorOf(after)} is older than this server keeps events (${Math.round(retention / 86400000)} days)`);

    const q = filterSql(ctx, a);
    const start = Math.max(after, scanFrom ?? after);
    const cache = new Map(a.boards.map((b) => [b, true]));
    // The matching positions first; each event is read whole when it joins the page, so a page that ends early at
    // 4 MiB reads one event past it (R-BOUND-1, R-BOUND-8). Ending early, the page carries more: true and its last
    // event's cursor, so the tail is the longer of that cursor and the head's, less the two quotes that the
    // envelope's empty cursor counts, plus one byte for more: false.
    const out = [];
    const budget = pageBudget({ events: out, cursor: '', more: true });
    const headLen = jsonBytes(cursorOf(head));
    let found = 0;
    let full = false;
    let from = start;
    while (q && from < head && found <= a.limit && !full) {
      const to = Math.min(head, from + SCAN_WINDOW);
      for (const r of ctx.store.all(q.sql, from, to, ...q.params, a.limit + 1 - found)) {
        found++;
        if (out.length === a.limit) break;
        const ev = eventOf(ctx, ctx.store.get('SELECT * FROM events WHERE pos = ?', r.pos), { readable: readable(ctx, cache, r.board) });
        if (!budget.take([['events', ev]], Math.max(jsonBytes(ev.cursor), headLen) - 1)) { full = true; break; }
        out.push(ev);
      }
      from = to;
    }
    if (full || found > a.limit) return { events: out, cursor: out.at(-1).cursor, more: true };
    return { events: out, cursor: cursorOf(head), more: false };
  });
}

// R-LEASE-5: the boards a waiting pull covers: those in boards, and the boards of the ids messages that the person can
// read. A pull never records a lapse on a board the person cannot read (DEFAULT D-10).
function coveredBoards(ctx, a) {
  const out = new Set(a.boards);
  for (const { board, id } of a.ids) {
    if (out.has(board)) continue;
    if (ctx.store.get('SELECT 1 FROM messages WHERE id = ? AND board = ?', id, board) && permissionsOf(ctx.store, board, ctx.person).read) out.add(board);
  }
  return [...out];
}

export const routes = [
  {
    name: 'pullEvents',
    method: 'GET',
    path: /^\/events$/,
    // A pull that may wait counts against the person's limit of open long-polls (http.mjs, step 4).
    waits: (query) => !['', '0'].includes(query.get('wait') ?? ''),
    // Step 6 for the boards parameter: a board the person cannot read is 403 (R-EVT-6). An unknown board is 403 too,
    // as R-SEARCH-2 answers for search, so the answer does not show which boards exist.
    access(ctx, input) {
      const boards = list(input.query.get('boards'));
      for (const b of boards) {
        if (!BOARD_RE.test(b) || !boardRow(ctx.store, b) || !permissionsOf(ctx.store, b, ctx.person).read) fail('forbidden', `${ctx.person} cannot read ${b}`, null);
      }
    },
    args(ctx, { query: q }) {
      const boards = [...new Set(list(q.get('boards')))];
      const seen = new Set();
      const ids = list(q.get('ids')).map((ref) => {
        const parts = ref.split(':');
        if ((parts.length !== 2 && parts.length !== 3) || !MESSAGE_ID_RE.test(parts.at(-1)) || !BOARD_RE.test(parts.at(-2))) usage(`ids takes qualified message IDs: ${JSON.stringify(ref.slice(0, 80))}`, 'send <server>:<board>:<id> or <board>:<id>');
        if (parts.length === 3 && parts[0] !== ctx.state.serverName) fail('cross_server_reference', `${ref} names another server`, `references stay on server ${ctx.state.serverName}`);
        return { board: parts.at(-2), id: parts.at(-1) };
      }).filter(({ board, id }) => !seen.has(`${board}:${id}`) && seen.add(`${board}:${id}`));
      if (!boards.length && !ids.length) usage('GET /events needs boards or ids', 'send boards=<a,b> or ids=<server:board:id>');
      const types = list(q.get('types'));
      for (const t of types) if (!TYPE_RE.test(t)) usage(`invalid event type ${JSON.stringify(t.slice(0, 80))}`);
      const channel = q.get('channel') || null;
      if (channel !== null && !CHANNEL_FILTER_RE.test(channel)) fail('invalid_channel', `invalid channel filter ${JSON.stringify(channel.slice(0, 80))}`, 'a channel, or a channel with a trailing / for its subtree');
      const re = q.get('re') || null;
      if (re !== null && !MESSAGE_ID_RE.test(re)) usage('re takes a message id');
      const labels = labelFilters(q);
      let after = null;
      if (q.has('after')) {
        const raw = q.get('after');
        if (!CURSOR_RE.test(raw)) usage(`${JSON.stringify(raw.slice(0, 80))} is not a cursor of this server`, 'use a cursor that this server returned');
        after = posOf(raw);
      }
      const int = (name, fallback, min) => {
        if (!q.has(name)) return fallback;
        const raw = q.get(name);
        if (!INT_RE.test(raw) || Number(raw) < min) usage(`${name} must be an integer of at least ${min}`);
        return Number(raw);
      };
      const limit = Math.min(int('limit', 100, 1), ctx.state.limits.maxPageSize);
      const wait = Math.min(int('wait', 0, 0), ctx.state.limits.maxWaitMs);
      return { boards, ids, types, channel, re, labels, after, limit, wait };
    },
    async run(ctx, a) {
      // A pull without wait writes nothing (R-LEASE-5); a waiting pull records the lapses it covers first.
      const covered = a.wait > 0 ? coveredBoards(ctx, a) : [];
      await recordLapses(ctx, covered);
      let page = readPage(ctx, a);
      if (page.events.length || page.more || a.wait <= 0) return { status: 200, body: page };
      // R-EVT-7: hold the request until a matching event commits or min(wait, maxWaitMs) passes, in real time. Each wake
      // scans only past the head of the last empty page; `after` still decides the 410 checks.
      const deadline = Date.now() + a.wait;
      for (;;) {
        const left = deadline - Date.now();
        if (left <= 0) break;
        // Wake at the earliest lapse on the covered boards, and record it (R-LEASE-5). The clock sets the value only; a
        // frozen clock has no lapse to wait for in real time (R-LEASE-8).
        const at = ctx.clock.frozen ? null : nextLapse(ctx.store, covered);
        const why = await ctx.app.notifier.wait(at === null ? left : Math.min(left, Math.max(0, at - ctx.clock.now()) + 1), ctx.signal);
        // The client left, or the server is closing: answer with the last page and read nothing more.
        if (why === 'abort') return { status: 200, body: page };
        await recordLapses(ctx, covered);
        page = readPage(ctx, a, posOf(page.cursor));
        if (page.events.length || page.more) return { status: 200, body: page };
      }
      return { status: 200, body: readPage(ctx, a, posOf(page.cursor)) };
    },
  },
  {
    name: 'eventsHead',
    method: 'GET',
    path: /^\/events\/head$/,
    run: (ctx) => ({ status: 200, body: { cursor: cursorOf(ctx.store.head()) } }),
  },
];
