// pull.mjs — the pull of a server's synced boards into its copy (W2-2): the first copy of a board by snapshot, then its
// events from one cursor for each board (R-ROUTE-C9), a thread read of each root that an event left stale, and the
// server's inbox. Only two things set a board's cursor: an events page's `cursor` and the first snapshot page's
// `cursor` (G7). Each events page commits with its cursor and its dirty roots in one transaction; a snapshot is staged
// and swapped in one transaction. The pull holds its own lease in copy.db (G19), never the send lock, and renews it
// before every request. It uses W2-1's request(), preflight, answer checks, back-off and marks (G3). It never changes
// the outbox, and no write result reaches the copy (R-SYNC-C7).
import { existsSync } from 'node:fs';
import { CONTRACT } from './profile.mjs';
import { BLOCKING, answerStop, clearMark, getMarks, kvGet, kvSet, openServerStore, preflight, releaseLock, renewLock, request, takeLock, urlHash } from './outbox.mjs';
import { loadRouting, sha256 } from './routing.mjs';
import { clock } from './store.mjs';
import {
  ckvGet, ckvSet, cleanInboxItem, validInboxItem, cleanLink, cleanMessage, cleanTask, copyFile, isDeleted, isMessage, nextGeneration,
  openCopy, openCopyRead, rootOf, syncedSet, tailId,
} from './copy.mjs';
import { BOARD_RE } from './util.mjs';

const PAGE = 100; // G6: events and snapshot pages ask for 100, halved on a body over the cap
const EVENT_PAGES = 20; // events pages for each board in one sync
const DIRTY_READS = 50; // thread reads for each board in one sync
const SNAPSHOT_PAGES = 10_000; // G9: a snapshot that never ends stops here
const POST_WRITE = { pages: 2, reads: 5 }; // G18
const CURSOR_RE = /^[A-Za-z0-9._~-]{1,128}$/;

// The statuses of `sync --json` `pulled` (G23).
// R2-2: a pull read (snapshot, events, thread, inbox) may be up to 20 MiB, so one message at the server's 16 MiB body
// limit, alone on a page, still fits. The batch send keeps its 8 MiB cap.
const PULL_MAX_BYTES = 20 * 1024 * 1024;

export const PULL_STATUSES = ['ok', 'reread', 'pending', 'unsynced', 'forbidden', 'board_not_found', 'capability_missing', 'marked', 'backoff', 'locked', 'unreachable', 'too_large', 'cursor_expired', 'usage', 'snapshot_incomplete', 'unreadable'];

// A preflight or answer stop, as a pull status (G22).
const STOP_STATUS = { backoff: 'backoff', unreachable: 'unreachable', token: 'marked', upgrade_required: 'marked', header_stripped: 'marked', name_mismatch: 'marked' };

// The event types this client knows (R-VER-7: any other changes nothing). schema.created changes nothing either (G34).
const KNOWN = new Set([
  'message.posted', 'message.edited', 'message.deleted', 'message.moved', 'labels.changed', 'reactions.changed',
  'task.created', 'task.ready', 'task.claimed', 'task.renewed', 'task.released', 'task.expired', 'task.broken', 'task.completed',
  'task.failed', 'task.blocked', 'task.unblocked', 'task.reopened', 'task.canceled', 'task.assigned', 'task.needs',
  'task.joined', 'task.left', 'task.result', 'task.stopped', 'link.added', 'link.removed',
]);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const enc = encodeURIComponent;
const code = (s) => (typeof s === 'string' && s ? s.slice(0, 64) : null); // G36: a code only, never the server's text

// ---- writes to the copy -----------------------------------------------------------------------------------------

function upsertMessage(copy, board, m) {
  const root = rootOf(m);
  const pos = copy.get('SELECT pos FROM messages WHERE board = ? AND id = ?', board, m.id)?.pos
    ?? Number(copy.get('SELECT COALESCE(MAX(pos), -1) + 1 AS p FROM messages WHERE board = ?', board).p);
  copy.run('INSERT INTO messages (board, id, root, json, deleted, pos) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (board, id) DO UPDATE SET root = excluded.root, json = excluded.json, deleted = excluded.deleted',
    board, m.id, root, JSON.stringify(m), isDeleted(m) ? 1 : 0, pos);
}

