// events.mjs — GET /events and GET /events/head (R-EVT-2 to R-EVT-13, R-PERM-5, R-LINK-6, R-LABEL-6).
//
// One server-wide order: an event's position is its cursor `c<pos>` (R-EVT-2, R-TIME-3). A pull reads the head and
// its page in one snapshot, so the page and its cursor agree (R-EVT-4). A long-poll holds no transaction while it
// waits; each commit wakes it to read again (R-EVT-7).
import { fail, usage } from '../errors.mjs';
import { BOARD_RE } from '../config.mjs';
import { boardRow, CURSOR_RE, cursorOf, eventOf, MESSAGE_ID_RE, permissionsOf, posOf } from '../model.mjs';
import { LABEL_KEY_RE } from './messages.mjs';

const CHANNEL_FILTER_RE = /^[a-z0-9][a-z0-9._-]{0,63}(\/[a-z0-9][a-z0-9._-]{0,63}){0,7}\/?$/;
const TYPE_RE = /^[a-z]+(\.[a-z_]+)+$/;
const INT_RE = /^(0|[1-9][0-9]{0,15})$/;
const CHUNK = 500;

const list = (v) => (v ? v.split(',').filter((x) => x !== '') : []);
export const channelMatch = (channel, want) => (want.endsWith('/') ? channel === want.slice(0, -1) || channel?.startsWith(want) : channel === want);

function readable(ctx, cache, board) {
  if (!cache.has(board)) cache.set(board, !!boardRow(ctx.store, board) && permissionsOf(ctx.store, board, ctx.person).read);
  return cache.get(board);
}

// One page of matching events after `after`, read in one snapshot. Applies the checks of step 9 first: a position the
// server never reached is 400 usage (R-EVT-5); a position below the watermark of deleted events, or one whose next
// event is older than the retention, is 410 cursor_expired (R-EVT-13).
export function readPage(ctx, a) {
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

    const where = [];
    const params = [];
    const select = [];
    if (a.boards.length) { select.push(`board IN (${a.boards.map(() => '?').join(', ')})`); params.push(...a.boards); }
    if (a.ids.length) {
      const ph = a.ids.map(() => '?').join(', ');
      select.push(`root_id IN (${ph})`, `message_id IN (${ph})`);
      params.push(...a.ids, ...a.ids);
    }
    where.push(`(${select.join(' OR ')})`);
    if (a.types.length) { where.push(`type IN (${a.types.map(() => '?').join(', ')})`); params.push(...a.types); }
    const sql = `SELECT * FROM events WHERE pos > ? AND ${where.join(' AND ')} ORDER BY pos LIMIT ${CHUNK}`;
    const cache = new Map(a.boards.map((b) => [b, true]));
    const rootLabels = new Map();
    const labelsOfRoot = (id) => {
      if (!rootLabels.has(id)) {
        const r = ctx.store.get('SELECT labels FROM messages WHERE id = ?', id);
        rootLabels.set(id, r ? JSON.parse(r.labels) : {});
      }
      return rootLabels.get(id);
    };
    const out = [];
    let from = after;
    for (;;) {
      const rows = ctx.store.all(sql, from, ...params);
      for (const r of rows) {
        const open = readable(ctx, cache, r.board);
        if (!open && !(a.ids.includes(r.root_id) || a.ids.includes(r.message_id))) continue;
        // On a board the person cannot read, the narrowing filters never match, so they cannot probe hidden content.
        if (a.channel && !(open && r.channel && channelMatch(r.channel, a.channel))) continue;
        if (a.re && !(open && r.root_id === a.re)) continue;
        if (a.labels.length) {
          if (!open || r.message === null) continue;
          const own = JSON.parse(r.message).labels;
          const root = labelsOfRoot(r.root_id);
          if (!a.labels.every(([k, v]) => own[k] === v || root[k] === v)) continue;
        }
        out.push(eventOf(ctx, r, { readable: open }));
        if (out.length > a.limit) break;
      }
      if (out.length > a.limit || rows.length < CHUNK) break;
      from = Number(rows.at(-1).pos);
    }
    if (out.length > a.limit) {
      const events = out.slice(0, a.limit);
      return { events, cursor: events.at(-1).cursor, more: true };
    }
    return { events: out, cursor: cursorOf(head), more: false };
  });
}

export const routes = [
  {
    name: 'pullEvents',
    method: 'GET',
    path: /^\/events$/,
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
      const ids = [...new Set(list(q.get('ids')).map((ref) => {
        const parts = ref.split(':');
        if ((parts.length !== 2 && parts.length !== 3) || !MESSAGE_ID_RE.test(parts.at(-1)) || !BOARD_RE.test(parts.at(-2))) usage(`ids takes qualified message IDs: ${JSON.stringify(ref.slice(0, 80))}`, 'send <server>:<board>:<id> or <board>:<id>');
        if (parts.length === 3 && parts[0] !== ctx.state.serverName) fail('cross_server_reference', `${ref} names another server`, `references stay on server ${ctx.state.serverName}`);
        return parts.at(-1);
      }))];
      if (!boards.length && !ids.length) usage('GET /events needs boards or ids', 'send boards=<a,b> or ids=<server:board:id>');
      const types = list(q.get('types'));
      for (const t of types) if (!TYPE_RE.test(t)) usage(`invalid event type ${JSON.stringify(t.slice(0, 80))}`);
      const channel = q.get('channel') || null;
      if (channel !== null && !CHANNEL_FILTER_RE.test(channel)) fail('invalid_channel', `invalid channel filter ${JSON.stringify(channel.slice(0, 80))}`, 'a channel, or a channel with a trailing / for its subtree');
      const re = q.get('re') || null;
      if (re !== null && !MESSAGE_ID_RE.test(re)) usage('re takes a message id');
      const labels = q.getAll('label').map((l) => {
        const i = l.indexOf('=');
        if (i < 1 || !LABEL_KEY_RE.test(l.slice(0, i))) usage(`label takes key=value: ${JSON.stringify(l.slice(0, 80))}`);
        return [l.slice(0, i), l.slice(i + 1)];
      });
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
      let page = readPage(ctx, a);
      if (page.events.length || a.wait <= 0) return { status: 200, body: page };
      // R-EVT-7: hold the request until a matching event commits or min(wait, maxWaitMs) passes, in real time.
      const deadline = Date.now() + a.wait;
      for (;;) {
        const left = deadline - Date.now();
        if (left <= 0) break;
        const why = await ctx.app.notifier.wait(left, ctx.signal);
        if (why === 'abort') break;
        page = readPage(ctx, a);
        if (page.events.length) return { status: 200, body: page };
      }
      return { status: 200, body: readPage(ctx, a) };
    },
  },
  {
    name: 'eventsHead',
    method: 'GET',
    path: /^\/events\/head$/,
    run: (ctx) => ({ status: 200, body: { cursor: cursorOf(ctx.store.head()) } }),
  },
];
