// tools.mjs — the eight tools of the MCP endpoint (R-MCP-4 to R-MCP-10, R-MCP-12), on the sync API's own ops.
//
// A tool call runs the ops of the sync routes through runOp (ops.mjs), with the person of the session, the agent of
// R-MCP-7 and the match budget of the request, so a tool and its sync endpoint check, write and refuse alike and cannot
// drift (brief ruling 4). One call is one request: every op it runs shares one budget (R-SCHEMA-7, ruling 7). A tool
// call passes no request header to an op, so Waystone-Machine never reaches one (R-MCP-12). Only waystone_brief composes
// a result of its own, because the sync API serves no brief (DEFAULT D-41); it reads through the inbox and task list
// ops, plus one bounded read of the latest cards.
//
// The fan-out of one call is bounded: a tool runs one op, plus one upload for each inline file (at most 10
// attachments, or 20 proof items, each at most maxInlineFileBytes, inside the 16 MiB body), and waystone_brief runs two
// reads and the card read (see the README, "Resource bounds (B5)").
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError, fail, usage } from './errors.mjs';
import { iso } from './clock.mjs';
import { labelOf } from './labels.mjs';
import { LINK_ID_RE } from './links.mjs';
import { boardRow, messageRows, permissionsOf, qualify } from './model.mjs';
import { PROFILE_RE, runOp, SOURCE_NAME_RE } from './ops.mjs';
import { MAX_ATTACHMENTS, MAX_PROOF_ITEMS } from './proof.mjs';
import { routes as cardRoutes } from './api/cards.mjs';
import { routes as eventRoutes } from './api/events.mjs';
import { routes as fileRoutes } from './api/files.mjs';
import { routes as linkRoutes } from './api/links.mjs';
import { routes as messageRoutes } from './api/messages.mjs';
import { routes as taskRoutes } from './api/tasks.mjs';

const OPS = new Map([...messageRoutes, ...taskRoutes, ...cardRoutes, ...eventRoutes, ...fileRoutes, ...linkRoutes].map((r) => [r.name, r]));
const opNamed = (name) => OPS.get(name);

export const TOOL_NAMES = ['waystone_brief', 'waystone_inbox', 'waystone_resolve', 'waystone_card', 'waystone_post', 'waystone_read', 'waystone_tasks', 'waystone_events'];

// --- the tool list (R-MCP-4) ---

const SCHEMA_DIR = normalize(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'spec', 'schemas'));
const DROPPED = new Set(['$schema', '$id', 'title', 'x-waystone-changed']);
const NAME_MAPS = new Set(['properties', 'patternProperties', '$defs']);
// Keywords whose values are data, not schemas: copied as they are, so a title key inside them stays.
const DATA_VALUES = new Set(['enum', 'const', 'default', 'examples']);

const files = new Map();
function loadSchema(path) {
  if (!files.has(path)) files.set(path, JSON.parse(readFileSync(path, 'utf8')));
  return files.get(path);
}

// The schema at node, read from the file at path, served self-contained (ruling 8): each $ref is replaced by its
// target, resolved against the file that holds the $ref, and $schema, $id, title and x-waystone-changed go wherever they
// are keywords, inlined targets included. A key of properties, patternProperties or $defs is a name, and stays. The
// target's keys come first, and the keys beside the $ref replace them, so a referrer's description wins. The values of
// enum, const, default and examples are data and are copied unchanged. A $ref that leads back to a target it is
// already inside cannot be inlined: that throws, naming the cycle (refs holds the targets being inlined).
export function inlineSchema(path, node, refs = []) {
  if (Array.isArray(node)) return node.map((x) => inlineSchema(path, x, refs));
  if (node === null || typeof node !== 'object') return node;
  const out = {};
  if (typeof node.$ref === 'string') {
    const [file, pointer = ''] = node.$ref.split('#');
    const targetPath = file ? normalize(join(dirname(path), file)) : path;
    const key = `${targetPath}#${pointer}`;
    if (refs.includes(key)) throw new Error(`$ref cycle: ${[...refs.slice(refs.indexOf(key)), key].join(' -> ')}`);
    let target = loadSchema(targetPath);
    for (const step of pointer.split('/').filter(Boolean)) target = target?.[step.replace(/~1/g, '/').replace(/~0/g, '~')];
    if (target === undefined) throw new Error(`unresolved $ref ${node.$ref} in ${path}`);
    Object.assign(out, inlineSchema(targetPath, target, [...refs, key]));
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === '$ref' || DROPPED.has(k)) continue;
    if (DATA_VALUES.has(k)) out[k] = structuredClone(v);
    else if (NAME_MAPS.has(k) && v !== null && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = Object.fromEntries(Object.entries(v).map(([n, s]) => [n, inlineSchema(path, s, refs)]));
    } else out[k] = inlineSchema(path, v, refs);
  }
  return out;
}

