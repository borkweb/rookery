// fakeserver.mjs — a scriptable waystone server for the W2-1 client tests (not a test file). It serves only what the
// transport-fault tests need (test ruling 4): GET /meta and POST /batch, with no Waystone-Contract-Supported header, the
// version refusals, clientVersion null, Deprecation and Sunset, no answer at all, 5xx, 429 and 3xx. Every case that a
// real server can produce goes to server-node (testkit's startServerNode). It logs every request, so a test can assert
// what was not sent.
//
//   const f = await startFake({ name: 'example' });
//   f.url                      http://127.0.0.1:<port>/
//   f.log                      [{ method, path, headers (lower-case names), body (parsed JSON, or the raw text) }]
//                              each entry's `closed` (not enumerable) turns true when it is answered or its connection closes
//   f.batches()                the ops of each POST /batch, one array per request
//   f.meta                     the GET /meta body; change it in place (f.meta.contract.minimum = '0.4.0')
//   f.headers                  headers added to every answer (f.headers.Deprecation = '@1796083200')
//   f.supported = false        drop Waystone-Contract-Supported from every answer
//   f.answer = fn | null       fn(req) for any request but GET /meta: return { status, headers, body, delayMs? } or HANG
//   f.metaAnswer = fn | null   the same, for GET /meta
//   f.opResult = fn            fn(op, index, req): one batch result { status, result | error }; the default applies it
//   f.delay = ms               wait this long before each answer, so that two clients overlap
//   await f.close()
//
// The board model (W2-2 pull and read). A request that f.answer does not take (it returns null) and that is not meta or
// batch goes to a small stateful model of boards, messages, task views, links, an event list and a server inbox. It
// serves GET /events, GET /events/head, GET /boards/{b}/snapshot, GET /boards/{b}/messages/{id} and GET /inbox in the
// shapes of spec/schemas (eventsPage, snapshotPage, threadView, inboxPage). The model never changes on a batch: a test
// writes the server's state through these calls, as another actor would.
//   f.addBoard('web')                         a board that exists and that the token can read
//   f.post('web', { text, id, channel, re, by, labels }) -> message   a root, or a reply when `re` names its root
//   f.edit('web', id, { text, labels })       message.edited
//   f.del('web', id)                          a soft delete (R-MSG-8) and message.deleted; snapshots leave it out
//   f.move(id, 'web', 'ops')                  moves the thread; message.moved on both boards, payload { from, to }
//   f.setTask('web', id, view, type, payload) sets the task view and emits `type` (default task.created)
//   f.addLink('web', id, link)                adds a link from the root and emits link.added
//   f.emit('web', type, { id, payload })      any event, with the message as stored now
//   f.inboxItems = [item]                     the server inbox (inbox-item.schema.json), filtered by `boards`
//   f.forbid.add('web') / f.missing.add('x')  403 forbidden on every route of that board / 404 board_not_found
//   f.expireNext = 'web' | true               the next GET /events that names that board (true: any) gets 410
//   f.pageSize = { events, snapshot }         a server page cap below `limit` (default: maxPageSize)
//   f.threadCursor = 'c9999999999'            the cursor of every thread read (default: the head)
//   f.beforeSnapshotPage = fn(board, index)   runs before a snapshot page is read (a post between two pages)
//   f.query(entry)                            the URLSearchParams of a logged request
//   f.pulls(board?) / f.snapshots(board?) / f.threadReads(board?) / f.inboxReads()   the logged requests of each kind
//   f.cursor()                                the model's head
import { createServer } from 'node:http';
import { CONTRACT } from './lib/profile.mjs';

export const HANG = Symbol('hang');
export { CONTRACT };

