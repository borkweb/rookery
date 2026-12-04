// verbs.mjs — the CLI verb table. Each verb: its argument spec, whether it writes, and run(c) -> result; human(result, c)
// gives the plain output (without --json).
import { readFileSync, writeFileSync } from 'node:fs';
import { repoSlug } from './actor.mjs';
import { closeSourceCard, writeCard, writeSourceCard } from './cards.mjs';
import { queryEvents, threadStart, timeoutError, waitEvent } from './events.mjs';
import { stored } from './files.mjs';
import { briefOf, briefText, cliPrefix, inboxAll, resolveItem } from './inbox.mjs';
import { QUALIFIED_RE, finishBody, sharedFields, briefCopyLines, briefRoutingText, inboxServers, outboxText, routingBrief, runDrop, runOutbox, runRetry, runSync, serverItems, serverLines, syncExit, syncText } from './routed.mjs';
import { followText, readCopy, runFollow, runUnfollow } from './copy.mjs';
import { createMessage, deleteMessage, editMessage, labelMessage, listChannels, reactMessage, readChannel, readThread } from './messages.mjs';
import { lastCursor } from './model.mjs';
import { prepareProof } from './proof.mjs';
import { buildReports, reportText } from './reports.mjs';
import { createSchema, listSchemas, needSchema } from './schemas.mjs';
import * as T from './tasks.mjs';
import { runTask } from './taskrun.mjs';
import { runUi } from './ui.mjs';
import { versions } from './version.mjs';
import { BOARD_SCHEMA_VERSION, loadSqliteSync, Store } from './store.mjs';
import { hiddenFor } from './shared.mjs';
import { fail, usage } from './errors.mjs';
import { BOARD_RE, cut, jparse, parseDuration } from './util.mjs';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MSG = /^msg_[0-9a-z]+$/;
const CLI = fileURLToPath(new URL('../waystone.mjs', import.meta.url));

export const readText = (p) => {
  try { return readFileSync(p === '-' ? 0 : p, 'utf8'); } catch (e) { return usage(`cannot read ${p === '-' ? 'stdin' : p}: ${e.code ?? e.message}`); }
};

// Text from a positional argument or from a file flag (- is stdin), never both.
export function textOf(o, positional, flag = 'file') {
  if (o[flag] !== undefined) {
    if (positional !== undefined) usage(`give the text or --${flag}, not both`);
    return readText(o[flag]);
  }
  return positional;
}

export function kv(list = [], what = 'label') {
  const out = {};
  for (const s of list) {
    const i = s.indexOf('=');
    if (i < 1) usage(`${what} ${JSON.stringify(cut(s, 40))} is not key=value`);
    out[s.slice(0, i)] = s.slice(i + 1);
  }
  return out;
}

export const int = (name, v) => { if (v === undefined) return undefined; const n = Number(v); if (!Number.isInteger(n) || n < 0) usage(`--${name} must be a non-negative integer`); return n; };
export const lease = (o) => (o.lease === undefined ? undefined : parseDuration(o.lease));
const creds = (o) => ({ epoch: int('epoch', o.epoch), token: o.token });
const slugOf = (c) => repoSlug(c.env, { path: c.o.repo });

export function proofInput(o) {
  const files = [];
  for (const [n, v] of o._order) {
    if (n === 'proof-file') files.push({ path: v });
    else if (n === 'proof-file-kind') { if (!files.length) usage('--proof-file-kind needs a --proof-file before it'); files.at(-1).kind = v; }
  }
  const items = (o.proof ?? []).map((s) => { const j = jparse(s, undefined); return j === undefined ? usage('--proof is not valid JSON') : j; });
  return { runs: o.run ?? [], files, urls: o.url ?? [], items, runTimeoutMs: o['run-timeout'] === undefined ? undefined : parseDuration(o['run-timeout']), stream: true };
}
export const PROOF_FLAGS = { multi: ['run', 'proof-file', 'proof-file-kind', 'url', 'proof'], vals: ['run-timeout'] };

const merge = (a, b) => ({ vals: [...(a.vals ?? []), ...(b.vals ?? [])], bools: [...(a.bools ?? []), ...(b.bools ?? [])], multi: [...(a.multi ?? []), ...(b.multi ?? [])] });

const line = (m) => `${m.id} ${m.by} ${m.createdAt}  ${cut((m.text || '').split('\n')[0], 100)}`;

// ---- card ---------------------------------------------------------------------------------------------------