const TOOLS = new Map(TOOL_NAMES.map((name) => {
  const path = join(SCHEMA_DIR, 'mcp-tools', `${name}.schema.json`);
  const raw = loadSchema(path);
  return [name, { name, description: raw.description, inputSchema: inlineSchema(path, raw), declared: new Set(Object.keys(raw.properties ?? {})) }];
}));

const LIST = JSON.stringify(TOOL_NAMES.map((n) => ({ name: n, description: TOOLS.get(n).description, inputSchema: TOOLS.get(n).inputSchema })));
// A fresh copy for each answer.
export const toolList = () => JSON.parse(LIST);
export const isTool = (name) => TOOLS.has(name);

// --- arguments ---

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const given = (v) => v !== undefined && v !== null;
const pick = (args, keys) => Object.fromEntries(keys.filter((k) => given(args[k])).map((k) => [k, args[k]]));

// A list argument as the comma list of a query parameter.
function commaList(v, name) {
  if (!given(v)) return undefined;
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) usage(`${name} must be a list of strings`);
  return v.join(',');
}
function intArg(v, name) {
  if (!given(v)) return undefined;
  if (!Number.isInteger(v)) usage(`${name} must be an integer`);
  return String(v);
}
function strArg(v, name) {
  if (!given(v)) return undefined;
  if (typeof v !== 'string') usage(`${name} must be a string`);
  return v;
}
function query(entries) {
  const q = new URLSearchParams();
  for (const [k, v] of entries) if (v !== undefined) q.append(k, v);
  return q;
}

// R-MCP-7: the agent of a call, from as, then the Waystone-Agent header, then the session. 'user' is the person
// directly. An agent never names another person or a source.
function checkAgent(v, what) {
  if (v === 'user') return 'user';
  if (typeof v !== 'string') fail('invalid_profile', `${what} must be an agent name or user`, 'pass an agent name such as claude:a, or user');
  if (v.includes('/')) fail('invalid_profile', `${what} ${JSON.stringify(v.slice(0, 80))} names another person`, 'as names an agent under your own person, or user');
  if (v.startsWith('source:')) fail('invalid_profile', `${what} ${JSON.stringify(v.slice(0, 80))} names a source`, 'only waystone_card\'s source argument acts as a source');
  if (!PROFILE_RE.test(v)) fail('invalid_profile', `invalid ${what} ${JSON.stringify(v.slice(0, 80))}`, 'an agent matches ^[a-z][a-z0-9:._-]{0,63}$');
  return v;
}

export function agentOf(name, args, header, session) {
  if (name === 'waystone_card' && given(args.source)) {
    if (given(args.as)) usage('waystone_card takes source or as, not both', 'a source card is written as source:<source>; drop as');
    // A source that breaks its grammar is refused by the card op (invalid_label); until then the call keeps its agent.
    if (typeof args.source === 'string' && SOURCE_NAME_RE.test(args.source)) return { agent: `source:${args.source}`, step: 'source' };
  }
  if (given(args.as)) return { agent: checkAgent(args.as, 'as'), step: 'as' };
  if (header !== undefined) return { agent: checkAgent(Array.isArray(header) ? header[0] : header, 'Waystone-Agent'), step: 'Waystone-Agent' };
  return { agent: session.agent, step: 'session' };
}

// --- running ops ---