// The meta body of a server that accepts the client: the shape of spec/fixtures/meta.json.
export function metaBody(name, { minimum = '0.2.0', current = CONTRACT, capabilities } = {}) {
  return {
    contract: { minimum, current },
    server: { name, software: 'fake', softwareVersion: '0.0.0' },
    capabilities: capabilities ?? ['batch', 'checkout', 'events.wait', 'files', 'links', 'mcp', 'move'],
    limits: {
      maxTextChars: 10000, maxAttachments: 10, maxFileBytes: 26214400, maxInlineFileBytes: 1048576, maxLabelValueBytes: 256,
      defaultLeaseMs: 1800000, minLeaseMs: 1000, maxLeaseMs: 86400000, maxCheckoutLeaseMs: 259200000, maxWaitMs: 20000,
      maxBatchOps: 100, maxPageSize: 500, idempotencyRetentionMs: 604800000, eventRetentionMs: 2592000000, mcpSessionIdleMs: 86400000,
    },
    proofPolicy: { origins: ['server'] },
    auth: { scheme: 'bearer' },
    mcp: { path: '/mcp', protocolVersions: ['2025-11-25', '2025-06-18', '2025-03-26'] },
    testMode: false,
    now: new Date().toISOString(),
  };
}

// A version refusal body (spec/fixtures/upgrade-required.json): `upgrade` is 'client' (426 upgrade_required) or
// 'server' (400 server_upgrade_required).
export function refusal({ upgrade = 'client', minimum = '0.5.0', current = '0.6.0', clientVersion = CONTRACT } = {}) {
  const client = upgrade === 'client';
  const hint = client ? 'update the waystone client' : "ask the server's operator to update it";
  return {
    status: client ? 426 : 400,
    headers: client ? { Upgrade: `waystone-contract/${current}` } : {},
    body: {
      reason: client ? 'upgrade_required' : 'server_upgrade_required',
      message: client ? `this server accepts contract ${minimum} and later 0.x versions; the client sent ${clientVersion}` : `the client speaks contract ${clientVersion}`,
      hint, next: [hint], upgrade, contract: { minimum, current }, clientVersion,
    },
  };
}

export const errorBody = (reason, extra = {}) => ({ reason, message: reason.replace(/_/g, ' '), hint: null, next: [], ...extra });

const CREATES = { 'message.post': 'post', 'card.write': 'card', 'task.create': 'task', 'schema.create': 'schema' };
let seq = 0;

// The default result of one op: applied, as a server would answer it. A create's ID is the proposed one.
export function applied(name) {
  return (op) => {
    const cursor = `c${String(++seq).padStart(10, '0')}`;
    const id = op.body?.id ?? (typeof op.target === 'string' ? op.target.split(':').pop() : `msg_fake${String(seq).padStart(8, '0')}`);
    const message = { id, channel: op.body?.channel ?? 'c', text: op.body?.text ?? '', re: null, replyTo: null, by: 'alice', labels: {}, reactions: {}, attachments: [], blocks: [], from: null, noSync: true, revision: 1, createdAt: new Date().toISOString() };
    return { status: op.op in CREATES ? 201 : 200, result: { ref: `${name}:${op.board}:${id}`, message, cursor } };
  };
}

