// views.mjs — the board views of B4: counts (R-VIEW-1), a task's history (R-VIEW-2), backlinks (R-VIEW-3) and search
// (R-SEARCH-1 to R-SEARCH-3). Each is a read: it writes nothing and records no lapse (R-MSG-13).
import { simpleFold } from '../../../client/lib/casefold.mjs';
import { BOARD_RE } from '../config.mjs';
import { fail, usage } from '../errors.mjs';
import { linkOf, targetOf } from '../links.mjs';
import { assertNotMoved, boardRow, CURSOR_RE, cursorOf, eventOf, messageRow, messageRows, notHiddenSql, permissionsOf, posOf, qualify, visibleRow } from '../model.mjs';
import { jsonBytes, nextTail, pageBudget, pageLimit, pageStart, pageToken } from '../pages.mjs';
import { sharedStateAt } from '../shared.mjs';
import { needTask, taskRow, viewMessage } from '../tasks.mjs';
import { CHANNEL_FILTER_RE, parsePathId } from './messages.mjs';

const STATES = ['waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled'];
// The longest q, in characters (R-SEARCH-1).
export const MAX_QUERY = 200;

const readableBy = (ctx, cache) => (board) => {
  if (!cache.has(board)) cache.set(board, !!boardRow(ctx.store, board) && !!permissionsOf(ctx.store, board, ctx.person).read);
  return cache.get(board);
};

// R-VIEW-1: the task states as reads show them, so a lapsed claim counts as ready and a shared task as its lapses give
// (R-SHARE-3), from aggregate reads through tasks_board_state, tasks_claims, participations_lapse and message_labels_kv.
function counts(ctx) {
  return ctx.store.read(() => {
    const cursor = cursorOf(ctx.store.head());
    const tasks = Object.fromEntries(STATES.map((s) => [s, 0]));
    for (const r of ctx.store.all('SELECT state, COUNT(*) AS n FROM tasks WHERE board = ? GROUP BY state', ctx.board)) tasks[r.state] = Number(r.n);
    const lapsed = Number(ctx.store.get("SELECT COUNT(*) AS n FROM tasks WHERE board = ? AND claim_by IS NOT NULL AND claim_until < ? AND state = 'claimed'", ctx.board, ctx.now).n);
    tasks.claimed -= lapsed;
    tasks.ready += lapsed;
    // R-SHARE-3: a shared task with a lapsed participation counts in the state that recording its lapses gives. One
    // range read of participations_lapse finds them; each costs its own participations and results, at most the cap.
    const shared = ctx.store.all('SELECT DISTINCT task FROM participations WHERE board = ? AND active = 1 AND until < ?', ctx.board, ctx.now);
    for (const { task } of shared) {
      const t = taskRow(ctx.store, task);
      const s = sharedStateAt(ctx.store, t, ctx.now);
      if (s !== t.state) { tasks[t.state] -= 1; tasks[s] += 1; }
    }
    const open = Number(ctx.store.get(
      `SELECT COUNT(*) AS n FROM message_labels l JOIN messages m ON m.seq = l.msg
       WHERE l.kv = (SELECT id FROM label_values WHERE key = 'waystone.inbox' AND value = 'open') AND m.board = ? AND m.deleted = 0`,
      ctx.board,
    ).n);
    return { status: 200, body: { board: ctx.board, tasks, cards: { open }, cursor } };
  });
}

// R-VIEW-2: the events of the task's thread through events_root, oldest first, each as GET /events shows it to this
// person. truncated: pruning removes a prefix of the log, so an event of the thread was deleted exactly when the
// event that created the thread root is gone: the root's message.posted, or the task.created of a task create that
// made the root (its time is the root's).
function history(ctx, a) {
  return ctx.store.read(() => {
    const head = ctx.store.head();
    if (a.after !== null && a.after > head) usage(`the cursor ${cursorOf(a.after)} names a position this server never reached`, 'use a cursor that this server returned');
    const t = needTask(ctx, a);
    const root = messageRow(ctx.store, t.id);
    // Positions first, then each event whole, one at a time, so a page that ends early at 4 MiB reads one event past it.
    const rows = ctx.store.all('SELECT pos FROM events WHERE root_id = ? AND pos > ? ORDER BY pos LIMIT ?', t.id, a.after ?? 0, a.limit + 1);
    const readable = readableBy(ctx, new Map());
    const events = [];
    // R-BOUND-8: a page that ends early carries more: true and its last event's cursor; the tail is the longer cursor,
    // as in readPage (events.mjs).
    const budget = pageBudget({ events, cursor: '', more: true, truncated: false });
    const headLen = jsonBytes(cursorOf(head));
    let more = rows.length > a.limit;
    for (const { pos } of rows.slice(0, a.limit)) {
      const r = ctx.store.get('SELECT * FROM events WHERE pos = ?', pos);
      const ev = eventOf(ctx, r, { readable: readable(r.board) });
      if (!budget.take([['events', ev]], Math.max(jsonBytes(ev.cursor), headLen) - 1)) { more = true; break; }
      events.push(ev);
    }
    let truncated = false;
    if (Number(ctx.store.meta('watermark', '0')) > 0) {
      const first = ctx.store.get('SELECT type, message_id, created_at FROM events WHERE root_id = ? ORDER BY pos LIMIT 1', t.id);
      const created = first && first.message_id === t.id
        && (first.type === 'message.posted' || (first.type === 'task.created' && Number(first.created_at) === Number(root.created_at)));
      truncated = !created;
    }
    return { status: 200, body: { events, cursor: more ? events.at(-1).cursor : cursorOf(head), more, truncated } };
  });
}