// call: { app, person, agent, budget, signal, hold, session, step }
function input(call, { params = {}, query: q = new URLSearchParams(), body = null, key = null } = {}) {
  return { params, query: q, body, headers: {}, agent: call.agent, idempotencyKey: key ?? undefined, signal: call.signal, budget: call.budget };
}

async function run(call, name, o) {
  const out = await runOp(call.app, opNamed(name), input(call, o), { person: call.person });
  return out.body;
}

// Steps 5 and 6 of an op, alone: the board and the permission, with no write. Inline files are uploaded only after
// them, so a call on a board the person cannot write gets forbidden and stores nothing.
async function preflight(call, name, o) {
  const op = opNamed(name);
  await runOp(call.app, { ...op, actor: false, write: false, idempotent: false, args: undefined, run: () => null }, input(call, o), { person: call.person });
}

// Standard base64 with padding: a length that is a multiple of 4, the alphabet, then at most two '='. A flat class and
// no groups, so the check never backtracks and cannot overflow the regex stack on a long string (a grouped pattern did,
// from about 4.4 million characters).
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const isBase64 = (s) => s.length % 4 === 0 && BASE64_RE.test(s);
// The bytes that base64 text of this form decodes to, from its length and padding only.
const decodedSize = (s) => Math.floor(s.length / 4) * 3 - (s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0);

// R-MCP-8: inline file content. Every item is checked first (its size from its length: at most maxInlineFileBytes
// once decoded, else proof_too_large, before any pattern runs; then its base64 form), then each is uploaded through
// the upload op and named by its fileId. Returns the items with fileId in place of contentBase64. A list longer than its op takes (count) is passed on as it is, so that the op
// refuses it with its own error. More inline items than a message takes attachments is usage. Either way no file is
// stored, and the uploads of one call are at most MAX_ATTACHMENTS (see the README, "Resource bounds (B5)").
async function inlineFiles(call, items, what, count) {
  if (!Array.isArray(items) || items.length > count) return items;
  const inline = items.filter((it) => isObject(it) && it.contentBase64 !== undefined).length;
  if (inline > MAX_ATTACHMENTS) usage(`${inline} inline files; at most ${MAX_ATTACHMENTS} for each tool call, as a message takes at most ${MAX_ATTACHMENTS} attachments`, 'upload the others with PUT /files/{sha256} and pass their fileId');
  const most = call.app.state.limits.maxInlineFileBytes;
  const plan = items.map((it, i) => {
    if (!isObject(it) || it.contentBase64 === undefined) return null;
    const b64 = it.contentBase64;
    if (typeof b64 !== 'string') usage(`${what} ${i}: contentBase64 must be a string`, 'send the bytes as standard base64 with padding');
    const size = decodedSize(b64);
    if (size > most) fail('proof_too_large', `${what} ${i}: the inline content is ${size} bytes; the limit is ${most} (maxInlineFileBytes)`, 'upload a larger file with PUT /files/{sha256} and pass its fileId');
    if (!isBase64(b64)) usage(`${what} ${i}: contentBase64 is not base64`, 'send the bytes as standard base64 with padding');
    if (given(it.fileId)) usage(`${what} ${i}: send fileId or contentBase64, not both`);
    return i;
  });
  const out = [...items];
  for (const i of plan) {
    if (i === null) continue;
    const it = items[i];
    const bytes = Buffer.from(it.contentBase64, 'base64');
    const sha = createHash('sha256').update(bytes).digest('hex');
    const headers = {};
    if (typeof it.name === 'string') headers['waystone-file-name'] = encodeURIComponent(it.name);
    if (typeof it.type === 'string') headers['content-type'] = it.type;
    const up = await runOp(call.app, opNamed('uploadFile'), { ...input(call, { params: { sha }, body: bytes }), headers }, { person: call.person });
    const { contentBase64, ...rest } = it;
    out[i] = { ...rest, fileId: up.body.id };
    // One turn of the event loop between uploads, so that other requests are answered between them.
    await new Promise((r) => setImmediate(r));
  }
  return out;
}