export async function startFake({ name = 'example', meta } = {}) {
  const f = {
    log: [], meta: meta ?? metaBody(name), headers: {}, supported: true, answer: null, metaAnswer: null, delay: 0,
    opResult: applied(name),
  };
  addModel(f, name);
  const sockets = new Set();
  const range = () => `min=${f.meta.contract.minimum}, current=${f.meta.contract.current}`;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body = text;
      try { body = text ? JSON.parse(text) : null; } catch { /* the raw text */ }
      const entry = { method: req.method, path: req.url, headers: { ...req.headers }, body };
      f.log.push(entry);
      // Not enumerable, so a test that compares log entries sees the same keys: true once the answer was sent or the
      // connection closed (a client that gave up on a request it never got an answer to).
      Object.defineProperty(entry, 'closed', { value: false, writable: true, enumerable: false });
      res.once('close', () => { entry.closed = true; });
      const isMeta = req.method === 'GET' && req.url.split('?')[0] === '/meta';
      const fn = isMeta ? f.metaAnswer : f.answer;
      let out = fn ? fn(entry) : null;
      if (out === HANG) return; // no answer; close() destroys the socket
      if (!out) {
        if (isMeta) out = { status: 200, body: f.meta };
        else if (req.method === 'POST' && req.url === '/batch') {
          const ops = body?.ops ?? [];
          const results = ops.map((op, i) => ({ index: i, op: op.op, ...f.opResult(op, i, entry) }));
          out = { status: 200, body: { results, cursor: `c${String(++seq).padStart(10, '0')}` } };
        } else out = route(f, name, entry) ?? { status: 404, body: errorBody('route_not_found') };
      }
      const headers = { ...(f.supported && out.supported !== false ? { 'Waystone-Contract-Supported': range() } : {}), ...f.headers, ...(out.headers ?? {}) };
      const payload = out.body === undefined ? '' : typeof out.body === 'string' ? out.body : JSON.stringify(out.body);
      if (payload && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['Content-Type'] = typeof out.body === 'string' ? 'text/plain' : 'application/json';
      const send = () => { res.writeHead(out.status, headers); res.end(payload); };
      const wait = out.delayMs ?? f.delay;
      if (wait > 0) setTimeout(send, wait); else send();
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  f.port = server.address().port;
  f.url = `http://127.0.0.1:${f.port}/`;
  f.batches = () => f.log.filter((e) => e.method === 'POST' && e.path === '/batch').map((e) => e.body?.ops ?? []);
  const kind = (re, board) => f.log.filter((e) => e.method === 'GET' && re.test(e.path.split('?')[0]) && (board === undefined || boardOf(f, e) === board));
  f.query = (e) => new URL(e.path, 'http://x').searchParams;
  f.pulls = (board) => kind(/^\/events$/, board);
  f.snapshots = (board) => kind(/^\/boards\/[^/]+\/snapshot$/, board);
  f.threadReads = (board) => kind(/^\/boards\/[^/]+\/messages\/[^/]+$/, board);
  f.inboxReads = () => kind(/^\/inbox$/);
  f.nonMeta = () => f.log.filter((e) => !(e.method === 'GET' && e.path.split('?')[0] === '/meta'));
  f.clear = () => { f.log.length = 0; };
  f.close = () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); });
  return f;
}

// A loopback URL with nothing listening: every request to it is refused at once (a transport error, no time-out).
export async function deadUrl() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return `http://127.0.0.1:${port}/`;
}

// ---- the board model -----------------------------------------------------------------------------------------------

const cur = (n) => `c${String(n).padStart(10, '0')}`;
const posOf = (c) => (/^c\d{10}$/.test(c ?? '') ? Number(c.slice(1)) : null);
let ids = 0;
export const newId = () => `msg_fake${Date.now().toString(36)}${String(++ids).padStart(6, '0')}`;
const iso = () => new Date().toISOString();

// A task view with every required key of task.schema.json.
export function taskView(state = 'ready', extra = {}) {
  return { state, owner: 'alice', for: null, needs: [], claim: null, leaseMs: 1800000, result: null, reason: null, blockKind: null, requireVerified: false, ...extra };
}

// The board a logged request is about: the path's board, else the only name in `boards`.
function boardOf(f, e) {
  const p = e.path.split('?')[0].split('/');
  if (p[1] === 'boards') return decodeURIComponent(p[2]);
  const b = f.query(e).get('boards');
  return b === null ? undefined : b;
}

