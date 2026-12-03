// snapshot.mjs — GET /boards/{b}/snapshot, the board snapshot (R-SNAP-1 to R-SNAP-7).
//
// A page holds the board's undeleted messages, roots and replies, in insertion order (seq), with the task views of the
// task roots on the page and every person's links from those roots. Messages and task views are built as the thread
// read builds them (R-SNAP-4): a root through rootView, so its board.task label and task view show a lapsed claim as
// ready and carry no token. A link goes through linkOf with a slim target (R-SNAP-6): ref, board, id, status, stub and
// kind, with no message and no task, and the stub for a board the person cannot read. The head and the rows are read
// in one snapshot, so the page's cursor is never later than the page (R-EVT-10, R-SNAP-3). The next token is a page
// token over the last message's seq, bound to the board: a position, not a message, so it stays valid when that
// message is deleted or moved away (R-SNAP-2).
//
// The byte budget (R-SNAP-7): the page ends early, with next, before the next message's records (the message, and for
// a root its task view and links) would take the body past PAGE_BYTES, and it always holds one message. The rows are
// read one at a time, so a page that ends early builds one message past its end, not limit of them; one root's links
// are at most MAX_LINKS slim links (see the README, "Resource bounds").
import { linkOf, linksFrom } from '../links.mjs';
import { cursorOf, messageOf, messageRows, notHiddenSql, qualify } from '../model.mjs';
import { pageLimit, pageStart, pageToken } from '../pages.mjs';
import { rootView } from '../tasks.mjs';

const KIND = 'snapshot';

// R-SNAP-7, DEFAULT D-111: the most bytes of UTF-8 JSON in one page body.
export const PAGE_BYTES = 4 * 1024 * 1024;

const bytes = (x) => Buffer.byteLength(JSON.stringify(x), 'utf8');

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
        // R-SHARE-15 (10): a reply hidden from this reader is not in messages; page sizes count after hiding.
        const seqs = ctx.store.all(`SELECT seq FROM messages WHERE board = ? AND deleted = 0 AND seq > ? AND ${notHiddenSql('messages.id')} ORDER BY seq LIMIT ?`, ctx.board, a.after, ctx.person, ctx.person, a.limit + 1).map((r) => Number(r.seq));
        const messages = [];
        const tasks = [];
        const links = [];
        const readable = new Map();
        // The envelope with the longest token pages.mjs makes (12 base-36 digits, a dot and a 22-character MAC); each
        // record then adds its bytes and one comma. The sum is never below the body's size, and at most a few bytes above.
        let used = bytes({ board: ctx.board, cursor, messages, tasks, links, more: true, next: 'x'.repeat(35) });
        let last = null;
        let more = false;
        for (const seq of seqs) {
          if (messages.length === a.limit) { more = true; break; }
          const [row] = messageRows(ctx.store, 'SELECT * FROM messages WHERE seq = ?', seq);
          const rec = { message: null, task: null, links: [] };
          if (row.re) rec.message = messageOf(row);
          else {
            const v = rootView(ctx, row, now, ctx.person, { reasons: true });
            rec.message = v.message;
            if (v.task) rec.task = { ref: qualify(ctx, ctx.board, row.id), task: v.task };
            for (const l of linksFrom(ctx.store, row.id)) rec.links.push(linkOf(ctx, l, ctx.person, { readable, slim: true }));
          }
          let size = bytes(rec.message) + 1;
          if (rec.task) size += bytes(rec.task) + 1;
          for (const l of rec.links) size += bytes(l) + 1;
          if (messages.length > 0 && used + size > PAGE_BYTES) { more = true; break; }
          used += size;
          messages.push(rec.message);
          if (rec.task) tasks.push(rec.task);
          links.push(...rec.links);
          last = seq;
        }
        const body = { board: ctx.board, cursor, messages, tasks, links, more };
        if (more) body.next = pageToken(ctx.store, KIND, ctx.board, last);
        return { status: 200, body };
      });
    },
  },
];