// R-VIEW-3: the links to a message, oldest first, through links_to. A source board the person cannot read gives no
// link and the stub of the source, which says nothing more than its status.
function backlinks(ctx, a) {
  return ctx.store.read(() => {
    const cursor = cursorOf(ctx.store.head());
    const row = a.id ? visibleRow(ctx, a.id) : null;
    assertNotMoved(ctx, row, ctx.board);
    if (!row || row.board !== ctx.board) fail('message_not_found', `no message ${a.raw} on ${ctx.board}`, 'check the id');
    const after = a.page === null ? 0 : pageStart(ctx.store, 'backlinks', row.id, a.page);
    const rows = ctx.store.all('SELECT l.*, m.board AS board FROM links l JOIN messages m ON m.id = l.from_id WHERE l.to_id = ? AND l.seq > ? ORDER BY l.seq LIMIT ?', row.id, after, a.limit + 1);
    const cache = new Map();
    const readable = readableBy(ctx, cache);
    const items = [];
    // R-BOUND-7: a page that ends early at 4 MiB carries the next of its last backlink; the envelope's next is null.
    const budget = pageBudget({ backlinks: items, next: null, cursor });
    let last = rows.length > a.limit ? Number(rows[a.limit - 1].seq) : null;
    for (const l of rows.slice(0, a.limit)) {
      const item = readable(l.board)
        ? { link: linkOf(ctx, l, ctx.person, { readable: cache }), source: targetOf(ctx, messageRow(ctx.store, l.from_id), ctx.person, { readable: cache }) }
        : { link: null, source: targetOf(ctx, messageRow(ctx.store, l.from_id), ctx.person, { stub: true }) };
      if (!budget.take([['backlinks', item]], nextTail(Number(l.seq)) - 12)) { last = Number(items.length ? rows[items.length - 1].seq : after); break; }
      items.push(item);
    }
    const next = last === null ? null : pageToken(ctx.store, 'backlinks', row.id, last);
    return { status: 200, body: { backlinks: items, next, cursor } };
  });
}

// R-SEARCH-1 to R-SEARCH-3: the messages on the boards, newest first, whose folded text holds the folded q. A
// substring has no index, so the read walks the messages newest first by seq (NOT INDEXED: a board index would read
// every message of the boards and sort the hits) inside SQLite, and stops at limit + 1 hits; only hits come into
// JavaScript (see the README, "Resource bounds").
function search(ctx, a) {
  return ctx.store.read(() => {
    const cursor = cursorOf(ctx.store.head());
    const boards = a.boards ?? ctx.store.all('SELECT name FROM boards ORDER BY seq').map((r) => r.name).filter((b) => permissionsOf(ctx.store, b, ctx.person).read);
    if (!boards.length) return { status: 200, body: { hits: [], next: null, cursor } };
    // R-SHARE-15 (8): a reply hidden from this reader is no hit.
    const where = [`board IN (${boards.map(() => '?').join(', ')})`, 'deleted = 0', 'instr(text_fold, ?) > 0', notHiddenSql('messages.id')];
    const params = [...boards, simpleFold(a.q), ctx.person, ctx.person];
    if (a.channel) {
      if (a.channel.endsWith('/')) {
        where.push('(channel = ? OR substr(channel, 1, ?) = ?)');
        params.push(a.channel.slice(0, -1), [...a.channel].length, a.channel);
      } else {
        where.push('channel = ?');
        params.push(a.channel);
      }
    }
    if (a.before !== null) { where.push('seq < ?'); params.push(a.before); }
    // Positions first, then each hit whole, one at a time, so a page that ends early at 4 MiB reads one message past it.
    const rows = ctx.store.all(`SELECT seq FROM messages NOT INDEXED WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`, ...params, a.limit + 1);
    const hits = [];
    // R-BOUND-7: a page that ends early at 4 MiB carries the next of its last hit; the envelope's next is null.
    const budget = pageBudget({ hits, next: null, cursor });
    let last = rows.length > a.limit ? Number(rows[a.limit - 1].seq) : null;
    for (const { seq } of rows.slice(0, a.limit)) {
      const [m] = messageRows(ctx.store, 'SELECT * FROM messages WHERE seq = ?', Number(seq));
      const hit = { ref: qualify(ctx, m.board, m.id), board: m.board, message: viewMessage(ctx, m) };
      if (!budget.take([['hits', hit]], nextTail(Number(seq)) - 12)) { last = Number(hits.length ? rows[hits.length - 1].seq : a.before); break; }
      hits.push(hit);
    }
    const next = last === null ? null : pageToken(ctx.store, 'search', a.query, last);
    return { status: 200, body: { hits, next, cursor } };
  });
}