// A reference argument: { board, id, raw }. A qualified ID names its board; a plain one takes the board argument.
function refArg(call, args, tool) {
  const raw = args.id;
  if (typeof raw !== 'string') usage(`${tool} needs id as a string`);
  const parts = raw.split(':');
  if (parts.length > 3 || !/^(msg|lnk)_[0-9a-z]{8,64}$/.test(parts.at(-1))) usage(`invalid id ${JSON.stringify(raw.slice(0, 80))}`, 'an id is msg_..., <board>:<id> or <server>:<board>:<id>');
  if (parts.length === 3 && parts[0] !== call.app.state.serverName) fail('cross_server_reference', `${raw} names another server`, `references stay on server ${call.app.state.serverName}`);
  const board = parts.length >= 2 ? parts.at(-2) : args.board;
  if (!given(board)) usage(`${tool} needs board with a plain id`, 'pass board, or the qualified id <board>:<id>');
  if (typeof board !== 'string') usage('board must be a string');
  return { board, id: parts.at(-1), raw };
}

const boardArg = (args, tool) => {
  if (!given(args.board)) usage(`${tool} needs: board`, 'pass board');
  if (typeof args.board !== 'string') usage('board must be a string');
  return args.board;
};

// --- the tools ---

const POST_KEYS = ['channel', 'text', 'labels', 'blocks'];
const CARD_KEYS = ['channel', 'status', 'asked', 'did', 'question', 'options', 'recommendation', 'kind', 'next', 'proof', 'repo', 'repoPath', 'branch', 'run', 'task', 'for', 'links', 'source', 'sourceRef'];

async function attachmentsOf(call, args) {
  if (!given(args.attachments)) return undefined;
  const items = await inlineFiles(call, args.attachments, 'attachment', MAX_ATTACHMENTS);
  if (!Array.isArray(items)) return items;
  return items.map((a) => (isObject(a) ? pick({ id: a.fileId, name: a.name, type: a.type }, ['id', 'name', 'type']) : a));
}

async function post(call, args) {
  const board = boardArg(args, 'waystone_post');
  const reply = given(args.re);
  const name = reply ? 'replyMessage' : 'postMessage';
  const params = reply ? { board, id: strArg(args.re, 're') } : { board };
  const body = pick(args, reply ? POST_KEYS.filter((k) => k !== 'channel') : POST_KEYS);
  if (given(args.attachments)) {
    await preflight(call, name, { params, body });
    body.attachments = await attachmentsOf(call, args);
  }
  return run(call, name, { params, body, key: args.id });
}

async function card(call, args) {
  const board = boardArg(args, 'waystone_card');
  const body = pick(args, CARD_KEYS);
  if (Array.isArray(args.proof) && args.proof.some((p) => isObject(p) && p.contentBase64 !== undefined)) {
    await preflight(call, 'writeCard', { params: { board }, body });
    body.proof = await inlineFiles(call, args.proof, 'proof item', MAX_PROOF_ITEMS);
  }
  return run(call, 'writeCard', { params: { board }, body, key: args.id });
}

// A message named on a board the person cannot read: its stub, through the refs op (GET /refs, R-LINK-4 and
// R-LINK-5), as {ref, stub, cursor}. The reference keeps its board, so an ID from another board answers as a missing one
// (D-42). A message that moved to a board the person reads is read there, as GET /refs follows it (R-MOVE-5), with
// the same `after` (`pageQuery`), so that the next page follows the one before it (R-BOUND-3).
async function stubRead(call, ref, pageQuery) {
  const out = await run(call, 'resolveRefs', { query: query([['ids', `${ref.board}:${ref.id}`]]) });
  const target = out.refs[0];
  if (!target.stub) return run(call, 'readThread', { params: { board: target.board, id: target.id }, query: pageQuery });
  return { ref: target.ref, stub: target, cursor: out.cursor };
}