// A thread leaves the board's copy: the root, every reply, its task view, its links and its dirty mark (G12).
function dropThread(copy, board, root) {
  copy.run('DELETE FROM messages WHERE board = ? AND (id = ? OR root = ?)', board, root, root);
  copy.run('DELETE FROM tasks WHERE board = ? AND id = ?', board, root);
  copy.run('DELETE FROM links WHERE board = ? AND root = ?', board, root);
  copy.run('DELETE FROM dirty WHERE board = ? AND root = ?', board, root);
  copy.run('DELETE FROM oversized WHERE board = ? AND root = ?', board, root);
}

const markDirty = (copy, board, root) => copy.run('INSERT INTO dirty (board, root) VALUES (?, ?) ON CONFLICT (board, root) DO NOTHING', board, root);

// One event, applied to the copy of the board it names, and only that board (G12). Returns 1 when it counted.
function applyEvent(copy, board, ev) {
  if (!isObj(ev) || ev.board !== board || ev.stub || !KNOWN.has(ev.type)) return 0;
  const m = cleanMessage(ev.message);
  if (!isMessage(m)) return 0;
  if (ev.type === 'message.moved') {
    const p = isObj(ev.payload) ? ev.payload : {};
    if (p.from === board && p.to !== board) dropThread(copy, board, m.id);
    else if (p.to === board) {
      upsertMessage(copy, board, m);
      markDirty(copy, board, rootOf(m));
    }
    return 1;
  }
  upsertMessage(copy, board, m);
  if (ev.type.startsWith('task.') || ev.type.startsWith('link.')) markDirty(copy, board, rootOf(m));
  return 1;
}

// Follow-up A2: the shape a 200 thread read must have before it replaces the stored thread (threadView): an object whose
// message is the root, with replies (each a message) and links as arrays, both required, and task absent, null or an
// object.
function validThread(view, root) {
  if (!isObj(view)) return false;
  const m = cleanMessage(view.message);
  if (!isMessage(m) || m.id !== root) return false;
  // A2: threadView requires replies and links. writeThread deletes every stored reply and link the read does not carry,
  // so a read without them is invalid, not empty. Every reply must be a message too; one bad reply makes the whole
  // read invalid, and the stored thread stays.
  if (!Array.isArray(view.replies) || !view.replies.every((x) => isMessage(cleanMessage(x)))) return false;
  if (!Array.isArray(view.links)) return false;
  return view.task === undefined || view.task === null || isObj(view.task);
}

// Part D: a later page of a thread read, {ref, replies, links, cursor, next?}, with no message and no task. Its replies
// are checked as page 1's are (A2).
const PAGE_TOKEN_RE = /^[A-Za-z0-9._~-]{1,256}$/;
const goodNext = (n) => n === undefined || (typeof n === 'string' && PAGE_TOKEN_RE.test(n));
const MAX_THREAD_PAGES = 1000;
function validThreadPage(p) {
  if (!isObj(p) || Object.hasOwn(p, 'message') || Object.hasOwn(p, 'task')) return false;
  if (!Array.isArray(p.replies) || !p.replies.every((x) => isMessage(cleanMessage(x)))) return false;
  return Array.isArray(p.links) && goodNext(p.next);
}

// A root set aside (R2-1, A2): out of `dirty`, into `oversized` with why. Its last stored record stays; a later event
// that marks it dirty gives it one more read, and a read that succeeds removes the row (writeThread).
function setAside(copy, board, root, why) {
  copy.run('DELETE FROM dirty WHERE board = ? AND root = ?', board, root);
  copy.run('INSERT INTO oversized (board, root, why) VALUES (?, ?, ?) ON CONFLICT (board, root) DO UPDATE SET why = excluded.why', board, root, why);
}