export function cardOpts(c) {
  const { o } = c;
  const block = o['block-file'] === undefined ? {} : jparse(readText(o['block-file']), null) ?? usage('--block-file is not valid JSON');
  const ask = block.ask ?? {};
  const options = ask.options ?? (o.options === undefined ? (o.option ?? []).map((s) => { const i = s.indexOf('='); return i < 0 ? { label: s, description: '' } : { label: s.slice(0, i), description: s.slice(i + 1) }; }) : jparse(o.options, null) ?? usage('--options is not valid JSON'));
  return {
    status: block.status ?? o.status,
    asked: block.asked ?? textOf(o, o.asked, 'asked-file'),
    did: block.did ?? textOf(o, o.did, 'did-file'),
    question: ask.question ?? o.question, options, recommendation: ask.recommendation ?? o.recommendation, kind: ask.kind ?? o.kind,
    next: block.next ?? textOf(o, o.next, 'next-file'),
    repoPath: block.repoPath ?? (o.repo ? resolve(o.repo) : undefined), branch: block.branch ?? o.branch, run: block.run ?? o['run-id'], task: block.task ?? o.task,
  };
}

// ---- the table ------------------------------------------------------------------------------------------------

// R-SHARE-15 (7), ruling R18, as the profile's fileHiddenSync: a stored file that only replies hidden from the actor use is
// hidden from it. A file with no use at all is not, and the uses on every board count, as the file store is shared.
async function fileHidden(c, sha) {
  const reader = c.ctx.actor;
  if (reader === 'user') return false;
  const like = `%${sha}%`;
  let names = [];
  try { names = readdirSync(c.ctx.store.home).filter((f) => f.endsWith('.db')).map((f) => f.slice(0, -3)).filter((n) => BOARD_RE.test(n)); } catch { /* no home */ }
  let used = false;
  for (const name of names.sort()) {
    const own = name === c.ctx.store.board;
    const store = own ? c.ctx.store : openBoardRead(c.ctx.store.home, name);
    if (!store) continue;
    let rows;
    try {
      rows = store.all('SELECT id, re FROM messages WHERE attachments LIKE ? OR blocks LIKE ?', like, like);
      for (const row of rows) {
        if (!row.re || !hiddenFor(store, row.id, reader)) return false;
        used = true;
      }
    } catch (e) {
      if (own) throw e;
      // Review r2: another board that cannot be read holds no use this actor can see; skip it.
    } finally { if (!own) store.close(); }
  }
  return used;
}

// Review r2: another board, opened only to look for uses of a file. Read-only, so it never creates, migrates or
// changes a file, even under WAYSTONE_READONLY. A board that cannot be opened, is empty (version 0) or is newer than
// this waystone gives null. A v1 board has no shared tables, so Store.shared() is false and nothing in it is hidden.
function openBoardRead(home, name) {
  const file = join(home, `${name}.db`);
  let db;
  try {
    const { DatabaseSync } = loadSqliteSync();
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout=5000');
    const store = new Store(db, file, home, name);
    store.maxVersion = BOARD_SCHEMA_VERSION;
    const v = store.userVersion();
    if (v === 0 || v > BOARD_SCHEMA_VERSION) { store.close(); return null; }
    return store;
  } catch {
    try { db?.close(); } catch { /* not open */ }
    return null;
  }
}