function addModel(f, name) {
  const boards = new Map(); // name -> { msgs: Map id -> { m, root, deleted, seq }, tasks: Map, links: Map id -> [link] }
  const events = [];
  const movedAway = new Map(); // `${board}:${id}` -> the board it went to
  let seqNo = 0;
  f.forbid = new Set();
  f.missing = new Set();
  f.inboxItems = [];
  f.expireNext = null;
  f.pageSize = {};
  f.threadCursor = null;
  f.beforeSnapshotPage = null;
  f.cursor = () => cur(events.length);
  f.addBoard = (b) => { if (!boards.has(b)) boards.set(b, { msgs: new Map(), tasks: new Map(), links: new Map() }); return b; };
  const need = (b) => { f.addBoard(b); return boards.get(b); };
  const emit = (board, type, { id, payload = {}, actor = 'bob' } = {}) => {
    const row = id ? need(board).msgs.get(id) : null;
    const e = { cursor: cur(events.length + 1), type, createdAt: iso(), board, actor, payload, ...(row ? { message: structuredClone(row.m) } : {}) };
    events.push(e);
    return e;
  };
  f.emit = emit;
  f.post = (b, { text = 'hello', id = newId(), channel = 'c', re = null, by = 'bob', labels = {} } = {}) => {
    const m = { id, channel, text, re, replyTo: re, by, labels, reactions: {}, attachments: [], blocks: [], from: null, noSync: false, revision: 1, createdAt: iso() };
    need(b).msgs.set(id, { m, root: re ?? id, deleted: false, seq: ++seqNo });
    emit(b, 'message.posted', { id, actor: by });
    return m;
  };
  f.edit = (b, id, { text, labels } = {}) => {
    const r = need(b).msgs.get(id);
    if (text !== undefined) r.m.text = text;
    if (labels) r.m.labels = { ...r.m.labels, ...labels };
    r.m.revision += 1;
    return emit(b, 'message.edited', { id });
  };
  f.del = (b, id) => {
    const r = need(b).msgs.get(id);
    // R-MSG-8: a delete is soft.
    r.deleted = true;
    Object.assign(r.m, { text: '', blocks: [], attachments: [], revision: r.m.revision + 1, labels: { ...r.m.labels, 'waystone.deleted': 'true', 'waystone.inbox': 'done' } });
    return emit(b, 'message.deleted', { id });
  };
  f.setTask = (b, id, view, type = 'task.created', payload = {}) => {
    need(b).tasks.set(id, view);
    return emit(b, type, { id, payload });
  };
  f.addLink = (b, id, link) => {
    const x = need(b);
    x.links.set(id, [...(x.links.get(id) ?? []), link]);
    return emit(b, 'link.added', { id, payload: { link } });
  };
  f.move = (id, from, to) => {
    const a = need(from);
    const z = need(to);
    for (const [k, r] of [...a.msgs]) {
      if (r.root !== id) continue;
      a.msgs.delete(k);
      z.msgs.set(k, r);
      movedAway.set(`${from}:${k}`, to);
    }
    for (const t of [a.tasks, a.links]) if (t.has(id)) { (t === a.tasks ? z.tasks : z.links).set(id, t.get(id)); t.delete(id); }
    emit(from, 'message.moved', { id: null, payload: { from, to } }).message = structuredClone(z.msgs.get(id).m);
    emit(to, 'message.moved', { id, payload: { from, to } });
  };
  f.message = (b, id) => boards.get(b)?.msgs.get(id)?.m;
  f.model = { boards, events };
  f.route = (entry) => route(f, name, entry);

  const access = (b) => {
    if (f.forbid.has(b)) return { status: 403, body: errorBody('forbidden') };
    if (f.missing.has(b) || !boards.has(b)) return { status: 404, body: errorBody('board_not_found') };
    return null;
  };
  const limitOf = (q, cap) => {
    const raw = q.get('limit');
    if (raw === null) return Math.min(100, cap);
    if (!/^[1-9]\d*$/.test(raw)) return null;
    return Math.min(Number(raw), cap);
  };
  const max = () => f.meta.limits?.maxPageSize ?? 500;

  f.serve = (entry) => {
    const u = new URL(entry.path, 'http://x');
    const q = u.searchParams;
    const p = u.pathname.split('/').map((x) => decodeURIComponent(x));
    if (entry.method !== 'GET') return null;
    if (u.pathname === '/events/head') return { status: 200, body: { cursor: f.cursor() } };
    if (u.pathname === '/events') {
      const names = (q.get('boards') ?? '').split(',').filter(Boolean);
      if (!names.length) return { status: 400, body: errorBody('usage') };
      for (const b of names) if (f.forbid.has(b) || f.missing.has(b) || !boards.has(b)) return { status: 403, body: errorBody('forbidden') };
      const limit = limitOf(q, Math.min(max(), f.pageSize.events ?? Infinity));
      if (limit === null) return { status: 400, body: errorBody('usage') };
      const after = q.get('after');
      const from = after === null ? 0 : posOf(after);
      if (from === null || from > events.length) return { status: 400, body: errorBody('usage') };
      if (f.expireNext === true || names.includes(f.expireNext)) {
        f.expireNext = null;
        return { status: 410, body: { reason: 'cursor_expired', message: `the cursor ${after} is older than this server keeps events (7 days)`, hint: "read the boards again and continue from the read's cursor", next: ["read the boards again and continue from the read's cursor"] } };
      }
      const match = events.slice(from).filter((e) => names.includes(e.board));
      const page = match.slice(0, limit);
      const more = match.length > limit;
      return { status: 200, body: { events: page, cursor: more ? page[page.length - 1].cursor : f.cursor(), more } };
    }
    if (u.pathname === '/inbox') {
      const names = q.get('boards') === null ? null : q.get('boards').split(',').filter(Boolean);
      for (const b of names ?? []) if (f.forbid.has(b) || f.missing.has(b) || !boards.has(b)) return { status: 403, body: errorBody('forbidden') };
      return { status: 200, body: { items: f.inboxItems.filter((i) => !names || names.includes(i.board)), cursor: f.cursor() } };
    }
    if (p[1] === 'boards' && p.length === 4 && p[3] === 'snapshot') {
      const b = p[2];
      const bad = access(b);
      if (bad) return bad;
      const limit = limitOf(q, Math.min(max(), f.pageSize.snapshot ?? Infinity));
      if (limit === null) return { status: 400, body: errorBody('usage') };
      const after = q.get('after');
      let start = 0;
      if (after !== null) {
        const m = /^p(\d+)$/.exec(after);
        if (!m) return { status: 400, body: errorBody('usage') };
        start = Number(m[1]);
      }
      f.beforeSnapshotPage?.(b, start === 0 ? 0 : start / limit);
      const cursor = f.cursor();
      const x = boards.get(b);
      const all = [...x.msgs.values()].filter((r) => !r.deleted).sort((r, s) => r.seq - s.seq);
      const rows = all.slice(start, start + limit);
      const messages = rows.map((r) => structuredClone(r.m));
      const tasks = rows.filter((r) => x.tasks.has(r.m.id)).map((r) => ({ ref: `${name}:${b}:${r.m.id}`, task: structuredClone(x.tasks.get(r.m.id)) }));
      const links = rows.flatMap((r) => structuredClone(x.links.get(r.m.id) ?? []));
      const more = start + limit < all.length;
      return { status: 200, body: { board: b, cursor, messages, tasks, links, ...(more ? { next: `p${start + limit}` } : {}), more } };
    }
    if (p[1] === 'boards' && p.length === 5 && p[3] === 'messages') {
      const [b, id] = [p[2], p[4]];
      const bad = access(b);
      if (bad) return bad;
      const x = boards.get(b);
      const r = x.msgs.get(id);
      if (!r && movedAway.has(`${b}:${id}`)) return { status: 409, body: errorBody('message_moved', { location: `${name}:${movedAway.get(`${b}:${id}`)}:${id}` }) };
      if (!r || r.root !== id || r.deleted) return { status: 404, body: errorBody('message_not_found') };
      const replies = [...x.msgs.values()].filter((y) => y.root === id && y.m.id !== id).sort((y, z) => y.seq - z.seq).map((y) => structuredClone(y.m));
      return { status: 200, body: { ref: `${name}:${b}:${id}`, message: structuredClone(r.m), replies, ...(x.tasks.has(id) ? { task: structuredClone(x.tasks.get(id)) } : {}), links: structuredClone(x.links.get(id) ?? []), cursor: f.threadCursor ?? f.cursor() } };
    }
    return null;
  };
}

function route(f, _name, entry) {
  return f.serve(entry);
}