// A thread read refreshes the root, its replies (tombstones kept, with deleted = 1), its task view and its links, and
// clears its dirty mark (G7, G13). Its cursor is never used (G14).
function writeThread(copy, board, root, view) {
  const m = cleanMessage(view.message);
  if (!isMessage(m) || m.id !== root) { dropThread(copy, board, root); return; }
  upsertMessage(copy, board, m);
  const keep = new Set([root]);
  for (const r of Array.isArray(view.replies) ? view.replies : []) {
    const x = cleanMessage(r);
    if (!isMessage(x)) continue;
    upsertMessage(copy, board, { ...x, re: x.re ?? root });
    keep.add(x.id);
  }
  for (const r of copy.all('SELECT id FROM messages WHERE board = ? AND root = ?', board, root)) if (!keep.has(r.id)) copy.run('DELETE FROM messages WHERE board = ? AND id = ?', board, r.id);
  const task = cleanTask(view.task);
  if (task) copy.run('INSERT INTO tasks (board, id, json) VALUES (?, ?, ?) ON CONFLICT (board, id) DO UPDATE SET json = excluded.json', board, root, JSON.stringify(task));
  else copy.run('DELETE FROM tasks WHERE board = ? AND id = ?', board, root);
  copy.run('DELETE FROM links WHERE board = ? AND root = ?', board, root);
  for (const l of Array.isArray(view.links) ? view.links : []) {
    const x = cleanLink(l);
    if (x && typeof x.id === 'string') copy.run('INSERT INTO links (board, id, root, json) VALUES (?, ?, ?, ?) ON CONFLICT (board, id) DO UPDATE SET root = excluded.root, json = excluded.json', board, x.id, root, JSON.stringify(x));
  }
  copy.run('DELETE FROM dirty WHERE board = ? AND root = ?', board, root);
  copy.run('DELETE FROM oversized WHERE board = ? AND root = ?', board, root);
}

// ---- one server's pull ----------------------------------------------------------------------------------------

class Pull {
  constructor({ name, entry, env, state, copy, tok, timeoutMs, holder, deadline = null }) {
    Object.assign(this, { name, entry, env, state, copy, tok, timeoutMs, holder, deadline });
    // N3: the clock is read again at each use, so a back-off or synced_at set late in a long pull is not stale.
    this.clock = clock(env);
  }

  // One GET. Returns { body, bytes }, { tooLarge }, { locked } (the lease was lost: commit nothing more), { stop } (a
  // server-level stop: the back-off, a mark or a 401) or { http, reason } for any other answer.
  async get(path, maxBytes = PULL_MAX_BYTES) {
    if (!renewLock(this.copy, this.holder)) return { locked: true };
    // N2: a post-write pull has one deadline for all its requests. Running out of it is not the server's fault, so it
    // starts no back-off: the rest of the pull waits for the next sync (`pending`).
    let timeoutMs = this.timeoutMs;
    let capped = false;
    if (this.deadline !== null) {
      const left = this.deadline - Date.now();
      if (left <= 0) return { stop: 'pending' };
      if (left < timeoutMs) { timeoutMs = left; capped = true; }
    }
    const res = await request(this.entry.url, path, { timeoutMs, maxBytes, headers: { 'Waystone-Contract': CONTRACT, Authorization: `Bearer ${this.tok.token}` } });
    if (capped && res.transport === 'timeout') return { stop: 'pending' };
    // G6: a body over the cap is the board's problem, never the server's: no back-off.
    if (res.transport === 'too_large') return { tooLarge: true };
    const s = answerStop({ store: this.state, name: this.name, env: this.env, now: this.clock(), res, tokenSource: this.tok.source });
    if (s) return { stop: STOP_STATUS[s.reason] ?? 'unreachable' };
    if (res.status === 200 && isObj(res.json)) {
      // A success clears the transport back-off and a 401 token mark, as a batch success does.
      if (kvGet(this.state, 'backoff') || getMarks(this.state).some((m) => m.kind === 'token')) {
        this.state.tx(() => { kvSet(this.state, 'backoff', null); clearMark(this.state, 'token'); });
      }
      return { body: res.json, bytes: res.bytes ?? 0 };
    }
    return { http: res.status, reason: code(res.json?.reason) };
  }

  // A transaction that commits only while the board keeps the generation this pull read (G20).
  txGen(board, gen, fn) {
    return this.copy.tx(() => {
      const r = this.copy.get('SELECT generation FROM boards WHERE board = ? ', board);
      if (!r || Number(r.generation) !== gen) return false;
      fn();
      return true;
    });
  }

  setStatus(board, gen, status, reason = null, extra = {}) {
    this.txGen(board, gen, () => {
      this.copy.run('UPDATE boards SET status = ?, reason = ? WHERE board = ?', status, reason, board);
      if (extra.synced) this.copy.run('UPDATE boards SET synced_at = ? WHERE board = ?', this.clock(), board);
    });
    return { status, reason };
  }