async function read(call, args) {
  if (given(args.id)) {
    const ref = refArg(call, args, 'waystone_read');
    const { store } = call.app;
    // R-BOUND-3: after gives the page that follows, as on GET .../messages/{id}.
    const pageQuery = query([['after', strArg(args.after, 'after')]]);
    if (boardRow(store, ref.board) && !permissionsOf(store, ref.board, call.person).read) return stubRead(call, ref, pageQuery);
    return run(call, 'readThread', { params: { board: ref.board, id: ref.raw }, query: pageQuery });
  }
  const board = boardArg(args, 'waystone_read');
  if (!given(args.channel)) usage('waystone_read needs channel or id', 'pass channel to read its threads, or id to read one thread');
  let labels = [];
  if (given(args.label)) {
    if (!isObject(args.label) || !Object.values(args.label).every((v) => typeof v === 'string')) usage('label must be an object of key to value');
    labels = Object.entries(args.label).map(([k, v]) => ['label', `${k}=${v}`]);
  }
  const q = query([['channel', strArg(args.channel, 'channel')], ['by', strArg(args.by, 'by')], ...labels, ['text', strArg(args.text, 'text')], ['limit', intArg(args.limit, 'limit')], ['before', strArg(args.before, 'before')]]);
  return run(call, 'readChannel', { params: { board }, query: q });
}

async function events(call, args) {
  const q = query([
    ['boards', commaList(args.boards, 'boards')], ['ids', commaList(args.ids, 'ids')], ['after', strArg(args.after, 'after')],
    ['types', commaList(args.type, 'type')], ['channel', strArg(args.channel, 'channel')], ['re', strArg(args.re, 're')],
    ['limit', intArg(args.limit, 'limit')], ['wait', intArg(args.wait, 'wait')],
  ]);
  // A call that may wait counts against the person's limit of open long-polls, as GET /events does (http.mjs).
  const release = opNamed('pullEvents').waits(q) && call.hold ? call.hold() : null;
  try {
    return await run(call, 'pullEvents', { query: q });
  } finally {
    release?.();
  }
}

function inbox(call, args) {
  return run(call, 'getInbox', { query: query([['boards', commaList(args.boards, 'boards')], ['repo', strArg(args.repo, 'repo')]]) });
}

function resolve(call, args) {
  if (!given(args.id)) usage('waystone_resolve needs: id', 'pass id');
  const ref = refArg(call, args, 'waystone_resolve');
  // A link notice is named by its link ID, and closed by its own sync route (R-INBOX-10).
  if (LINK_ID_RE.test(ref.id)) {
    return run(call, 'resolveLinkNotice', { params: { board: ref.board, linkId: ref.id }, body: pick(args, ['answer', 'dismiss', 'note']), key: args.idempotencyKey });
  }
  return run(call, 'resolveItem', { params: { board: ref.board, id: ref.raw }, body: pick(args, ['answer', 'dismiss', 'note']), key: args.idempotencyKey });
}

// R-MCP-10: the arguments each op needs, in the order the usage error names them.
const NEEDS = {
  claim: ['id'], join: ['id'], renew: ['id'], release: ['id'], complete: ['id', 'proof'], fail: ['id', 'reason'], block: ['id', 'reason'],
  finish: ['id', 'outcome'],
};
const TASK_OPS = ['create', 'list', 'claim', 'join', 'renew', 'release', 'complete', 'fail', 'block', 'finish'];
const CREATE_KEYS = ['channel', 'text', 'root', 'needs', 'for', 'labels', 'claim', 'checkout', 'requireVerified', 'leaseMs', 'participation', 'max', 'completion', 'blind'];

