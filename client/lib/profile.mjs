// profile.mjs — the local profile of the server contract (spec/profiles/local.md): the operations that `rookery ui` serves
// to the web UI, on the store's own functions. The person is always `user`; a local profile p other than `user` is the actor
// `user/p` (R-UI-C4); every qualified ID is `local:<board>:<id>` (R-UI-C5). The access checks (Host, token, Origin and the
// version handshake) are in ui.mjs and run before anything here.
import { readdirSync, statSync } from 'node:fs';
import { fail, usage } from './errors.mjs';
import { EventLog } from './eventlog.mjs';
import { stored } from './files.mjs';
import { inboxOf } from './inbox.mjs';
import { listChannels, readChannel, readThread } from './messages.mjs';
import { iso, makeCtx, messageOf, messageRow, sweepExpired, taskRow, taskView } from './model.mjs';
import { openStore, rookeryHome } from './store.mjs';
import { listTasks } from './tasks.mjs';
import { BOARD_RE, checkChannel, checkLabelKey, checkProfile, jparse, PROFILE_RE } from './util.mjs';
import { versions } from './version.mjs';

export const SERVER_NAME = 'local';
export const CONTRACT = '0.3.0';
export const RANGE = { minimum: CONTRACT, current: CONTRACT };
export const MAX_PAGE = 500;
export const MAX_WAIT_MS = 30_000;
const POLL_MS = 250;
const STATES = ['waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled'];
// Event types of the contract (event.schema.json). The local-only `watcher.failed` never leaves the client (R-EVT-11).
const EVENT_TYPES = new Set(['message.posted', 'message.edited', 'message.deleted', 'message.moved', 'labels.changed', 'reactions.changed', 'schema.created', 'task.created', 'task.ready', 'task.claimed', 'task.renewed', 'task.released', 'task.expired', 'task.broken', 'task.completed', 'task.failed', 'task.blocked', 'task.unblocked', 'task.reopened', 'task.canceled', 'task.assigned', 'task.needs', 'task.joined', 'task.left', 'task.result', 'task.stopped', 'link.added', 'link.removed']);
const ACTOR_RE = /^[a-z][a-z0-9._-]{0,63}(\/[a-z][a-z0-9:._-]{0,63})?$/;
const SOURCE_NAME_RE = /^[a-z][a-z0-9._-]{0,47}$/;
const MSG_RE = /^msg_[0-9a-z]{8,64}$/;
const REF_RE = /^(?:(?:([a-z0-9][a-z0-9._-]{0,63}):)?([a-z0-9][a-z0-9._-]{0,63}):)?(msg_[0-9a-z]{8,64})$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

// ---- the mapping between the local store and the contract (R-UI-C4, R-UI-C5) ---------------------------------------

export const actorOf = (profile) => (profile === null || profile === undefined ? profile : profile === 'user' ? 'user' : `user/${profile}`);
export const qid = (board, id) => `${SERVER_NAME}:${board}:${id}`;

export function mapMessage(m) {
  return { ...m, by: actorOf(m.by), reactions: Object.fromEntries(Object.entries(m.reactions ?? {}).map(([k, v]) => [k, v.map(actorOf)])) };
}

export function mapTask(board, t) {
  return {
    ...t, owner: actorOf(t.owner), for: t.for === null ? null : actorOf(t.for), needs: t.needs.map((n) => qid(board, n)),
    claim: t.claim ? { ...t.claim, by: actorOf(t.claim.by) } : null,
  };
}

function mapPayload(board, type, p) {
  const out = { ...p };
  if ('by' in out && typeof out.by === 'string') out.by = actorOf(out.by);
  if (type === 'reactions.changed' && typeof out.actor === 'string') out.actor = actorOf(out.actor);
  if (type === 'task.assigned') out.for = out.for === null || out.for === undefined ? null : actorOf(out.for);
  if (Array.isArray(out.needs)) out.needs = out.needs.map((n) => qid(board, n));
  return out;
}