  // The snapshot of one board, staged page by page and swapped in one transaction (G7). Returns {} after the swap,
  // { stop } or { status, reason }.
  async snapshot(board, gen) {
    const unstage = () => this.copy.tx(() => this.copy.run('DELETE FROM staging WHERE board = ?', board));
    unstage();
    let restarted = false;
    let limit = PAGE;
    let after = null;
    let first = null;
    let pos = 0;
    let pages = 0;
    const seen = new Set();
    for (;;) {
      if (pages >= SNAPSHOT_PAGES) { unstage(); return this.setStatus(board, gen, 'snapshot_incomplete'); }
      const r = await this.get(`/boards/${enc(board)}/snapshot?limit=${limit}${after ? `&after=${enc(after)}` : ''}`);
      if (r.locked) return { stop: 'locked' };
      if (r.tooLarge) {
        if (limit > 1) { limit = Math.max(1, Math.floor(limit / 2)); continue; }
        unstage();
        return this.setStatus(board, gen, 'too_large');
      }
      if (r.stop) { unstage(); return { stop: r.stop }; }
      if (r.http) {
        // G9: a 400 on a snapshot `after` starts that snapshot again from page 1, once.
        if (r.http === 400 && after && !restarted) {
          restarted = true;
          unstage();
          after = null; first = null; pos = 0; pages = 0; seen.clear();
          continue;
        }
        unstage();
        return this.httpStatus(board, gen, r);
      }
      const b = r.body;
      if (!Array.isArray(b.messages) || typeof b.cursor !== 'string' || !CURSOR_RE.test(b.cursor)) { unstage(); return this.setStatus(board, gen, 'usage', 'bad_snapshot'); }
      pages++;
      // N5: a page that fits lets the next one grow again, up to the full page, so one large thread does not hold the
      // rest of the snapshot at a small limit.
      limit = Math.min(PAGE, limit * 2);
      if (first === null) first = b.cursor; // R-SNAP: events from the FIRST page's cursor
      this.copy.tx(() => {
        const put = this.copy.stmt('INSERT INTO staging (board, generation, kind, id, root, json, deleted, pos) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        for (const raw of b.messages) {
          const m = cleanMessage(raw);
          if (isMessage(m)) put.run(board, gen, 'message', m.id, rootOf(m), JSON.stringify(m), isDeleted(m) ? 1 : 0, pos++);
        }
        for (const t of Array.isArray(b.tasks) ? b.tasks : []) {
          const id = tailId(t?.ref);
          const task = cleanTask(t?.task);
          if (id && task) put.run(board, gen, 'task', id, id, JSON.stringify(task), 0, 0);
        }
        for (const l of Array.isArray(b.links) ? b.links : []) {
          const x = cleanLink(l);
          const root = tailId(x?.from);
          if (x && typeof x.id === 'string' && root) put.run(board, gen, 'link', x.id, root, JSON.stringify(x), 0, 0);
        }
      });
      if (b.more !== true || typeof b.next !== 'string') break;
      if (seen.has(b.next)) { unstage(); return this.setStatus(board, gen, 'snapshot_incomplete'); }
      seen.add(b.next);
      after = b.next;
    }
    // The swap: the board's rows become the staged rows, with the first page's cursor, in one transaction.
    const swapped = this.txGen(board, gen, () => {
      const c = this.copy;
      for (const t of ['messages', 'tasks', 'links', 'dirty', 'oversized']) c.run(`DELETE FROM ${t} WHERE board = ?`, board);
      c.run("INSERT OR REPLACE INTO messages (board, id, root, json, deleted, pos) SELECT board, id, root, json, deleted, pos FROM staging WHERE board = ? AND generation = ? AND kind = 'message' ORDER BY rowid", board, gen);
      c.run("INSERT OR REPLACE INTO tasks (board, id, json) SELECT board, id, json FROM staging WHERE board = ? AND generation = ? AND kind = 'task' ORDER BY rowid", board, gen);
      c.run("INSERT OR REPLACE INTO links (board, id, root, json) SELECT board, id, root, json FROM staging WHERE board = ? AND generation = ? AND kind = 'link' ORDER BY rowid", board, gen);
      c.run('DELETE FROM staging WHERE board = ?', board);
      c.run('UPDATE boards SET cursor = ?, needs_snapshot = 0 WHERE board = ?', first, board);
    });
    if (!swapped) { unstage(); return { gone: true }; }
    return {};
  }