export const VERBS = {
  whoami: { summary: 'Print the actor and how it was resolved.', args: '', pos: [0, 0], noStore: true, run: (c) => ({ actor: c.ctx.actor, step: c.ctx.step }), human: (r) => `${r.actor} (${r.step})` },

  channels: { summary: 'List channels with their message counts.', args: '', pos: [0, 0], run: (c) => listChannels(c.ctx), human: (r) => r.channels.map((x) => `${x.channel} ${x.count}`).join('\n') },

  read: {
    summary: 'Read a channel (threads, newest first), a thread by message id, or a server thread from the local copy by <server>:<board>:<id>.', args: '<channel|id|server:board:id> [--by a] [--label k=v] [--text s] [--limit n] [--before id]', pos: [1, 1],
    vals: ['by', 'text', 'limit', 'before'], multi: ['label'],
    // R-ROUTE-C8: a qualified ID reads the server's copy, offline (cli.mjs opens no local store for it); a plain ID only
    // the local store.
    run: (c) => (QUALIFIED_RE.test(c.pos[0]) ? readCopy(c.env, c.pos[0]) : MSG.test(c.pos[0]) ? readThread(c.ctx, c.pos[0])
      : readChannel(c.ctx, c.pos[0], { by: c.o.by, labels: kv(c.o.label), text: c.o.text, limit: int('limit', c.o.limit) ?? 20, before: c.o.before })),
    human: (r) => (r.threads ? r.threads.map((t) => `${line(t.message)}${t.replyCount ? ` (${t.replyCount} replies)` : ''}`).join('\n')
      : [...(r.where ? [`${r.ref} (copy of ${r.where}, ${r.syncedAt ? `synced ${r.age}` : 'not synced yet'})`] : []), line(r.message), ...r.replies.map((m) => `  ${line(m)}`)].join('\n')),
  },

  post: {
    summary: 'Post a message to a channel.', args: '<channel> [text] [--file p|-] [--schema name@v <json>] [--label k=v] [--attach path] [--idempotency-key k] [--board server:board]', pos: [1, 2], write: true,
    vals: ['file', 'schema', 'idempotency-key', 'board'], multi: ['label', 'attach'],
    run: (c) => message(c, { channel: c.pos[0] }, c.pos[1]),
    human: (r) => r.message.id,
  },
  reply: {
    summary: 'Reply in a thread.', args: '<id> [text] [--file p|-] [--schema name@v <json>] [--label k=v] [--attach path] [--idempotency-key k]', pos: [1, 2], write: true,
    vals: ['file', 'schema', 'idempotency-key'], multi: ['label', 'attach'],
    run: (c) => message(c, { replyTo: c.pos[0] }, c.pos[1]),
    human: (r) => r.message.id,
  },
  edit: { summary: 'Change the text of a message.', args: '<id> [text] [--file p|-] [--if-revision n] [--source name]', pos: [1, 2], write: true, source: true, vals: ['file', 'if-revision', 'source'], run: (c) => editMessage(c.ctx, c.pos[0], textOf(c.o, c.pos[1]), { ifRevision: int('if-revision', c.o['if-revision']) }), human: (r) => `edited ${r.message.id}` },
  delete: { summary: 'Soft-delete a message (a task root is canceled).', args: '<id> [--if-revision n] [--source name]', pos: [1, 1], write: true, source: true, vals: ['if-revision', 'source'], run: (c) => deleteMessage(c.ctx, c.pos[0], { ifRevision: int('if-revision', c.o['if-revision']) }), human: (r) => `deleted ${r.message.id}` },
  react: { summary: 'Add or remove a reaction.', args: '<id> <emoji> [--remove]', pos: [2, 2], write: true, bools: ['remove'], run: (c) => reactMessage(c.ctx, c.pos[0], c.pos[1], { remove: !!c.o.remove }), human: (r) => `reacted ${r.message.id}` },
  label: {
    summary: 'Set or remove labels.', args: '<id> [k=v ...] [--unset k] [--if k=v] [--if-unset k]', pos: [1, Infinity], write: true, multi: ['unset', 'if', 'if-unset'],
    run: (c) => labelMessage(c.ctx, c.pos[0], { set: kv(c.pos.slice(1)), unset: c.o.unset ?? [], ifEq: kv(c.o.if), ifUnset: c.o['if-unset'] ?? [] }),
    human: (r) => `labeled ${r.message.id}`,
  },

  card: {
    summary: 'Write a handoff card. With --source and --source-ref, create or update the one card an outside tool keeps for that key.',
    args: '[<channel>] --status s --asked t --did t [--question t --option label=description ...] [--source name --source-ref ref] [--label k=v] [--board server:board] [proof flags]', pos: [0, 1], write: true, source: true,
    ...merge({ vals: ['status', 'asked', 'asked-file', 'did', 'did-file', 'question', 'options', 'recommendation', 'kind', 'next', 'next-file', 'repo', 'branch', 'run-id', 'task', 'idempotency-key', 'block-file', 'source', 'source-ref', 'board'], multi: ['option', 'label'] }, PROOF_FLAGS),
    run: async (c) => {
      const isSource = c.o.source !== undefined || c.o['source-ref'] !== undefined;
      if (isSource && (c.o.source === undefined || c.o['source-ref'] === undefined)) usage('--source and --source-ref go together');
      const base = cardOpts(c);
      const proof = await prepareProof(c.ctx, { ...proofInput(c.o), home: c.ctx.store.home });
      const slug = slugOf(c);
      const o = { ...base, channel: c.pos[0], repo: slug, labels: kv(c.o.label), proofItems: proof.items, attachments: proof.attachments, idem: c.o['idempotency-key'] };
      return isSource ? writeSourceCard(c.ctx, { ...o, source: c.o.source, sourceRef: c.o['source-ref'] }) : writeCard(c.ctx, o);
    },
    human: (r) => r.message.id,
  },
  'card close': {
    summary: 'Close the card an outside tool keeps for --source and --source-ref; an answer or a note becomes one reply.',
    args: '--source name --source-ref ref [--answer t | --note t] [--board server:board]', pos: [0, 0], write: true, source: true, existingStore: true,
    vals: ['source', 'source-ref', 'answer', 'note', 'board'],
    run: (c) => {
      if (c.o.source === undefined || c.o['source-ref'] === undefined) usage('card close needs --source and --source-ref');
      return closeSourceCard(c.ctx, { source: c.o.source, sourceRef: c.o['source-ref'], answer: c.o.answer, note: c.o.note });
    },
    human: (r) => `${r.replayed ? 'already closed' : 'closed'} ${r.message.id}`,
  },
  version: {
    summary: 'Print the CLI version, and with --json the store, contract and integration versions.', args: '', pos: [0, 0], noStore: true,
    run: () => versions(),
    human: (r) => `waystone ${r.cli} (integration ${r.integration}, store ${r.store}, contract ${r.contract ?? 'none'})`,
  },

  ui: {
    summary: 'Serve the web UI and the local API on 127.0.0.1 until Ctrl-C.', args: '[--port n] [--no-open] [--board b] [--require-token]', pos: [0, 0], noStore: true,
    vals: ['port', 'board'], bools: ['no-open', 'require-token'],
    run: (c) => runUi(c),
    exitOf: (r) => r.exit,
    human: () => '',
  },

  inbox: {
    summary: 'List what waits on the user.', args: '[--repo path]', pos: [0, 0], vals: ['repo'],
    run: async (c) => {
      const servers = inboxServers(c.env);
      // Server items follow the local ones, from the copy (W2-2), when routing exists.
      const items = [...await inboxAll(c.ctx, c.o.repo ? { repo: slugOf(c) } : {}, c.openGeneral), ...(servers ? serverItems(c.env) : [])];
      return { items, cursor: lastCursor(c.ctx.store), ...(servers ? { servers } : {}) };
    },
    human: (r) => {
      const S = serverLines(r.servers);
      if (!r.items.length) return [...S, 'nothing waiting on you'].join('\n');
      const L = [...S, `${r.items.length} waiting on you`];
      r.items.forEach((i, n) => {
        L.push(`[${n + 1}] ${i.type} ${i.id} ${i.channel}  ${i.age}  by ${i.by}`, `    ${cut(i.question.split('\n')[0], 160)}`);
        if (i.options.length) L.push(`    options: ${i.options.map((x) => (x.label === i.recommendation ? `${x.label} (recommended)` : x.label)).join(' | ')}`);
        if (i.source) L.push(`    source: ${i.source} (answer it there)`);
        else if (i.answer) L.push(`    answer: ${i.answer}`);
      });
      return L.join('\n');
    },
  },
  resolve: {
    summary: 'Answer or dismiss an inbox item.', args: '<id> (--answer t | --answer-file p|- | --dismiss [--note t])', pos: [1, 1], write: true, vals: ['answer', 'answer-file', 'note'], bools: ['dismiss'],
    run: (c) => resolveItem(c.ctx, c.pos[0], { answer: textOf(c.o, c.o.answer, 'answer-file'), dismiss: !!c.o.dismiss, note: c.o.note }),
    human: (r) => `resolved ${r.item}`,
  },
  brief: {
    summary: 'What a new session reads first: actor, inbox, tasks, cards.', args: '[--repo path]', pos: [0, 0], vals: ['repo'],
    run: async (c) => {
      const b = await briefOf(c.ctx, { slug: slugOf(c), openGeneral: c.openGeneral });
      Object.assign(b, routingBrief(c.env, process.cwd(), b.warnings));
      if (b.servers) b.inbox.push(...serverItems(c.env));
      return b;
    },
    human: (r, c) => briefText(r, briefRoutingText(r), briefCopyLines(r, c.env)),
  },

  'tasks list': {
    summary: 'List tasks.', args: '[channel] [--state a,b] [--for p] [--repo path]', pos: [0, 1], vals: ['state', 'for', 'repo'],
    run: (c) => T.listTasks(c.ctx, { channel: c.pos[0], states: c.o.state?.split(','), forProfile: c.o.for, repo: c.o.repo ? slugOf(c) : undefined }),
    human: (r) => {
      // R20: a list stops at 500 tasks; say so, once, on stderr.
      if (r.more) process.stderr.write(`waystone: the list stopped at ${T.MAX_LIST} tasks; narrow it with a channel, --state or --for\n`);
      return r.tasks.map(({ message: m, task }) => `${task.state} ${m.id} ${m.channel} ${cut(m.text.split('\n')[0], 80)}`).join('\n');
    },
  },
  'tasks create': {
    summary: 'Create a task from a channel and text, or from an existing root id. --shared lets several agents join it.', args: '<channel> [text] | <id> [--board server:board] [--shared [--max n] [--completion any|all|owner|quorum:n] [--blind]]', pos: [1, 2], write: true,
    vals: ['for', 'repo', 'idempotency-key', 'lease', 'file', 'board', 'max', 'completion'], multi: ['needs', 'label'], bools: ['claim', 'require-verified', 'shared', 'blind'],
    run: (c) => {
      const isId = MSG.test(c.pos[0]);
      const slug = slugOf(c);
      const r = T.createTask(c.ctx, {
        ...(isId ? { id: c.pos[0] } : { channel: c.pos[0], text: textOf(c.o, c.pos[1]) }), needs: c.o.needs ?? [], for: c.o.for, labels: { ...kv(c.o.label), ...(slug ? { repo: slug } : {}) },
        claim: !!c.o.claim, lease: lease(c.o), requireVerified: !!c.o['require-verified'], idem: c.o['idempotency-key'], ...(sharedFields(c.o) ?? {}),
      });
      // R-SHARE-2: a shared create from a root that is already a single task returns that task. Say so, as a routed write does.
      if (r.notShared) process.stderr.write(`waystone: ${r.message.id} was already a single task; it is not shared\n`);
      return r;
    },
    human: (r) => (r.epoch ? `${r.message.id}\nclaimed ${r.message.id} epoch ${r.epoch} until ${r.until}` : r.message.id),
  },
  'tasks claim': {
    summary: 'Claim a ready task by id, or the oldest ready task in a channel.', args: '<id> | --ready <channel> [--label k=v] [--from a] [--wait d] [--lease d] [--board server:board]', pos: [0, 1], write: true,
    vals: ['ready', 'from', 'wait', 'lease', 'board'], multi: ['label'],
    run: async (c) => {
      if (c.pos[0] && c.o.ready) usage('give a task id or --ready, not both');
      if (!c.pos[0] && !c.o.ready) usage('tasks claim needs a task id or --ready <channel>');
      if (c.pos[0]) return T.claimTask(c.ctx, c.pos[0], { lease: lease(c.o) });
      const want = { channel: c.o.ready, labels: kv(c.o.label), from: c.o.from, lease: lease(c.o) };
      const deadline = c.o.wait === undefined ? undefined : Date.now() + parseDuration(c.o.wait);
      for (;;) {
        try { return T.claimReady(c.ctx, want); } catch (e) {
          if (e.code !== 'nothing_ready' || deadline === undefined) throw e;
          if (Date.now() >= deadline) return timeoutError(`no ready task in ${c.o.ready} within ${c.o.wait}`);
          const after = lastCursor(c.ctx.store);
          await waitEvent(c.ctx, { after, filter: { types: ['task.ready', 'task.created', 'task.released', 'task.expired'] }, timeoutMs: Math.min(1000, Math.max(1, deadline - Date.now())) });
        }
      }
    },
    human: (r) => `claimed ${r.message.id} epoch ${r.epoch} until ${r.until}`,
  },
  // Shared tasks (R-SHARE): routeWrite sends a qualified or routed one; a local one runs in the local engine. Like a local
  // claim, a local join or finish takes no idempotency key.
  'tasks join': {
    summary: 'Join a shared task.', args: '<id> [--lease d]', pos: [1, 1], write: true, vals: ['lease'],
    run: (c) => T.joinTask(c.ctx, c.pos[0], { lease: lease(c.o) }),
    human: (r) => `joined ${r.message.id} epoch ${r.epoch} until ${r.until}`,
  },
  'tasks finish': {
    summary: 'Finish a shared task as its owner: completed or failed.', args: '<id> --outcome completed|failed [--reason t | --reason-file p|-]', pos: [1, 1], write: true, vals: ['outcome', 'reason', 'reason-file'],
    run: (c) => T.finishTask(c.ctx, c.pos[0], finishBody(c)),
    human: (r) => `finished ${r.message.id} ${r.task.state}`,
  },
  'tasks run': {
    summary: 'Claim a task, run a command (no shell), renew the lease, then complete or fail it.', args: '<id> | --ready <channel> [--lease d] -- <argv...>', pos: [0, 1], write: true,
    vals: ['ready', 'from', 'lease'], multi: ['label'],
    run: async (c) => {
      if (!c.rest?.length) usage('tasks run needs a command after --');
      if (c.pos[0] && c.o.ready) usage('give a task id or --ready, not both');
      if (!c.pos[0] && !c.o.ready) usage('tasks run needs a task id or --ready <channel>');
      return { exit: await runTask(c.ctx, { id: c.pos[0], ready: c.o.ready, lease: lease(c.o), labels: kv(c.o.label), from: c.o.from, argv: c.rest }) };
    },
    human: () => undefined,
    exitOf: (r) => r.exit,
  },
  'tasks renew': { summary: 'Renew the lease of a claimed task.', args: '<id> [--lease d] [--epoch n --token t]', pos: [1, 1], write: true, vals: ['lease', 'epoch', 'token'], run: (c) => T.renewTask(c.ctx, c.pos[0], { lease: lease(c.o), ...creds(c.o) }), human: (r) => `renewed ${r.message.id} until ${r.until}` },
  'tasks release': { summary: 'Release a claim.', args: '<id> [--epoch n --token t]', pos: [1, 1], write: true, vals: ['epoch', 'token'], run: (c) => T.releaseTask(c.ctx, c.pos[0], creds(c.o)), human: (r) => `released ${r.message.id}` },
  'tasks complete': {
    summary: 'Complete a claimed task; proof of kind command, file or url is required.', args: '<id> [result] [--result-file p|-] [proof flags] [--epoch n --token t]', pos: [1, 2], write: true,
    ...merge({ vals: ['result-file', 'epoch', 'token'] }, PROOF_FLAGS),
    run: async (c) => {
      const proof = await prepareProof(c.ctx, { ...proofInput(c.o), home: c.ctx.store.home });
      return T.completeTask(c.ctx, c.pos[0], { text: textOf(c.o, c.pos[1], 'result-file'), items: proof.items, attachments: proof.attachments, ...creds(c.o) });
    },
    human: (r) => `completed ${r.message.id}`,
  },
  'tasks fail': { summary: 'Fail a claimed task.', args: '<id> <reason> [--reason-file p|-] [--epoch n --token t]', pos: [1, 2], write: true, vals: ['reason-file', 'epoch', 'token'], run: (c) => T.failTask(c.ctx, c.pos[0], textOf(c.o, c.pos[1], 'reason-file'), { creds: creds(c.o) }), human: (r) => `failed ${r.message.id}` },
  'tasks block': { summary: 'Block a claimed task.', args: '<id> <reason> [--reason-file p|-] [--kind person|external] [--epoch n --token t]', pos: [1, 2], write: true, vals: ['reason-file', 'kind', 'epoch', 'token'], run: (c) => T.blockTask(c.ctx, c.pos[0], textOf(c.o, c.pos[1], 'reason-file'), { creds: creds(c.o), kind: c.o.kind }), human: (r) => `blocked ${r.message.id}` },
  'tasks unblock': { summary: 'Unblock a task.', args: '<id>', pos: [1, 1], write: true, run: (c) => T.unblockTask(c.ctx, c.pos[0]), human: (r) => `unblocked ${r.message.id}` },
  'tasks reopen': { summary: 'Reopen a failed task.', args: '<id>', pos: [1, 1], write: true, run: (c) => T.reopenTask(c.ctx, c.pos[0]), human: (r) => `reopened ${r.message.id}` },
  'tasks cancel': { summary: 'Cancel a task.', args: '<id> <reason> [--reason-file p|-]', pos: [1, 2], write: true, vals: ['reason-file'], run: (c) => T.cancelTask(c.ctx, c.pos[0], textOf(c.o, c.pos[1], 'reason-file')), human: (r) => `canceled ${r.message.id}` },
  'tasks assign': {
    summary: 'Assign a task to a profile, or clear the assignment.', args: '<id> <profile> | <id> --none', pos: [1, 2], write: true, bools: ['none'],
    run: (c) => { if (!!c.o.none === (c.pos[1] !== undefined)) usage('give a profile or --none'); return T.assignTask(c.ctx, c.pos[0], c.o.none ? null : c.pos[1]); },
    human: (r) => `assigned ${r.message.id}`,
  },
  'tasks needs': {
    summary: 'Set the tasks that a task waits on.', args: '<id> <ids...> | <id> --none', pos: [1, Infinity], write: true, bools: ['none'],
    run: (c) => { if (!!c.o.none === (c.pos.length > 1)) usage('give ids or --none'); return T.setNeeds(c.ctx, c.pos[0], c.o.none ? [] : c.pos.slice(1)); },
    human: (r) => `needs set on ${r.message.id}`,
  },

  events: {
    summary: 'List events after a cursor.', args: '[--after n] [--type a,b] [--channel c] [--re id] [--limit n]', pos: [0, 0], vals: ['after', 'type', 'channel', 're', 'limit'],
    run: (c) => queryEvents(c.ctx, { after: int('after', c.o.after) ?? 0, types: c.o.type?.split(','), channel: c.o.channel, re: c.o.re, limit: int('limit', c.o.limit) ?? 100 }),
    human: (r) => r.events.map((e) => JSON.stringify(e)).join('\n'),
  },
  schemas: null,
  'schemas create': {
    summary: 'Create a schema: name@version from a JSON file.', args: '<name@version> --file p|- [--description t] [--board server:board]', pos: [1, 1], write: true, vals: ['file', 'description', 'board'],
    run: (c) => { if (c.o.file === undefined) usage('schemas create needs --file'); return createSchema(c.ctx, c.pos[0], jparse(readText(c.o.file), undefined) ?? usage('the schema file is not valid JSON'), c.o.description); },
    human: (r) => `${r.created ? 'created' : 'unchanged'} ${r.schema.name}@${r.schema.version}`,
  },
  'schemas inspect': { summary: 'Print a schema.', args: '<name@version>', pos: [1, 1], run: (c) => ({ schema: needSchema(c.ctx.store, c.pos[0]) }), human: (r) => JSON.stringify(r.schema, null, 2) },
  'schemas list': { summary: 'List schemas.', args: '', pos: [0, 0], run: (c) => ({ schemas: listSchemas(c.ctx.store) }), human: (r) => r.schemas.map((s) => `${s.name}@${s.version}`).join('\n') },

  wait: {
    summary: 'Wait for the next matching event; prints it as one JSON line. Run it as a background task; re-arm only on timeout.', args: '[id] [--channel c] [--type a,b] [--label k=v] [--re id] [--after n] [--timeout d]', pos: [0, 1],
    vals: ['channel', 'type', 're', 'after', 'timeout'], multi: ['label'],
    run: async (c) => {
      const { o, ctx } = c;
      const filter = { types: o.type?.split(','), channel: o.channel, re: o.re, labels: kv(o.label) };
      let after = int('after', o.after);
      if (c.pos[0]) { const s = threadStart(ctx, c.pos[0]); filter.re ??= s.re; after ??= s.after; }
      after ??= lastCursor(ctx.store);
      const timeout = o.timeout ?? '30m';
      const e = await waitEvent(ctx, { after, filter, timeoutMs: parseDuration(timeout) });
      if (!e) return timeoutError(`no matching event within ${timeout}`);
      const again = ['wait', c.pos[0], ...(o.channel ? ['--channel', o.channel] : []), ...(o.type ? ['--type', o.type] : []), ...(o.re && !c.pos[0] ? ['--re', o.re] : []), ...(o.label ?? []).flatMap((l) => ['--label', l]), '--after', String(e.cursor)].filter((x) => x !== undefined);
      process.stderr.write(`next: ${cliPrefix(c.env)} ${again.join(' ')}\n`);
      return e;
    },
    human: (r) => JSON.stringify(r),
    jsonOf: (r) => r,
  },
  tail: {
    summary: 'Print each event as one JSON line, as events arrive.', args: '[channel] [--after n] [--re id]', pos: [0, 1], vals: ['after', 're'],
    run: async (c) => {
      let after = int('after', c.o.after) ?? lastCursor(c.ctx.store);
      for (;;) {
        const e = await waitEvent(c.ctx, { after, filter: { channel: c.pos[0], re: c.o.re } });
        after = e.cursor;
        process.stdout.write(`${JSON.stringify(e)}\n`);
      }
    },
    human: () => undefined,
  },
  watch: {
    summary: 'Run the watchers in watchers.json: react to events with fixed actions.', args: '[--once] [--check] [--from-start] [--config p]', pos: [0, 0], write: true, vals: ['config'], bools: ['once', 'check', 'from-start'],
    run: async (c) => (await import('./watch.mjs')).runWatch(c),
    human: () => undefined,
    exitOf: (r) => r.exit,
    checkOnly: true,
  },

  sync: {
    summary: "Send every server's outbox, then pull each server's synced boards into the local copy; each server at the same time.", args: '[--now] [--server n]', pos: [0, 0], write: true, noStore: true,
    vals: ['server'], bools: ['now'],
    run: (c) => runSync(c),
    exitOf: (r) => syncExit(r), // a call, not a reference: routed.mjs imports this module, so either may load first
    human: (r) => syncText(r),
  },
  follow: {
    summary: "Add a server board to this machine's synced set; the next sync copies it.", args: '<server>:<board>', pos: [1, 1], write: true, noStore: true,
    run: (c) => runFollow(c),
    human: (r) => followText(r),
  },
  unfollow: {
    summary: "Take a server board out of this machine's synced set and drop its copy.", args: '<server>:<board>', pos: [1, 1], write: true, noStore: true,
    run: (c) => runUnfollow(c),
    human: (r) => followText(r),
  },
  outbox: {
    summary: 'List the ops that wait in the server outboxes.', args: '[--server n]', pos: [0, 0], noStore: true, vals: ['server'],
    run: (c) => runOutbox(c),
    human: (r) => outboxText(r),
  },
  'outbox retry': {
    summary: 'Queue an op again, with its original key, at its original position.', args: '<op id> [--server n]', pos: [1, 1], write: true, noStore: true, vals: ['server'],
    run: (c) => runRetry(c),
    human: (r) => `queued ${r.op.id}`,
  },
  'outbox drop': {
    summary: 'Remove an op from its outbox; needs user or an explicit --as.', args: '<op id> [--server n]', pos: [1, 1], write: true, noStore: true, vals: ['server'],
    run: (c) => runDrop(c),
    human: (r) => `dropped ${r.op.id}`,
  },

  download: {
    summary: 'Write an attachment to a file or stdout; for a message id, list its attachments.', args: '<file id | message id> [--out path]', pos: [1, 1], vals: ['out'],
    run: async (c) => {
      if (MSG.test(c.pos[0])) return { attachments: readThread(c.ctx, c.pos[0]).message.attachments };
      const path = stored(c.ctx.store.home, c.pos[0]);
      if (!path) usage('a file id looks like file_<64 hex>');
      let buf;
      try { buf = readFileSync(path); } catch { fail('message_not_found', `no stored file ${c.pos[0]}`); }
      if (await fileHidden(c, c.pos[0].slice(5))) fail('message_not_found', `no stored file ${c.pos[0]}`);
      if (c.o.out) { writeFileSync(c.o.out, buf, { mode: 0o600 }); return { id: c.pos[0], out: c.o.out, size: buf.length }; }
      process.stdout.write(buf);
      return { id: c.pos[0], size: buf.length, quiet: true };
    },
    human: (r) => (r.quiet ? undefined : r.attachments ? r.attachments.map((a) => `${a.id} ${a.name} ${a.size}`).join('\n') : `wrote ${r.out}`),
  },

  report: {
    summary: 'Show waiting-on-me, rework, and stage time reports.', args: '[wait|rework|stages] [--repo p] [--since d]', pos: [0, 1], vals: ['repo', 'since'],
    run: (c) => {
      const which = c.pos[0] ?? 'all';
      if (!['all', 'wait', 'rework', 'stages'].includes(which)) usage('report section must be wait, rework, or stages');
      const repo = c.o.repo ? slugOf(c) : undefined;
      const data = buildReports(c.ctx, { repo, since: c.o.since });
      return which === 'all' ? data : { [which]: data[which] };
    },
    human: (r, c) => {
      const which = c.pos[0] ?? 'all';
      const full = which === 'all' ? r : { wait: r.wait ?? { totalMs: 0, openMs: 0, openCount: 0, closedCount: 0, medianMs: 0, p90Ms: 0, slowest: [] }, rework: r.rework ?? { totalSlices: 0, rejectedCount: 0, reworkRate: 0, reworkMs: 0, byModel: [] }, stages: r.stages ?? { totalsMs: {}, medianMs: {}, untrackedCount: 0, runCount: 0 } };
      return reportText(full, which);
    },
  },

  link: {
    summary: 'Symlink waystone into a directory on PATH (default ~/.local/bin). Run it again if the checkout moves.', args: '[--dir d]', pos: [0, 0], vals: ['dir'], noStore: true,
    run: (c) => link(c),
    human: (r) => `linked ${r.link} -> ${r.target}${r.replaced ? ` (was ${r.replaced})` : ''}`,
  },
};
delete VERBS.schemas;