async function tasks(call, args) {
  const op = args.op;
  if (!TASK_OPS.includes(op)) usage(`waystone_tasks needs op: ${TASK_OPS.join(', ')}`, 'pass op');
  // R-SHARE-16: finish names reason too when its outcome is failed.
  const names = op === 'create' ? (given(args.root) ? [] : ['channel', 'text'])
    : op === 'claim' && given(args.ready) ? []
      : op === 'finish' && args.outcome === 'failed' ? ['id', 'outcome', 'reason'] : NEEDS[op] ?? [];
  const missing = names.filter((n) => !given(args[n]) || args[n] === '' || (Array.isArray(args[n]) && !args[n].length));
  if (missing.length) usage(`waystone_tasks op=${op} needs: ${missing.join(', ')}`, `pass ${missing.join(', ')}`);
  const board = boardArg(args, 'waystone_tasks');
  const creds = pick(args, ['epoch', 'token']);
  const key = args.idempotencyKey;
  if (op === 'create') {
    const body = pick(args, CREATE_KEYS);
    if (given(args.repo)) {
      if (given(body.labels) && !isObject(body.labels)) usage('labels must be an object of key to value');
      body.labels = { ...(body.labels ?? {}), repo: args.repo };
    }
    return run(call, 'createTask', { params: { board }, body, key: args.id });
  }
  if (op === 'list') {
    // R-BOUND-2: limit and after page the list as GET .../tasks does.
    return run(call, 'listTasks', { params: { board }, query: query([['channel', strArg(args.channel, 'channel')], ['state', commaList(args.state, 'state')], ['for', strArg(args.for, 'for')], ['repo', strArg(args.repo, 'repo')], ['limit', intArg(args.limit, 'limit')], ['after', strArg(args.after, 'after')]]) });
  }
  if (op === 'claim' && given(args.ready)) {
    return run(call, 'claimReady', { params: { board }, body: { channel: args.ready, ...pick(args, ['labels', 'leaseMs', 'checkout']) }, key });
  }
  const params = { board, id: strArg(args.id, 'id') };
  if (op === 'claim') return run(call, 'claimTask', { params, body: pick(args, ['leaseMs', 'checkout']), key });
  if (op === 'join') return run(call, 'joinTask', { params, body: pick(args, ['leaseMs', 'checkout']), key });
  if (op === 'finish') return run(call, 'finishTask', { params, body: pick(args, ['outcome', 'reason']), key });
  if (op === 'renew') return run(call, 'renewTask', { params, body: { ...creds, ...pick(args, ['leaseMs']) }, key });
  if (op === 'release') return run(call, 'releaseTask', { params, body: creds, key });
  if (op === 'complete') {
    const body = { ...pick(args, ['result']), ...creds, proof: args.proof };
    if (Array.isArray(args.proof) && args.proof.some((p) => isObject(p) && p.contentBase64 !== undefined)) {
      await preflight(call, 'completeTask', { params, body });
      body.proof = await inlineFiles(call, args.proof, 'proof item', MAX_PROOF_ITEMS);
    }
    return run(call, 'completeTask', { params, body, key });
  }
  return run(call, op === 'fail' ? 'failTask' : 'blockTask', { params, body: { ...pick(args, ['reason', 'kind']), ...creds }, key });
}

// The newest messages with repo=<repo> that the brief reads to find its cards (see the README, "Resource bounds (B5)").
export const BRIEF_CARD_SCAN = 10000;
const BRIEF_CARDS = 5;
const firstLine = (s, n) => [...s.split(/\r\n|\r|\n/)[0]].slice(0, n).join('');

// R-MCP-9: brief.schema.json. The inbox and the open tasks come from the inbox and task list ops; the cards from one
// read of the newest messages with the repo label (the sync API has no card list).
async function brief(call, args) {
  const board = given(args.board) ? args.board : null;
  const repo = given(args.repo) ? args.repo : null;
  const { app } = call;
  const warnings = [];
  const items = (await run(call, 'getInbox', { query: query([['repo', strArg(repo, 'repo')]]) })).items;
  let open = [];
  let cards = [];
  if (board !== null) {
    if (typeof board !== 'string') usage('board must be a string');
    // R-BOUND-1: a page can end early on bytes, so the brief follows next until it has maxPageSize tasks or none follow.
    const max = app.state.limits.maxPageSize;
    const listed = { tasks: [], more: false };
    for (let after; listed.tasks.length < max;) {
      const page = await run(call, 'listTasks', { params: { board }, query: query([['state', 'ready,claimed,blocked,waiting'], ['repo', repo ?? undefined], ['limit', String(max - listed.tasks.length)], ['after', after]]) });
      listed.tasks.push(...page.tasks);
      listed.more = page.more;
      if (!page.more) break;
      after = page.next;
    }
    const stuck = new Set(items.filter((i) => i.type === 'stuck').map((i) => i.id));
    for (const t of listed.tasks) {
      const state = t.task.state === 'waiting' ? (stuck.has(t.ref) ? 'stuck' : null) : t.task.state;
      if (!state) continue;
      open.push({ id: t.ref, board, channel: t.message.channel, state, text: firstLine(t.message.text, 100), by: t.task.claim?.by ?? t.task.owner });
    }
    if (listed.more) warnings.push(`more than ${app.state.limits.maxPageSize} open or waiting tasks on ${board}: list them with waystone_tasks op=list`);
    if (repo !== null) cards = briefCards(call, board, repo, warnings);
  }
  open = open.filter(Boolean);
  const person = call.person;
  return {
    actor: { name: call.agent === 'user' ? person : `${person}/${call.agent}`, person, agent: call.agent === 'user' ? null : call.agent, step: call.step },
    server: app.state.serverName, board, repo, inbox: items, tasks: open, cards, warnings,
  };
}