  httpStatus(board, gen, r) {
    if (r.http === 403) return this.setStatus(board, gen, 'forbidden');
    if (r.http === 404) return this.setStatus(board, gen, 'board_not_found');
    return this.setStatus(board, gen, 'usage', r.reason && r.reason !== 'usage' ? r.reason : null);
  }

  // Events pages from the board's cursor, each page with its cursor and dirty marks in one transaction (G7). Returns
  // { events, more }, { expired }, { stop } or { status, reason }.
  async events(board, gen, maxPages) {
    let n = 0;
    let more = false;
    let limit = PAGE;
    let pages = 0;
    while (pages < maxPages) {
      const row = this.copy.get('SELECT cursor, generation FROM boards WHERE board = ?', board);
      if (!row || Number(row.generation) !== gen) return { gone: true };
      // R-LEASE-5: never `wait`, so the pull writes nothing on the server.
      const r = await this.get(`/events?boards=${enc(board)}&after=${enc(row.cursor)}&limit=${limit}`);
      if (r.locked) return { stop: 'locked' };
      if (r.tooLarge) {
        if (limit > 1) { limit = Math.max(1, Math.floor(limit / 2)); continue; }
        return this.setStatus(board, gen, 'too_large');
      }
      if (r.stop) return { stop: r.stop };
      if (r.http === 410) return { expired: 'cursor_expired' };
      if (r.http === 400) return { expired: 'usage' }; // G9: any 400 on a pull the client built is a bad cursor
      if (r.http) return this.httpStatus(board, gen, r);
      const b = r.body;
      if (!Array.isArray(b.events) || typeof b.cursor !== 'string' || !CURSOR_RE.test(b.cursor)) return this.setStatus(board, gen, 'usage', 'bad_events');
      pages++;
      let applied = 0;
      const ok = this.txGen(board, gen, () => {
        for (const ev of b.events) applied += applyEvent(this.copy, board, ev);
        this.copy.run('UPDATE boards SET cursor = ? WHERE board = ?', b.cursor, board);
        // C20's test seam: fail after the page is written and before it commits.
        if (this.env.WAYSTONE_TEST_FAIL_AT === 'apply') throw new Error('WAYSTONE_TEST_FAIL_AT=apply');
        // A9's test seam: a node:sqlite error with the result code <n> (5 busy, 11 corrupt, 13 full, 26 not a database).
        const sq = /^sqlite:(\d{1,4})$/.exec(this.env.WAYSTONE_TEST_FAIL_AT ?? '');
        if (sq) throw Object.assign(new Error(`WAYSTONE_TEST_FAIL_AT=sqlite:${sq[1]}`), { errcode: Number(sq[1]) });
      });
      if (!ok) return { gone: true };
      this.dropStopped(board, b.events);
      n += applied;
      more = b.more === true;
      if (!more) break;
    }
    return { events: n, more };
  }

  // Ruling 17 (wave 4): a stopped participation (R-SHARE-9) ends its held claim, so the claims row with that epoch goes.
  // An epoch names one participation of a task, so only its holder's row matches. The outbox store is not the copy: a
  // failure here leaves a stale row, which the server answers with task_finished, and never fails the pull.
  dropStopped(board, events) {
    for (const ev of events) {
      if (!isObj(ev) || ev.type !== 'task.stopped' || ev.board !== board || !isObj(ev.payload) || !Number.isInteger(ev.payload.epoch)) continue;
      const m = cleanMessage(ev.message);
      if (!isMessage(m)) continue;
      try { this.state.run('DELETE FROM claims WHERE board = ? AND task = ? AND epoch = ?', board, rootOf(m), ev.payload.epoch); } catch { /* see above */ }
    }
  }