function link(c) {
  const dir = resolve(c.o.dir ?? join(c.env.HOME ?? '', '.local', 'bin'));
  const path = join(dir, 'waystone');
  mkdirSync(dir, { recursive: true });
  let replaced = null;
  let st = null;
  try { st = lstatSync(path); } catch { /* nothing there */ }
  if (st) {
    if (!st.isSymbolicLink() || basename(readlinkSync(path)) !== 'waystone.mjs') fail('link_exists', `${path} exists and is not a waystone link`, path);
    replaced = readlinkSync(path);
    rmSync(path);
  }
  symlinkSync(CLI, path);
  try { chmodSync(CLI, 0o755); } catch { /* a read-only checkout keeps its mode */ }
  return { link: path, target: CLI, replaced };
}

function message(c, where, positional) {
  const { o } = c;
  let text;
  let blocks;
  if (o.schema !== undefined) {
    const data = jparse(positional, undefined);
    if (data === undefined) usage('with --schema, give the block data as JSON after the channel or id');
    blocks = [{ schema: o.schema, data }];
    text = o.file === undefined ? '' : readText(o.file);
  } else text = textOf(o, positional);
  const attachments = (o.attach ?? []).map((p) => c.attach(p));
  return createMessage(c.ctx, { ...where, text, userBlocks: blocks, labels: kv(o.label), attachments, idem: o['idempotency-key'] });
}

export const WRITE_VERBS = new Set(['watch', ...Object.entries(VERBS).filter(([, v]) => v.write).map(([k]) => k)]);
