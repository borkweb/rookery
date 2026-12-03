// test_shared_kit.mjs — what the wave 4 shared-task client tests share (not a test file): a fake server that serves
// shared task views, joins with an epoch and a token, and finish, behind a meta that lists shared-tasks or not.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { applied, metaBody, startFake, taskView } from './fakeserver.mjs';
import { newRook, routedRepo } from './testkit.mjs';
import { BASE_CAPS } from './test_pull_kit.mjs';

// A 0.2.0 server's capabilities: no board-snapshot and no shared-tasks.
export const OLD_CAPS = BASE_CAPS.filter((c) => c !== 'shared-tasks');
export const T = 'example:team-web:msg_0000000000aa';
export const TID = 'msg_0000000000aa';

// A shared task view (task.schema.json with the six shared keys).
export const sharedView = (body = {}, extra = {}) => taskView('ready', {
  participation: 'shared', max: body.max ?? null, completion: body.completion ?? 'any', blind: body.blind ?? false,
  participants: [], results: [], ...extra,
});

// The op results of a server with shared tasks. A create with participation shared gets a shared view, and a create
// from a root in `singles` gets that root's single task (R-IDEM-8). A join, or a claim, gets the claim result of a new
// participation: the next epoch of its task and a fresh token, which f.tokens collects. Any other task op gets a view.
export function serveShared(f, name = 'example', { singles = new Set() } = {}) {
  const base = applied(name);
  const epochs = new Map();
  f.tokens = [];
  f.opResult = (op, i, req) => {
    const a = base(op, i, req);
    const root = op.body?.root;
    if (root) {
      a.result.message.id = root.split(':').pop();
      a.result.ref = `${name}:${op.board}:${a.result.message.id}`;
    }
    const id = a.result.message.id;
    if (op.op === 'task.create') {
      a.result.task = singles.has(root) || op.body?.participation !== 'shared' ? taskView('ready') : sharedView(op.body);
      if (singles.has(root)) a.status = 200;
    } else if (op.op === 'task.join' || op.op === 'task.claim') {
      const epoch = (epochs.get(id) ?? 0) + 1;
      epochs.set(id, epoch);
      const token = randomBytes(16).toString('hex');
      f.tokens.push(token);
      const until = new Date(Date.now() + 1_800_000).toISOString();
      a.result = { ...a.result, task: sharedView({}, { participants: [{ by: 'alice', epoch, until }] }), epoch, token, until, leaseMs: op.body?.leaseMs ?? 1_800_000 };
    } else if (op.op.startsWith('task.')) {
      a.result.task = sharedView();
    }
    return a;
  };
  return f;
}

// A home, a fake server and a routed checkout. `shared` false is a 0.2.0 server: contract 0.2.0, no shared-tasks.
export async function sharedBox({ shared = true, singles } = {}) {
  const b = newRook();
  const meta = shared ? metaBody('example', { capabilities: BASE_CAPS }) : metaBody('example', { minimum: '0.2.0', current: '0.2.0', capabilities: OLD_CAPS });
  const f = serveShared(await startFake({ name: 'example', meta }), 'example', { singles });
  const r = routedRepo(b, { url: f.url });
  return { b, f, r };
}

// The ops of every /batch request, flat, in order.
export const sentOps = (f) => f.batches().flat();

// Rows of the server's outbox store (state.db), opened read-only, only when it exists.
export function stateRows(b, sql, params = [], server = 'example') {
  const file = join(b.rk, 'servers', server, 'state.db');
  if (!existsSync(file)) return null;
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}
export const claimRows = (b, task) => (stateRows(b, 'SELECT board, task, agent, epoch, token FROM claims WHERE task = ?', [task]) ?? []);