  // Thread reads of the board's dirty roots, oldest mark first, at most `max` (G7, G14).
  async threads(board, gen, max) {
    const roots = this.copy.all('SELECT root FROM dirty WHERE board = ? ORDER BY rowid LIMIT ?', board, max).map((r) => r.root);
    for (const root of roots) {
      const r = await this.readThread(board, root);
      if (r.locked) return { stop: 'locked' };
      if (r.tooLarge || r.invalid) {
        // R2-1: the root leaves `dirty` for `oversized`, so it is not read again in every sync; a later event that
        // touches it marks it dirty for one more try. Its last stored record stays. The other roots go on. A2: a 200
        // whose body is not a thread view (or a page that is not a thread page, Part D) is set aside as invalid.
        if (!this.txGen(board, gen, () => setAside(this.copy, board, root, r.tooLarge ? 'too_large' : 'invalid'))) return { gone: true };
        continue;
      }
      if (r.stop) return { stop: r.stop };
      if (r.http === 404 || r.http === 409) {
        // A blind reply, a purge, or a thread moved away (409 message_moved): it leaves this board's copy.
        if (!this.txGen(board, gen, () => dropThread(this.copy, board, root))) return { gone: true };
        continue;
      }
      if (r.http) return this.httpStatus(board, gen, r);
      // Part D: a continuation refused twice leaves the root dirty for the next sync; the stored thread stays.
      if (r.retry) continue;
      if (!this.txGen(board, gen, () => writeThread(this.copy, board, root, r.view))) return { gone: true };
    }
    return {};
  }

  // One thread read, every page of it (Part D, R-BOUND-3; R-SNAP-3 reads each thread whole). Returns { view } with the
  // first page's message and task and the replies and links of all pages in order, or { locked }, { tooLarge },
  // { invalid }, { stop }, { http, reason } or { retry }. A continuation that gets 400 usage (a token the server no
  // longer takes) starts the thread again from page 1, once; a second one gives { retry }. The whole read, over all its
  // pages, is held to the 20 MiB of one read: each page may use only what the pages before it left, so a thread over
  // the cap gives { tooLarge } and its root is set aside as too_large.
  async readThread(board, root, restarted = false) {
    const path = `/boards/${enc(board)}/messages/${enc(root)}`;
    const first = await this.get(path);
    if (first.locked || first.tooLarge || first.stop) return first;
    if (first.http === 200) return { invalid: true }; // A2: a 200 whose body is not an object
    if (first.http) return first;
    if (!validThread(first.body, root) || !goodNext(first.body.next)) return { invalid: true };
    const view = { message: first.body.message, task: first.body.task, replies: [...(first.body.replies ?? [])], links: [...(first.body.links ?? [])] };
    const seen = new Set();
    let total = first.bytes;
    let next = first.body.next;
    while (next !== undefined) {
      // A server that hands back a token it gave before would page forever.
      if (seen.has(next) || seen.size >= MAX_THREAD_PAGES) return { invalid: true };
      seen.add(next);
      if (total >= PULL_MAX_BYTES) return { tooLarge: true };
      const r = await this.get(`${path}?after=${enc(next)}`, PULL_MAX_BYTES - total);
      if (r.locked || r.tooLarge || r.stop) return r;
      if (r.http === 400) return restarted ? { retry: true } : this.readThread(board, root, true);
      if (r.http === 200) return { invalid: true };
      if (r.http) return r;
      if (!validThreadPage(r.body)) return { invalid: true };
      total += r.bytes;
      view.replies.push(...r.body.replies);
      view.links.push(...r.body.links);
      next = r.body.next;
    }
    return { view };
  }

  // A1: the board's reason while any root of it is set aside, in every sync and not only the one that set it aside.
  // thread_too_large comes before thread_invalid.
  asideReason(board) {
    const whys = new Set(this.copy.all('SELECT DISTINCT why FROM oversized WHERE board = ?', board).map((x) => x.why));
    return whys.has('too_large') ? 'thread_too_large' : whys.has('invalid') ? 'thread_invalid' : null;
  }

  // One board: a snapshot when it has no cursor or needs one, then events, then thread reads. Returns
  // { status, reason, events, more } or { expired } or { stop }.
  async board(board, { postWrite = false } = {}) {
    const row = this.copy.get('SELECT generation, cursor, needs_snapshot FROM boards WHERE board = ?', board);
    if (!row) return { status: 'unsynced', reason: null, events: 0, more: false };
    const gen = Number(row.generation);
    // A board that had a copy and must be read again (a 410 or 400, a URL or token change, a crash part-way through a
    // re-read) reports `reread`; a first copy reports `ok`.
    const again = row.needs_snapshot === 1;
    const snap = row.cursor === null || again;
    // G18: a post-write pull never takes a snapshot.
    if (snap && postWrite) return { status: 'pending', reason: null, events: 0, more: false };
    this.txGen(board, gen, () => this.copy.run('UPDATE boards SET attempted_at = ? WHERE board = ?', this.clock(), board));
    if (snap) {
      const s = await this.snapshot(board, gen);
      if (s.stop || s.gone || s.status) return { events: 0, more: false, ...s };
    }
    const e = await this.events(board, gen, postWrite ? POST_WRITE.pages : EVENT_PAGES);
    if (e.stop || e.expired || e.gone || e.status) return { events: 0, more: false, ...e };
    const t = await this.threads(board, gen, postWrite ? POST_WRITE.reads : DIRTY_READS);
    if (t.stop || t.gone || t.status) return { ...t, events: e.events, more: e.more };
    // G23: synced_at moves only when the round reached the board's head. R2-1: a thread too large to read is not a
    // failure of the board: it counts as clean, for synced_at and the inbox, with the reason thread_too_large (A2: or
    // thread_invalid), in every sync while the root stays set aside (A1).
    const status = snap && again ? 'reread' : 'ok';
    const reason = this.asideReason(board);
    this.setStatus(board, gen, status, reason, { synced: !e.more });
    return { status, reason, events: e.events, more: e.more };
  }