// An actor filter (`by`, `for`): a person matches every actor of that person, an actor exactly that actor (R-AUTH-7). Every
// local actor is `user`'s, so `user` matches them all and another person matches none. Returns null (no filter) or
// { person, agent }, agent null for a person.
function actorFilter(value, name) {
  if (value === null || value === undefined) return null;
  if (!ACTOR_RE.test(value)) fail('invalid_profile', `${name} ${JSON.stringify(value.slice(0, 80))} is not a person or an actor`, 'a person such as user, or an actor such as user/claude:1a2b3c4d');
  const [person, agent = null] = value.split('/');
  if (agent === 'user') fail('invalid_profile', `${name}: user is a person, not an agent name`, 'use user for the person acting directly');
  return { person, agent };
}
const actorMatches = (f, profile) => profile !== null && profile !== undefined && f.person === 'user' && (f.agent === null || profile === f.agent);

// ---- request arguments --------------------------------------------------------------------------------------------

function intParam(q, name, { def, max }) {
  const v = q.get(name);
  if (v === null) return def;
  if (!/^[0-9]{1,9}$/.test(v) || Number(v) < 1) usage(`${name} must be a positive integer`);
  return Math.min(Number(v), max);
}

function labelFilter(q) {
  const out = {};
  for (const s of q.getAll('label')) {
    const i = s.indexOf('=');
    if (i < 1) usage(`label ${JSON.stringify(s.slice(0, 40))} is not key=value`);
    out[checkLabelKey(s.slice(0, i), { internal: true })] = s.slice(i + 1);
  }
  return out;
}

const channelFilter = (v) => {
  if (v === null || v === undefined) return undefined;
  checkChannel(v.endsWith('/') ? v.slice(0, -1) : v);
  return v;
};

// The actor of a request: no Rookery-Agent (or `user`) is the person; anything else is an agent with the local profile
// grammar, or source:<name> with the source grammar (R-AUTH-3). Returns the local profile name.
export function agentOf(headers) {
  const h = headers['rookery-agent'];
  if (h === undefined || h === '' || h === 'user') return { profile: 'user', agent: null };
  if (typeof h !== 'string' || !PROFILE_RE.test(h)) checkProfile(String(h));
  if (h.startsWith('source:') && !SOURCE_NAME_RE.test(h.slice(7))) fail('invalid_profile', `${JSON.stringify(h.slice(0, 60))} names no valid source`, 'a source name matches ^[a-z][a-z0-9._-]{0,47}$');
  return { profile: h, agent: h };
}

// A message reference in a path or a list (R-ID-4, R-ID-5). `board` is the board a plain ID means, or null to find it.
function parseRef(raw, board) {
  const m = REF_RE.exec(String(raw));
  if (!m) usage(`${JSON.stringify(String(raw).slice(0, 80))} is not a message reference`, 'a reference is msg_..., <board>:msg_... or local:<board>:msg_...');
  if (m[1] !== undefined && m[1] !== SERVER_NAME) fail('cross_server_reference', `${raw} names the server ${m[1]}; this is ${SERVER_NAME}`, 'links, needs and references stay on one server');
  return { board: m[2] ?? board, id: m[3] };
}

// ---- the profile ------------------------------------------------------------------------------------------------------