const codePoints = (s) => { let n = 0; for (const _ of s) n++; return n; };

export const routes = [
  {
    name: 'boardCounts',
    method: 'GET',
    path: /^\/boards\/(?<board>[^/]+)\/counts$/,
    board: 'board',
    perm: 'read',
    run: counts,
  },
  {
    name: 'taskHistory',
    method: 'GET',
    path: /^\/boards\/(?<board>[^/]+)\/tasks\/(?<id>[^/]+)\/history$/,
    board: 'board',
    perm: 'read',
    args(ctx, { params, query: q }) {
      const id = parsePathId(ctx, params.id, ctx.board);
      let after = null;
      if (q.has('after')) {
        if (!CURSOR_RE.test(q.get('after'))) usage(`${JSON.stringify(q.get('after').slice(0, 80))} is not a cursor of this server`, 'use a cursor that this server returned');
        after = posOf(q.get('after'));
      }
      return { id, raw: params.id, after, limit: pageLimit(ctx, q, 100) };
    },
    run: history,
  },
  {
    name: 'backlinks',
    method: 'GET',
    path: /^\/boards\/(?<board>[^/]+)\/messages\/(?<id>[^/]+)\/backlinks$/,
    board: 'board',
    perm: 'read',
    args: (ctx, { params, query: q }) => ({ id: parsePathId(ctx, params.id, ctx.board), raw: params.id, limit: pageLimit(ctx, q, 100), page: q.get('page') }),
    run: backlinks,
  },
  {
    name: 'search',
    method: 'GET',
    path: /^\/search$/,
    // R-SEARCH-2: boards first, at step 6: a board that does not exist gets the same 403 as one the person cannot read.
    access(ctx, input) {
      const raw = input.query.get('boards');
      if (raw === null) return;
      for (const b of raw.split(',').filter((x) => x !== '')) {
        if (!BOARD_RE.test(b) || !boardRow(ctx.store, b) || !permissionsOf(ctx.store, b, ctx.person).read) fail('forbidden', `${ctx.person} cannot read ${b}`, null);
      }
    },
    args(ctx, { query: q }) {
      const text = q.get('q');
      if (text === null || text === '' || codePoints(text) > MAX_QUERY) usage(`q must be 1 to ${MAX_QUERY} characters`, 'send q=<text>');
      const wide = q.get('wide');
      if (wide !== null && wide !== 'true' && wide !== 'false') usage('wide must be true or false');
      const limit = pageLimit(ctx, q, 20);
      const channel = q.get('channel');
      if (channel !== null && !CHANNEL_FILTER_RE.test(channel)) fail('invalid_channel', `invalid channel filter ${JSON.stringify(channel.slice(0, 80))}`, 'a channel, or a channel with a trailing / for its subtree');
      const raw = q.get('boards');
      const boards = raw === null ? null : [...new Set(raw.split(',').filter((x) => x !== ''))];
      // The page token is bound to q, boards, channel and wide, as sent; wide=true is served as wide=false (R-SEARCH-1).
      const query = [text, raw, channel, wide ?? 'false'];
      const before = q.has('page') ? pageStart(ctx.store, 'search', query, q.get('page')) : null;
      return { q: text, boards: boards && boards.length ? boards : null, channel, limit, query, before };
    },
    run: search,
  },
];