function briefCards(call, board, repo, warnings) {
  const { store } = call.app;
  return store.read(() => {
    const rows = messageRows(
      store,
      `SELECT m.* FROM (SELECT l.msg FROM message_labels l WHERE l.kv = (SELECT id FROM label_values WHERE key = 'repo' AND value = ?) ORDER BY l.msg DESC LIMIT ?) c
       JOIN messages m ON m.seq = c.msg
       WHERE m.board = ? AND m.deleted = 0 AND m.re IS NULL
         AND EXISTS (SELECT 1 FROM message_labels k WHERE k.msg = m.seq AND k.kv = (SELECT id FROM label_values WHERE key = 'waystone.card' AND value = 'handoff'))
       ORDER BY m.seq DESC LIMIT ?`,
      repo, BRIEF_CARD_SCAN, board, BRIEF_CARDS,
    );
    if (rows.length < BRIEF_CARDS && Number(store.get("SELECT COUNT(*) AS n FROM (SELECT 1 FROM message_labels WHERE kv = (SELECT id FROM label_values WHERE key = 'repo' AND value = ?) LIMIT ?)", repo, BRIEF_CARD_SCAN + 1).n) > BRIEF_CARD_SCAN) {
      warnings.push(`cards older than the newest ${BRIEF_CARD_SCAN} messages with repo=${repo} are not listed`);
    }
    return rows.map((m) => {
      const data = JSON.parse(m.blocks).find((b) => b.schema === 'waystone-handoff')?.data ?? {};
      return {
        id: qualify(call.app, board, m.id), board, channel: m.channel, status: data.status ?? labelOf(store, m.seq, 'waystone.status'),
        next: data.next ?? null, proofKinds: [...new Set((data.proof ?? []).map((p) => p.kind))].sort(), createdAt: iso(Number(m.created_at)),
      };
    });
  });
}

const RUN = { waystone_brief: brief, waystone_inbox: inbox, waystone_resolve: resolve, waystone_card: card, waystone_post: post, waystone_read: read, waystone_tasks: tasks, waystone_events: events };

// R-MCP-5: one tool call as a tool result. Undeclared arguments are dropped first (R-MCP-8). A waystone error is an
// isError result with "<reason>: <message>" and a hint line; a success holds the sync API's JSON.
export async function callTool(base, name, rawArgs, header) {
  const tool = TOOLS.get(name);
  const args = Object.fromEntries(Object.entries(rawArgs).filter(([k]) => tool.declared.has(k)));
  try {
    const { agent, step } = agentOf(name, args, header, base.session);
    const out = await RUN[name]({ ...base, agent, step }, args);
    return { content: [{ type: 'text', text: JSON.stringify(out) }], isError: false };
  } catch (e) {
    let err = e;
    if (!(e instanceof ApiError)) {
      process.stderr.write(`server-node: MCP ${name}: ${e?.stack ?? e}\n`);
      err = new ApiError('internal', 'an unexpected error; nothing was written', null);
    }
    return { content: [{ type: 'text', text: err.hint ? `${err.reason}: ${err.message}\nhint: ${err.hint}` : `${err.reason}: ${err.message}` }], isError: true };
  }
}