export function createProfile({ env, links = () => [] }) {
  const home = rookeryHome(env);
  const stores = new Map();
  const waits = new Set();
  let closed = false;

  const boardNames = () => {
    let names = [];
    try { names = readdirSync(home).filter((f) => f.endsWith('.db')).map((f) => f.slice(0, -3)).filter((n) => BOARD_RE.test(n)); } catch { /* no home yet */ }
    return names.sort();
  };
  const hasBoard = (name) => typeof name === 'string' && BOARD_RE.test(name) && boardNames().includes(name);
  const storeOf = (name) => {
    const s = stores.get(name);
    if (!s) fail('board_not_found', `no board named ${name}`, 'create it from the CLI with --ensure');
    return s;
  };
  const log = new EventLog({ boards: () => boardNames().filter((n) => stores.has(n)), storeOf });

  // Open every board file, now and whenever a new one appears (the CLI creates boards with --ensure).
  async function openBoards() {
    for (const name of boardNames()) {
      if (stores.has(name)) continue;
      const s = await openStore({ env, board: name, create: false });
      if (s) stores.set(name, s);
    }
  }
  async function needBoard(name) {
    if (!hasBoard(name)) fail('board_not_found', `no board named ${JSON.stringify(String(name).slice(0, 64))}`, 'create it from the CLI with --ensure');
    await openBoards();
    return storeOf(name);
  }
  const ctxOf = (store, profile = 'user') => makeCtx({ store, env, actor: profile, step: 'Rookery-Agent header', explicit: true, surface: 'ui' });

  // A list of boards in a query (`boards=a,b`): one the person cannot read, or that does not exist, is 403 forbidden, so the
  // answer does not show which boards exist (R-SEARCH-2, R-EVT-6).
  async function boardList(value) {
    await openBoards();
    if (value === null || value === undefined) return boardNames().filter((n) => stores.has(n));
    const list = [...new Set(value.split(','))];
    for (const b of list) if (!hasBoard(b) || !stores.has(b)) fail('forbidden', `you cannot read the board ${JSON.stringify(b.slice(0, 64))}`, 'GET /boards lists the boards you can read');
    return list;
  }

  const boardView = (name) => ({ name, ref: `${SERVER_NAME}:${name}`, title: name, team: SERVER_NAME, permissions: { read: true, write: true, claim: true, resolve: true, manage: false } });

  function needTarget(ctx, board, raw) {
    const ref = parseRef(raw, board);
    const row = ref.board === board ? messageRow(ctx.store, ref.id) : null;
    if (!row) fail('message_not_found', `no message ${JSON.stringify(String(raw).slice(0, 80))} on ${board}`, 'list a channel with GET /boards/{board}/threads');
    return row;
  }

  function eventOf(board, row, position) {
    const e = { cursor: log.token(position), type: row.type, createdAt: row.created_at, board, actor: actorOf(row.actor ?? 'user'), payload: mapPayload(board, row.type, jparse(row.payload, {})) };
    if (row.message) e.message = mapMessage(jparse(row.message, null));
    return e;
  }

  // Link targets (R-LINK-2, R-LINK-3). Every board is the person's own, so a target is never a stub here.
  function targetOf(board, ctx, row) {
    const m = messageOf(ctx, row);
    const t = row.re ? null : taskRow(ctx.store, row.id);
    const view = t ? taskView(ctx, t) : null;
    const kind = t ? 'task' : m.labels['rookery.card'] ? 'card' : 'message';
    const status = row.deleted ? 'deleted' : view ? view.state : kind === 'card' ? m.labels['rookery.status'] : 'message';
    return { ref: qid(board, row.id), board, id: row.id, status, stub: false, kind, message: mapMessage(m), ...(view ? { task: mapTask(board, view) } : {}) };
  }

  // ---- the operations (spec/profiles/local.md) ----------------------------------------------------------------------

  const ops = {
    getMeta: () => ({
      contract: RANGE,
      server: { name: SERVER_NAME, software: 'rookery', softwareVersion: versions().cli },
      capabilities: ['events.wait', 'files', 'links'],
      limits: {
        maxTextChars: 10000, maxAttachments: 10, maxFileBytes: 26214400, maxInlineFileBytes: 0, maxLabelValueBytes: 256,
        defaultLeaseMs: 1800000, minLeaseMs: 1000, maxLeaseMs: 86400000, maxCheckoutLeaseMs: 86400000, maxWaitMs: MAX_WAIT_MS,
        maxBatchOps: 1, maxPageSize: MAX_PAGE, idempotencyRetentionMs: 604800000, eventRetentionMs: 3153600000000, mcpSessionIdleMs: 86400000,
      },
      proofPolicy: { origins: ['server'] },
      testMode: false,
      now: iso(makeCtx({ store: null, env, actor: 'user' }).now()),
    }),

    getMe: (r) => ({ person: 'user', agent: r.agent, actor: actorOf(r.profile), step: r.agent ? 'Rookery-Agent header' : 'none' }),

    listBoards: async () => { await openBoards(); return { server: SERVER_NAME, boards: boardNames().filter((n) => stores.has(n)).map(boardView) }; },
    getBoard: (r) => boardView(r.board),

    listChannels: (r) => listChannels(ctxOf(r.store)),

    readChannel: (r) => {
      const { q } = r;
      const channel = q.get('channel');
      if (channel === null) usage('channel is required', 'GET /boards/{board}/threads?channel=<channel>');
      channelFilter(channel);
      const by = actorFilter(q.get('by'), 'by');
      const labels = labelFilter(q);
      const limit = intParam(q, 'limit', { def: 20, max: MAX_PAGE });
      const before = q.get('before');
      if (before !== null && !MSG_RE.test(before)) usage('before must be a message id');
      const cursor = log.head();
      const ctx = ctxOf(r.store);
      // readChannel matches one local profile exactly: an actor filter becomes its profile, and the person `user` no filter.
      const threads = by && by.person !== 'user' ? []
        : readChannel(ctx, channel, { by: by?.agent ?? undefined, labels, text: q.get('text') ?? undefined, limit, before: before ?? undefined }).threads;
      return { threads: threads.map((t) => ({ ...t, message: mapMessage(t.message), ...(t.task ? { task: mapTask(r.board, t.task) } : {}) })), cursor };
    },

    readThread: (r) => {
      const cursor = log.head();
      const ctx = ctxOf(r.store);
      const row = needTarget(ctx, r.board, r.params.id);
      const t = readThread(ctx, row.id);
      return { ref: qid(r.board, row.id), message: mapMessage(t.message), replies: t.replies.map(mapMessage), ...(t.task ? { task: mapTask(r.board, t.task) } : {}), links: [], cursor };
    },

    listLinks: (r) => {
      const cursor = log.head();
      needTarget(ctxOf(r.store), r.board, r.params.id);
      return { links: links({ from: { board: r.board } }).filter((l) => l.from === qid(r.board, r.params.id)), cursor };
    },

    listTasks: (r) => {
      const { q } = r;
      const channel = channelFilter(q.get('channel') ?? undefined);
      const states = q.get('state') === null ? undefined : q.get('state').split(',');
      if (states && !states.every((s) => STATES.includes(s))) usage(`state is a comma list of ${STATES.join(', ')}`);
      const forTest = actorFilter(q.get('for'), 'for');
      const repo = q.get('repo');
      if (repo !== null && !SLUG_RE.test(repo)) usage('repo is a repo slug');
      const limit = intParam(q, 'limit', { def: 100, max: MAX_PAGE });
      const before = q.get('before');
      if (before !== null && !MSG_RE.test(before)) usage('before must be a message id');
      const cursor = log.head();
      const ctx = ctxOf(r.store);
      const beforeSeq = before === null ? Infinity : needTarget(ctx, r.board, before).seq;
      const all = listTasks(ctx, { channel, states, repo: repo ?? undefined }).tasks
        .filter(({ message: m, task }) => (!forTest || actorMatches(forTest, task.for)) && messageRow(ctx.store, m.id).seq < beforeSeq);
      return { tasks: all.slice(0, limit).map(({ message: m, task }) => ({ ref: qid(r.board, m.id), message: mapMessage(m), task: mapTask(r.board, task) })), cursor, more: all.length > limit };
    },

    getInbox: async (r) => {
      const boards = await boardList(r.q.get('boards'));
      const repo = r.q.get('repo');
      if (repo !== null && !SLUG_RE.test(repo)) usage('repo is a repo slug');
      const cursor = log.head();
      const items = [];
      for (const board of boards) {
        const ctx = ctxOf(storeOf(board));
        for (const i of inboxOf(ctx, board, repo === null ? {} : { repo })) {
          const row = messageRow(ctx.store, i.id);
          const m = messageOf(ctx, row);
          const item = { id: qid(board, i.id), type: i.type === 'watcher' ? 'card' : i.type, board, channel: i.channel, by: actorOf(i.by), for: 'user', createdAt: i.createdAt, question: i.question, options: i.options, recommendation: i.recommendation, source: i.source };
          if (item.type === 'card') Object.assign(item, { text: m.text, labels: m.labels });
          if (i.type === 'stuck') item.needs = jparse(taskRow(ctx.store, i.id).needs, []).filter((n) => ['failed', 'canceled'].includes(taskRow(ctx.store, n)?.state)).map((n) => qid(board, n));
          items.push({ item, seq: row.seq });
        }
      }
      // Oldest first: by time across boards, by insertion within one (R-INBOX-1).
      items.sort((a, b) => (a.item.createdAt < b.item.createdAt ? -1 : a.item.createdAt > b.item.createdAt ? 1 : a.item.board < b.item.board ? -1 : a.item.board > b.item.board ? 1 : a.seq - b.seq));
      return { items: items.map((x) => x.item), cursor };
    },

    resolveRefs: async (r) => {
      const raw = r.q.get('ids');
      if (raw === null || raw === '') usage('ids is required', 'GET /refs?ids=<ref>,<ref>');
      const refs = raw.split(',').map((x) => parseRef(x, null));
      await openBoards();
      const cursor = log.head();
      const refsOut = refs.map((ref) => {
        const boards = ref.board ? [ref.board] : boardNames().filter((n) => stores.has(n));
        for (const board of boards) {
          if (!stores.has(board)) continue;
          const ctx = ctxOf(storeOf(board));
          const row = messageRow(ctx.store, ref.id);
          if (row) return targetOf(board, ctx, row);
        }
        return fail('message_not_found', `no message ${ref.id}${ref.board ? ` on ${ref.board}` : ''}`, 'check the reference');
      });
      return { refs: refsOut, cursor };
    },

    eventsHead: () => ({ cursor: log.head() }),

    pullEvents: (r) => pull(r),

    downloadFile: (r) => fileOf(r, true),
    fileExists: (r) => fileOf(r, false),
  };

  function fileOf(r, body) {
    const sha = r.params.sha256;
    const path = SHA_RE.test(sha) ? stored(home, `file_${sha}`) : null;
    let st = null;
    try { st = path ? statSync(path) : null; } catch { /* not held */ }
    // A file the person may not read gets the answer of an unknown path (R-FILE-5). Every stored file is the person's own.
    if (!st?.isFile()) fail('route_not_found', 'no such file', null);
    return { file: path, size: st.size, body };
  }

  // GET /events (R-EVT-4 to R-EVT-7, R-LEASE-5, R-LINK-6).
  async function pull(r) {
    const { q } = r;
    if (q.get('boards') === null && q.get('ids') === null) usage('give boards or ids', 'GET /events?boards=<board>');
    const boards = q.get('boards') === null ? [] : await boardList(q.get('boards'));
    const ids = q.get('ids') === null ? [] : q.get('ids').split(',').map((x) => parseRef(x, null));
    const types = q.get('types') === null ? null : new Set(q.get('types').split(','));
    const channel = channelFilter(q.get('channel') ?? undefined);
    const re = q.get('re');
    if (re !== null && !MSG_RE.test(re)) usage('re must be a message id');
    const labels = labelFilter(q);
    const limit = intParam(q, 'limit', { def: 100, max: MAX_PAGE });
    const waitRaw = q.get('wait');
    if (waitRaw !== null && !/^[0-9]{1,9}$/.test(waitRaw)) usage('wait is a number of milliseconds');
    const wait = Math.min(Number(waitRaw ?? 0), MAX_WAIT_MS);
    await openBoards();
    let from = log.parse(q.get('after') ?? undefined);
    // The selected threads: an ID with no board is looked up on every board.
    const threads = new Map();
    for (const ref of ids) {
      for (const board of ref.board ? [ref.board] : boardNames()) {
        if (!stores.has(board)) continue;
        const row = messageRow(storeOf(board), ref.id);
        if (row) { if (!threads.has(board)) threads.set(board, new Set()); threads.get(board).add(row.re ?? row.id); }
      }
    }
    const wanted = new Set([...boards, ...threads.keys()]);
    const matches = (board, row) => {
      if (!EVENT_TYPES.has(row.type)) return false;
      if (!boards.includes(board) && !(threads.get(board)?.has(row.re))) return false;
      if (types && !types.has(row.type)) return false;
      const m = row.message ? jparse(row.message, null) : null;
      if (channel && !(m && (channel.endsWith('/') ? m.channel === channel.slice(0, -1) || m.channel.startsWith(channel) : m.channel === channel))) return false;
      if (re !== null && (m ? m.re ?? m.id : null) !== re) return false;
      if (Object.keys(labels).length) {
        const root = m ? messageRow(storeOf(board), m.re ?? m.id) : null;
        const rootLabels = root ? jparse(root.labels, {}) : {};
        if (!Object.entries(labels).every(([k, v]) => m?.labels?.[k] === v || rootLabels[k] === v)) return false;
      }
      return true;
    };
    const page = () => {
      const events = [];
      let stop = 0;
      for (const { position, board, row } of log.walk(from, wanted)) {
        if (!matches(board, row)) continue;
        if (events.length === limit) return { events, cursor: log.token(stop), more: true };
        events.push(eventOf(board, row, position));
        stop = position;
      }
      return { events, cursor: events.length === limit ? log.token(stop) : log.token(log.entries.length), more: false };
    };
    let result = (log.ingest(), page());
    if (result.events.length || wait === 0) return result;
    // A waiting pull records the lapsed claims of the boards it covers, before it reads and again whenever one lapses.
    const deadline = Date.now() + wait;
    const sweep = () => { for (const b of wanted) sweepExpired(ctxOf(storeOf(b))); };
    sweep();
    for (;;) {
      log.ingest();
      result = page();
      if (result.events.length || closed || r.signal?.aborted || Date.now() >= deadline) return result;
      let ms = Math.min(POLL_MS, deadline - Date.now());
      for (const b of wanted) {
        const lease = storeOf(b).get("SELECT MIN(claim_until) AS u FROM tasks WHERE state = 'claimed'")?.u;
        if (lease !== null && lease !== undefined) ms = Math.min(ms, Math.max(5, lease - ctxOf(storeOf(b)).now() + 5));
      }
      await pause(ms, r.signal);
      sweep();
    }
  }

  function pause(ms, signal) {
    return new Promise((done) => {
      const w = { done: () => { clearTimeout(w.timer); waits.delete(w); signal?.removeEventListener('abort', w.done); done(); } };
      w.timer = setTimeout(w.done, Math.max(0, ms));
      waits.add(w);
      signal?.addEventListener('abort', w.done, { once: true });
    });
  }

  // ---- routes: exactly the operations of profiles/local.md (R-UI-C7) -------------------------------------------------

  const ROUTES = [
    ['GET', /^\/meta$/, 'getMeta', []],
    ['GET', /^\/me$/, 'getMe', []],
    ['GET', /^\/boards$/, 'listBoards', []],
    ['GET', /^\/boards\/([^/]+)$/, 'getBoard', ['board']],
    ['GET', /^\/boards\/([^/]+)\/channels$/, 'listChannels', ['board']],
    ['GET', /^\/boards\/([^/]+)\/threads$/, 'readChannel', ['board']],
    ['GET', /^\/boards\/([^/]+)\/messages\/([^/]+)$/, 'readThread', ['board', 'id']],
    ['GET', /^\/boards\/([^/]+)\/messages\/([^/]+)\/links$/, 'listLinks', ['board', 'id']],
    ['GET', /^\/boards\/([^/]+)\/tasks$/, 'listTasks', ['board']],
    ['GET', /^\/search$/, 'searchMessages', []],
    ['GET', /^\/refs$/, 'resolveRefs', []],
    ['GET', /^\/inbox$/, 'getInbox', []],
    ['GET', /^\/events$/, 'pullEvents', []],
    ['GET', /^\/events\/head$/, 'eventsHead', []],
    ['GET', /^\/files\/([^/]+)$/, 'downloadFile', ['sha256']],
    ['HEAD', /^\/files\/([^/]+)$/, 'fileExists', ['sha256']],
  ].filter(([, , op]) => ops[op]);

  // The operation for a method and a path, or null (404 route_not_found).
  function route(method, path) {
    for (const [m, re, op, names] of ROUTES) {
      if (m !== method) continue;
      const hit = re.exec(path);
      if (!hit) continue;
      const params = {};
      try { names.forEach((n, i) => { params[n] = decodeURIComponent(hit[i + 1]); }); } catch { return null; }
      return { op, params, write: method !== 'GET' && method !== 'HEAD' };
    }
    return null;
  }

  // Run one routed request: the board (step 5 of R-PREC-1), then the actor (an argument, step 7), then the operation.
  async function run(rt, req) {
    if (closed) fail('store_unwritable', 'rookery ui is stopping', 'start it again');
    const r = { ...req, params: rt.params };
    if ('board' in rt.params) { r.board = rt.params.board; r.store = await needBoard(r.board); }
    Object.assign(r, agentOf(req.headers));
    return ops[rt.op](r);
  }

  async function close() {
    closed = true;
    for (const w of [...waits]) w.done();
    for (const s of stores.values()) s.close();
    stores.clear();
  }

  return { route, run, close, openBoards, log, home };
}
