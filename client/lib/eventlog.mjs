// eventlog.mjs — one server-wide event order for the local profile (contract R-EVT-2, DEFAULT D-9). Each board file numbers
// its own events. `waystone ui` puts every event of every board in one list, in the order it first sees them: the events
// already in the store at start are merged by time (then board name, then board cursor), and each later batch the same way,
// always after everything seen before. A position never moves, so a reader never sees an earlier event appear later
// (R-EVT-3). A cursor names a position in this list and the process that made it: `<start id>.<position>`. A cursor of
// another start is one this server never issued (R-EVT-5); the web UI needs a new token after a restart anyway (R-UI-C3).
import { randomBytes } from 'node:crypto';
import { fail } from './errors.mjs';

const CURSOR_RE = /^([0-9a-f]{8})\.(0|[1-9][0-9]{0,15})$/;

export class EventLog {
  // boards() lists the board names; storeOf(name) returns that board's open Store.
  constructor({ boards, storeOf }) {
    this.boards = boards;
    this.storeOf = storeOf;
    this.start = randomBytes(4).toString('hex');
    this.entries = []; // position - 1 -> [board, board cursor]
    this.seen = new Map(); // board -> the highest board cursor in entries
    this.at = new Map(); // board -> Map(board cursor -> position)
  }

  // Read every event that no earlier call saw, and append it. Returns the head position.
  ingest() {
    const fresh = [];
    for (const board of this.boards()) {
      const after = this.seen.get(board) ?? 0;
      const rows = this.storeOf(board).all('SELECT cursor, created_at FROM events WHERE cursor > ? ORDER BY cursor', after);
      if (rows.length) fresh.push({ board, rows: rows.map((r) => ({ cursor: Number(r.cursor), at: r.created_at })), i: 0 });
    }
    // A k-way merge: the earliest next event of any board, so each board keeps its own order whatever its times say.
    for (;;) {
      let pick = null;
      for (const f of fresh) {
        if (f.i >= f.rows.length) continue;
        const r = f.rows[f.i];
        if (!pick || r.at < pick.r.at || (r.at === pick.r.at && f.board < pick.f.board)) pick = { f, r };
      }
      if (!pick) break;
      pick.f.i += 1;
      this.entries.push([pick.f.board, pick.r.cursor]);
      if (!this.at.has(pick.f.board)) this.at.set(pick.f.board, new Map());
      this.at.get(pick.f.board).set(pick.r.cursor, this.entries.length);
      this.seen.set(pick.f.board, pick.r.cursor);
    }
    return this.entries.length;
  }

  token(position) { return `${this.start}.${position}`; }
  head() { return this.token(this.ingest()); }

  // The position of a board's own cursor (a write result's event). 0 when the event is not in the list.
  positionOf(board, boardCursor) {
    this.ingest();
    return this.at.get(board)?.get(Number(boardCursor)) ?? 0;
  }

  // An `after` value: absent means the start. Anything this process did not issue is a usage error (R-EVT-5).
  parse(cursor) {
    if (cursor === undefined || cursor === null) return 0;
    const m = CURSOR_RE.exec(String(cursor));
    if (!m || m[1] !== this.start || Number(m[2]) > this.ingest()) fail('usage', `the cursor ${JSON.stringify(String(cursor).slice(0, 40))} was not issued by this waystone ui`, 'read the boards again and continue from the cursor of that read');
    return Number(m[2]);
  }

  // Walk the events after `from` (a position), in order, a window at a time: yields { position, board, row }.
  *walk(from, boardsWanted) {
    const head = this.entries.length;
    for (let p = from; p < head; p += 500) {
      const window = this.entries.slice(p, Math.min(head, p + 500));
      const rows = new Map();
      const ranges = new Map();
      for (const [board, c] of window) {
        if (boardsWanted && !boardsWanted.has(board)) continue;
        const r = ranges.get(board);
        ranges.set(board, r ? [Math.min(r[0], c), Math.max(r[1], c)] : [c, c]);
      }
      for (const [board, [lo, hi]] of ranges) {
        for (const row of this.storeOf(board).all('SELECT * FROM events WHERE cursor >= ? AND cursor <= ? ORDER BY cursor', lo, hi)) rows.set(`${board}\0${row.cursor}`, row);
      }
      for (let i = 0; i < window.length; i++) {
        const [board, c] = window[i];
        const row = rows.get(`${board}\0${c}`);
        if (row) yield { position: p + i + 1, board, row };
      }
    }
  }
}
