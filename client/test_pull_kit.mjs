// test_pull_kit.mjs — what the W2-2 pull and read tests share (not a test: it registers none). A box is a waystone home
// with one routed project (board team-web on server `example`) and a fake server that lists board-snapshot.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { metaBody, newId, startFake } from './fakeserver.mjs';
import { ALICE, newRook, rkAsync, routedRepo, tokenEnv } from './testkit.mjs';

export const KEY = 'git.example.test/org/web';
export const WEB = 'team-web';
export const T0 = Date.parse('2030-01-01T00:00:00.000Z');
export const MIN = 60_000;
export const at = (ms) => ({ WAYSTONE_NOW: new Date(ms).toISOString(), WAYSTONE_JITTER: '0' });
export const keys = (o) => Object.keys(o ?? {}).sort();
export const STATUSES = ['ok', 'reread', 'pending', 'unsynced', 'forbidden', 'board_not_found', 'capability_missing', 'marked', 'backoff', 'locked', 'unreachable', 'too_large', 'cursor_expired', 'usage', 'snapshot_incomplete'];
// A body text past the 20 MiB that a pull read accepts (Revision 4): too large for any pull read.
export const overCap = () => 'x'.repeat(21 * 1024 * 1024);
// The capabilities of a 0.4.0 server in production (no test-mode), without board-snapshot: a test turns that one on.
export const BASE_CAPS = ['batch', 'checkout', 'events.wait', 'files', 'links', 'mcp', 'move', 'shared-tasks'];
const withSnapshot = () => ['batch', 'board-snapshot', ...BASE_CAPS.slice(1)];

// A fake server that lists board-snapshot (G26: a test turns it on explicitly), with the boards given.
export async function snapFake({ name = 'example', boards = [WEB], snapshot = true } = {}) {
  const f = await startFake({ name, meta: metaBody(name, { capabilities: snapshot ? withSnapshot() : BASE_CAPS }) });
  for (const b of boards) f.addBoard(b);
  return f;
}

// A box: the home, the fake server and the routed checkout.
export async function box(opts = {}) {
  const b = newRook();
  const f = await snapFake(opts);
  const r = routedRepo(b, { url: f.url });
  return { b, f, r };
}

// A message record with the 14 keys (message.schema.json), for a scripted page.
export const msg = (text, extra = {}) => ({ id: newId(), channel: 'c', text, re: null, replyTo: null, by: 'bob', labels: {}, reactions: {}, attachments: [], blocks: [], from: null, noSync: false, revision: 1, createdAt: new Date().toISOString(), ...extra });
export const MESSAGE_KEYS = ['attachments', 'blocks', 'by', 'channel', 'createdAt', 'from', 'id', 'labels', 'noSync', 're', 'reactions', 'replyTo', 'revision', 'text'];
export const isPath = (e, re) => re.test(e.path.split('?')[0]);

// One item of the server inbox (inbox-item.schema.json): its id is qualified.
export const serverItem = (type, extra = {}) => ({ id: `example:${extra.board ?? WEB}:${type === 'link' ? 'lnk' : 'msg'}_${newId().slice(4)}`, type, board: WEB, channel: 'c', by: 'bob', for: 'alice', createdAt: new Date().toISOString(), question: `a ${type}?`, options: [], recommendation: null, source: null, ...extra });

// A post that the server refuses at op level (422): it stays in the outbox as `refused`.
export function refusePosts(f, text = 'refused') {
  const fallback = f.opResult;
  f.opResult = (op, i, req) => (op.op === 'message.post' && op.body?.text === text ? { status: 422, error: { reason: 'invalid_request', message: 'invalid request', hint: null, next: [] } } : fallback(op, i, req));
}

export const qid = (id, board = WEB, server = 'example') => `${server}:${board}:${id}`;

// Any CLI command with --json, without blocking this process (the fake server runs in it).
export async function cli(b, args, extra = {}, cwd, opts = {}) {
  const r = await rkAsync(b, [...args, '--json'], tokenEnv(ALICE, extra), { cwd, ...opts });
  let json = null;
  try { json = JSON.parse(r.out); } catch { /* none */ }
  let error = null;
  try { error = JSON.parse(r.err.trim()); } catch { /* none */ }
  return { ...r, result: json, error };
}

export const serverEntry = (s, name = 'example') => s.result?.servers?.find((x) => x.name === name);
export const pulledOf = (s, name = 'example') => serverEntry(s, name)?.pulled;
export const boardOf = (s, board = WEB, name = 'example') => pulledOf(s, name)?.boards?.find((x) => x.board === board);

// copy.db of a server, opened read-only, only when it exists: a test must never create it (C31).
export const copyPath = (b, server = 'example') => join(b.rk, 'servers', server, 'copy.db');
export function copyRows(b, sql, params = [], server = 'example') {
  const file = copyPath(b, server);
  if (!existsSync(file)) return null;
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}
// The message IDs the copy holds for a board (deleted rows included), sorted.
export const copyIds = (b, board = WEB, server = 'example') => (copyRows(b, 'SELECT id FROM messages WHERE board = ? ORDER BY id', [board], server) ?? []).map((x) => x.id);
// Every row of every table that names `board` (the tables of the frozen copy.db schema that have a board column).
export function rowsNaming(b, board, server = 'example') {
  const out = {};
  for (const t of ['boards', 'messages', 'tasks', 'links', 'follows', 'dirty', 'staging', 'inbox']) {
    const rows = copyRows(b, `SELECT * FROM ${t} WHERE board = ?`, [board], server);
    if (rows?.length) out[t] = rows.length;
  }
  return out;
}
export const fileBytes = (p) => (existsSync(p) ? readFileSync(p) : Buffer.alloc(0));

// Wait until `cond()` holds, polling every 20 ms, or fail after `ms`.
export async function until(cond, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out after ${ms} ms waiting for ${what}`);
}

// A CLI run that a test kills: start it, wait for `cond`, SIGKILL the child it started, and return its result.
export async function killWhen(b, args, extra, cwd, cond, what) {
  let child;
  const done = cli(b, args, extra, cwd, { onStart: (p) => { child = p; } });
  try {
    await until(cond, 15_000, what);
  } finally {
    child?.kill('SIGKILL');
  }
  return done;
}

// The `after` of each logged /events request for a board, in order.
export const afters = (f, board = WEB) => f.pulls(board).map((e) => f.query(e).get('after'));
// What the model answers to a logged request (a pure replay: the model has not changed since).
export const replay = (f, e) => f.serve(e).body;