  // The server's inbox for the boards that pulled cleanly this round (G15). A failure keeps the old items.
  async inbox(boards) {
    if (!boards.length) return 'pending';
    const r = await this.get(`/inbox?boards=${boards.map(enc).join(',')}`);
    if (r.locked) return 'locked';
    if (r.tooLarge) return 'too_large';
    if (r.stop) return r.stop;
    if (r.http === 403) return 'forbidden';
    if (r.http) return 'usage';
    if (!Array.isArray(r.body.items)) return 'usage';
    const want = new Set(boards);
    this.copy.tx(() => {
      for (const b of boards) this.copy.run('DELETE FROM inbox WHERE board = ?', b);
      for (const raw of r.body.items) {
        const it = cleanInboxItem(raw);
        if (validInboxItem(it) && want.has(it.board)) this.copy.run('INSERT INTO inbox (board, json) VALUES (?, ?)', it.board, JSON.stringify(it));
      }
    });
    return 'ok';
  }
}

const empty = (inbox) => ({ boards: [], inbox });

// Pull one server. sent: the `sync --json` entry of the send that ran just before (its preflight is reused, G3), or
// null. board: pull only that board, as the post-write pull does (mode 'write': no snapshot, at most 2 events pages and
// 5 thread reads, no inbox, G18). Returns `pulled`: { boards: [{ board, status, reason, events, more }], inbox }.
export async function pullServer({ home, name, env = process.env, mode = 'sync', sent = null, board: only = null }) {
  const config = loadRouting({ ...env, WAYSTONE_HOME: home });
  const entry = config?.valid ? config.servers.get(name) ?? null : null;
  if (!entry) return empty('unsynced');
  const postWrite = only !== null;
  const now = clock(env)();
  const state = openServerStore(home, name);
  let copy = null;
  let holder = null;
  try {
    let set;
    const ro = openCopyRead(home, name);
    try { set = syncedSet(config, name, state, ro && !ro.unreadable ? ro : null); } finally { if (ro && !ro.unreadable) ro.close(); }
    const hasCopy = existsSync(copyFile(home, name));
    // Nothing to pull and nothing copied: no request at all.
    if (!set.size && !hasCopy) return empty('ok');
    if (postWrite && !set.has(only)) return empty('unsynced');

    const pre = sent?.pre ?? await preflight({ store: state, name, entry, env, mode, now });
    if (!pre.ok) return empty(STOP_STATUS[pre.reason] ?? 'unreachable');
    // G22: the blocking marks and a token that cannot be read stop a pull; deprecation, renamed and a 401 do not.
    if (getMarks(state).some((m) => BLOCKING.includes(m.kind) || (m.kind === 'token' && m.blocking))) return empty('marked');
    if (sent?.reason === 'unreachable') return empty('unreachable');
    const backoff = kvGet(state, 'backoff');
    if (mode !== 'now' && backoff && backoff.until > now) return empty('backoff');

    // R-VER-C8, G26: a server without board-snapshot gets no pull request at all.
    if (!(kvGet(state, 'meta')?.capabilities ?? []).includes('board-snapshot')) {
      if (postWrite) return empty('capability_missing');
      return { boards: [...set].map((board) => ({ board, status: 'capability_missing', reason: 'board-snapshot', events: 0, more: false })), inbox: 'capability_missing' };
    }

    copy = openCopy(home, name);
    holder = takeLock(copy);
    if (!holder) return empty('locked');
    const p = new Pull({ name, entry, env, state, copy, tok: pre.tok, timeoutMs: pre.timeoutMs, holder, deadline: postWrite ? Date.now() + pre.timeoutMs : null });

    copy.tx(() => {
      // A crash left staged rows: a pull starts without them (G7).
      copy.run('DELETE FROM staging');
      // G11: another token reads with other rights, so the copy built with the old one goes. G10: another URL may be
      // another store, so every board is read again.
      const th = sha256(`copy\n${pre.tok.token}`);
      const uh = urlHash(entry.url);
      const oldT = ckvGet(copy, 'token_hash');
      const oldU = ckvGet(copy, 'url_hash');
      if (oldT !== null && oldT !== th) {
        for (const t of ['messages', 'tasks', 'links', 'dirty', 'oversized', 'inbox']) copy.run(`DELETE FROM ${t}`);
        copy.run('UPDATE boards SET cursor = NULL, needs_snapshot = 1, synced_at = NULL');
      } else if (oldU !== null && oldU !== uh) {
        copy.run('UPDATE boards SET needs_snapshot = 1');
        copy.run('DELETE FROM inbox');
      }
      ckvSet(copy, 'token_hash', th);
      ckvSet(copy, 'url_hash', uh);
      for (const b of set) if (!copy.get('SELECT 1 AS x FROM boards WHERE board = ?', b)) copy.run("INSERT INTO boards (board, generation, status) VALUES (?, ?, 'pending')", b, nextGeneration(copy));
      // A board that left the set by any route but unfollow keeps its copy and is not pulled.
      for (const r of copy.all('SELECT board FROM boards')) if (!set.has(r.board)) copy.run("UPDATE boards SET status = 'unsynced', reason = NULL WHERE board = ?", r.board);
    });

    const order = postWrite ? [only] : [...set];
    const results = new Map();
    let reread = false;
    let stopped = null;
    for (let i = 0; i < order.length; i++) {
      const b = order[i];
      const r = await p.board(b, { postWrite });
      if (r.stop) { stopped = r.stop; results.set(b, { status: r.stop, reason: null, events: 0, more: false }); break; }
      if (r.expired) {
        // R-SYNC-C1: a 410, or a 400 on `after`, re-reads every synced board by snapshot. needs_snapshot is set first, in
        // one transaction, so a crash part-way still re-reads the rest at the next pull (G7). At most once for each
        // sync (G9); a post-write pull leaves the re-read to the next sync.
        if (reread || postWrite) {
          p.setStatus(b, Number(copy.get('SELECT generation FROM boards WHERE board = ?', b)?.generation), r.expired);
          if (postWrite) copy.tx(() => { for (const x of set) copy.run('UPDATE boards SET needs_snapshot = 1 WHERE board = ?', x); });
          results.set(b, { status: r.expired, reason: null, events: 0, more: false });
          stopped = 'expired';
          break;
        }
        reread = true;
        copy.tx(() => { for (const x of set) copy.run('UPDATE boards SET needs_snapshot = 1 WHERE board = ?', x); });
        results.clear();
        i = -1;
        continue;
      }
      if (r.gone) { results.set(b, { status: 'unsynced', reason: null, events: 0, more: false }); continue; }
      results.set(b, { status: r.status, reason: r.reason ?? null, events: r.events ?? 0, more: r.more ?? false });
    }

    const rest = stopped && stopped !== 'expired' ? stopped : 'pending';
    const boards = order.map((b) => ({ board: b, ...(results.get(b) ?? { status: rest, reason: null, events: 0, more: false }) }));
    if (!postWrite) for (const r of copy.all('SELECT board FROM boards ORDER BY board')) if (!set.has(r.board)) boards.push({ board: r.board, status: 'unsynced', reason: null, events: 0, more: false });
    let inbox;
    if (postWrite) inbox = 'pending';
    else if (stopped && stopped !== 'expired') inbox = stopped;
    else inbox = await p.inbox(boards.filter((b) => (b.status === 'ok' || b.status === 'reread') && BOARD_RE.test(b.board)).map((b) => b.board));
    return { boards: boards.map(({ board, status, reason, events, more }) => ({ board, status, reason, events, more })), inbox };
  } finally {
    if (holder) releaseLock(copy, holder);
    copy?.close();
    state.close();
  }
}
