// snapshot.mjs — GET /boards/{b}/snapshot, the board snapshot (R-SNAP-1 to R-SNAP-5).
//
// A page holds the board's undeleted messages, roots and replies, in insertion order (seq), with the task views of the
// task roots on the page and every person's links from those roots. Each record is built as the thread read builds it
// (R-SNAP-4): a root through rootView, so its board.task label and task view show a lapsed claim as ready and carry no
// token; a link through linkOf, so a target on a board the person cannot read is a stub. The head and the rows are read
// in one snapshot, so the page's cursor is never later than the page (R-EVT-10, R-SNAP-3). The next token is a page
// token over the last message's seq, bound to the board: a position, not a message, so it stays valid when that
// message is deleted or moved away (R-SNAP-2).
import { linkOf, linksFrom } from '../links.mjs';
import { cursorOf, messageOf, messageRows, qualify } from '../model.mjs';
import { pageLimit, pageStart, pageToken } from '../pages.mjs';
import { rootView } from '../tasks.mjs';

const KIND = 'snapshot';

export const routes = [
  {
    name: 'boardSnapshot',
    method: 'GET',
    path: /^\/boards\/(?<board>[^/]+)\/snapshot$/,
    // Steps 5 and 6: 404 board_not_found, then 403 forbidden without read (R-SNAP-1, R-PREC-1).
    board: 'board',
    perm: 'read',
    // Step 7: limit, then after (R-SNAP-2).
    args(ctx, { query: q }) {
      const limit = pageLimit(ctx, q, 100);
      const after = q.has('after') ? pageStart(ctx.store, KIND, ctx.board, q.get('after')) : 0;
      return { limit, after };
    },
    run(ctx, a) {
      return ctx.store.read(() => {
        const cursor = cursorOf(ctx.store.head());
        const now = ctx.clock.now();
        const rows = messageRows(ctx.store, 'SELECT * FROM messages WHERE board = ? AND deleted = 0 AND seq > ? ORDER BY seq LIMIT ?', ctx.board, a.after, a.limit + 1);
        const more = rows.length > a.limit;
        const page = more ? rows.slice(0, a.limit) : rows;
        const messages = [];
        const tasks = [];
        const links = [];
        const readable = new Map();
        for (const row of page) {
          if (row.re) {
            messages.push(messageOf(row));
            continue;
          }
          const v = rootView(ctx, row, now);
          messages.push(v.message);
          if (v.task) tasks.push({ ref: qualify(ctx, ctx.board, row.id), task: v.task });
          for (const l of linksFrom(ctx.store, row.id)) links.push(linkOf(ctx, l, ctx.person, { readable }));
        }
        const body = { board: ctx.board, cursor, messages, tasks, links, more };
        if (more) body.next = pageToken(ctx.store, KIND, ctx.board, Number(page.at(-1).seq));
        return { status: 200, body };
      });
    },
  },
];
