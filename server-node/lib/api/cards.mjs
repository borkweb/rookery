// cards.mjs — cards (R-CARD-1 to R-CARD-6), source cards (R-SOURCE-1 to R-SOURCE-7), resolve (R-INBOX-4 to R-INBOX-9,
// R-PREC-5), the inbox (R-INBOX-1 to R-INBOX-3, with link notices, R-LINK-7) and a card's links (R-CARD-7).
import { simpleFold } from '../../../client/lib/casefold.mjs';
import { iso } from '../clock.mjs';
import { BOARD_RE } from '../config.mjs';
import { fail, usage } from '../errors.mjs';
import { defineLabel, labelOf, labelSql, replaceLabels, setLabels } from '../labels.mjs';
import { addLink, linkOf, parseRef, refTarget } from '../links.mjs';
import { assertNotMoved, boardRow, cursorOf, emit, idTaken, MESSAGE_ID_RE, messageOf, messageRow, permissionsOf, qualify, visibleRow } from '../model.mjs';
import { checkProofList, cut, machineOf, MAX_ATTACHMENTS, MAX_PROOF_ITEMS, prepareProof } from '../proof.mjs';
import { PERSON_RE, personOf, qualifiedNeeds, taskOf, taskRow } from '../tasks.mjs';
import { addFileRefs, dropFileRefs, resolveAttachments } from './files.mjs';
import { checkAttachments, checkCallerLabels, checkChannel, checkText, insertMessage, parsePathId, replayMessage } from './messages.mjs';
import { assertOwnerOp, unblockTask } from './tasks.mjs';

// The most links one card makes (see the README, "Resource bounds").
export const MAX_CARD_LINKS = 100;

const STATUSES = new Set(['done', 'in-progress', 'blocked', 'needs-decision', 'failed']);
const ASK_KINDS = new Set(['decision', 'review', 'unblock', 'info']);
const SOURCE_RE = /^[a-z][a-z0-9._-]{0,47}$/;
const SOURCE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$/;
const REPO_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const codePoints = (s) => { let n = 0; for (const _ of s) n++; return n; };
const setKey = (o, k, v) => Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });

const badCard = (why) => fail('invalid_card', why, 'see R-CARD-2');

// R-SOURCE-1: both or neither; each matches its grammar.
function sourceArgs(b) {
  const has = (k) => b[k] !== undefined && b[k] !== null;
  if (has('source') !== has('sourceRef')) usage('send source and sourceRef together', 'a source card is keyed by both');
  if (!has('source')) return null;
  if (typeof b.source !== 'string' || !SOURCE_RE.test(b.source)) fail('invalid_label', `invalid source ${JSON.stringify(String(b.source).slice(0, 80))}`, 'a source matches ^[a-z][a-z0-9._-]{0,47}$');
  if (typeof b.sourceRef !== 'string' || !SOURCE_REF_RE.test(b.sourceRef)) fail('invalid_label', `invalid sourceRef ${JSON.stringify(String(b.sourceRef).slice(0, 80))}`, 'a sourceRef matches ^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$');
  return { source: b.source, ref: b.sourceRef };
}

const optStr = (b, k) => {
  if (b[k] === undefined || b[k] === null) return undefined;
  if (typeof b[k] !== 'string') usage(`${k} must be a string`);
  return b[k];
};

// Step 7 for a card: the request's shape, R-CARD-2's checks (invalid_card), and R-SOURCE-3's actor.
function cardArgs(ctx, b) {
  const labels = checkCallerLabels(b.labels);
  const key = sourceArgs(b);
  const channel = b.channel === undefined || b.channel === null ? null : checkChannel(b.channel);
  const repo = optStr(b, 'repo');
  if (repo !== undefined && !REPO_RE.test(repo)) usage(`invalid repo ${JSON.stringify(repo.slice(0, 80))}`, 'a repo slug matches ^[a-z0-9][a-z0-9._-]{0,63}$');
  if (!channel && !repo) fail('no_repo', 'a card needs a channel or a repo', 'send channel, or repo for cards/<repo>');
  let forPerson = null;
  if (b.for !== undefined && b.for !== null) {
    if (typeof b.for !== 'string' || !PERSON_RE.test(b.for)) fail('invalid_profile', `invalid for ${JSON.stringify(String(b.for).slice(0, 80))}`, 'for names a person');
    forPerson = b.for;
  }
  let links = [];
  if (b.links !== undefined && b.links !== null) {
    if (!Array.isArray(b.links)) usage('links must be a list of message references');
    if (b.links.length > MAX_CARD_LINKS) usage(`a card takes at most ${MAX_CARD_LINKS} links; this has ${b.links.length}`, 'link the rest from the card afterward');
    links = b.links.map((x) => parseRef(ctx, x, ctx.board, 'link'));
  }
  if (b.id !== undefined && b.id !== null && (typeof b.id !== 'string' || !MESSAGE_ID_RE.test(b.id))) usage('a proposed id matches ^msg_[0-9a-z]{8,64}$');
  const attachments = checkAttachments(b.attachments);
  if (b.proof !== undefined && b.proof !== null && !Array.isArray(b.proof)) usage('proof must be a list of items');
  const extra = {};
  for (const k of ['repoPath', 'branch', 'run', 'task']) { const v = optStr(b, k); if (v !== undefined) extra[k] = v; }
  // R-CARD-2.
  if (typeof b.asked !== 'string' || b.asked === '') badCard('a card needs asked');
  if (typeof b.did !== 'string' || b.did === '') badCard('a card needs did');
  if (codePoints(b.asked) > 2000) badCard('asked is over 2,000 characters');
  if (codePoints(b.did) > 4000) badCard('did is over 4,000 characters');
  if (b.next !== undefined && b.next !== null && (typeof b.next !== 'string' || codePoints(b.next) > 2000)) badCard('next is a string of at most 2,000 characters');
  if (!STATUSES.has(b.status)) badCard(`unknown status ${JSON.stringify(String(b.status).slice(0, 40))}`);
  if (b.kind !== undefined && b.kind !== null && !ASK_KINDS.has(b.kind)) badCard(`unknown kind ${JSON.stringify(String(b.kind).slice(0, 40))}`);
  if (Array.isArray(b.proof) && b.proof.length > MAX_PROOF_ITEMS) badCard(`${b.proof.length} proof items; at most ${MAX_PROOF_ITEMS}`);
  const asks = ['question', 'options', 'recommendation', 'kind'].some((k) => b[k] !== undefined && b[k] !== null);
  const question = typeof b.question === 'string' ? b.question : '';
  if ((b.status === 'blocked' || b.status === 'needs-decision' || asks) && !question) badCard('this card needs a non-empty question');
  let options;
  if (b.options !== undefined && b.options !== null) {
    if (!Array.isArray(b.options)) badCard('options must be a list');
    const seen = new Set();
    options = b.options.map((o) => {
      if (!isObject(o) || typeof o.label !== 'string' || o.label === '') badCard('each option needs a non-empty label');
      if (o.description !== undefined && typeof o.description !== 'string') badCard('an option description is a string');
      if (seen.has(o.label)) badCard(`duplicate option label ${JSON.stringify(o.label.slice(0, 40))}`);
      seen.add(o.label);
      return o.description === undefined ? { label: o.label } : { label: o.label, description: o.description };
    });
  }
  if (b.recommendation !== undefined && b.recommendation !== null) {
    if (typeof b.recommendation !== 'string' || !(options ?? []).some((o) => o.label === b.recommendation)) badCard('the recommendation is not an option label');
  }
  // R-SOURCE-3: only <person>/source:<source> writes a source card.
  if (key && ctx.actor !== `${ctx.person}/source:${key.source}`) badCard(`a source card for ${key.source} is written only by ${ctx.person}/source:${key.source}`);
  let ask = null;
  if (question) {
    ask = {};
    if (b.kind) ask.kind = b.kind;
    ask.question = question;
    if (options) ask.options = options;
    if (b.recommendation !== undefined && b.recommendation !== null) ask.recommendation = b.recommendation;
  }
  return {
    id: b.id ?? null, channel: channel ?? `cards/${repo}`, labels, key, repo, forPerson, attachments, links, proof: checkProofList(b.proof, { required: false }),
    status: b.status, asked: b.asked, did: b.did, next: b.next ?? undefined, ask, extra, machine: machineOf(ctx, ctx.headers),
  };
}

// The waystone-handoff@1 data (handoff-block.schema.json), with the proof as stored.
function blockData(a, items) {
  const d = { asked: a.asked, did: a.did, status: a.status };
  if (a.proof.length) d.proof = items;
  if (a.ask) d.ask = a.ask;
  if (a.next !== undefined) d.next = a.next;
  if (a.repo !== undefined) d.repo = a.repo;
  Object.assign(d, a.extra);
  return d;
}

const firstLine = (s) => s.split(/\r\n|\r|\n/)[0];
const cardText = (a) => `[${a.status}] ${cut(firstLine(a.did), 300)}`;

function writeCard(ctx, a) {
  const existing = a.key ? ctx.store.get('SELECT id FROM source_cards WHERE board = ? AND source = ? AND ref = ?', ctx.board, a.key.source, a.key.ref) : null;
  const old = existing ? messageRow(ctx.store, existing.id) : null;
  if (old) {
    if (old.deleted) fail('message_deleted', `the source card ${a.key.source}:${a.key.ref} is deleted`, 'use a new sourceRef for a new card');
    if (old.by !== ctx.actor) fail('message_not_owned', `${old.id} was written by ${old.by}`, 'only the card\'s source actor updates it');
  }
  // R-CARD-7: every link target is found before anything is written, so a bad one refuses the whole card.
  const targets = a.links.map((ref) => refTarget(ctx, ref));
  const p = prepareProof(ctx, a.proof, { order: 'card', done: a.status === 'done', requireVerified: false, machine: a.machine });
  const block = { schema: 'waystone-handoff', version: 1, data: blockData(a, p.items) };
  const text = cardText(a);
  if (old) {
    const out = updateSourceCard(ctx, old, a, block, text, cardAttachments(ctx, a, p));
    // A source card's links are its content too (SQ-2): an update that adds a link is a change, not a replay, and its
    // cursor is its last event (R-EVT-9). The same content with the same links stays a replay that emits nothing.
    const last = cardLinks(ctx, messageRow(ctx.store, old.id), targets);
    if (last !== null) {
      out.body.cursor = cursorOf(last);
      out.created.cursor = last;
      delete out.body.replayed;
    }
    return out;
  }
  if (a.id && idTaken(ctx.store, a.id)) fail('message_exists', `${a.id} is already in use`, 'propose another id, or leave it out');
  const atts = cardAttachments(ctx, a, p);
  const labels = { ...a.labels };
  setKey(labels, 'waystone.card', 'handoff');
  setKey(labels, 'waystone.status', a.status);
  if (a.ask) setKey(labels, 'waystone.inbox', 'open');
  if (a.repo !== undefined) setKey(labels, 'repo', a.repo);
  if (a.forPerson) setKey(labels, 'waystone.for', a.forPerson);
  if (a.key) { setKey(labels, 'waystone.source', a.key.source); setKey(labels, 'waystone.source-ref', a.key.ref); }
  if (p.origin) setKey(labels, 'waystone.origin', p.origin);
  const row = insertMessage(ctx, { id: a.id, channel: a.channel, text, labels, blocks: [block], attachments: atts });
  if (a.ask) ctx.store.run('UPDATE messages SET inbox_for = ? WHERE id = ?', a.forPerson ?? ctx.person, row.id);
  if (a.key) ctx.store.run('INSERT INTO source_cards (board, source, ref, id) VALUES (?, ?, ?, ?)', ctx.board, a.key.source, a.key.ref, row.id);
  addFileRefs(ctx, row.id, atts);
  const stored = messageRow(ctx.store, row.id);
  const emitted = emit(ctx, { type: 'message.posted', board: ctx.board, row: stored });
  // R-EVT-9: the cursor is the write's last event, its link.added events included.
  const pos = cardLinks(ctx, stored, targets) ?? emitted;
  return { status: 201, body: { ref: qualify(ctx, ctx.board, row.id), message: messageOf(stored), cursor: cursorOf(pos) }, created: { objectId: row.id, cursor: pos } };
}

// R-CARD-7: the card's links, made as R-LINK-1 makes them, in the card's step. A link the person already has replays.
// Returns the position of the last link.added, or null when it made no link.
function cardLinks(ctx, card, targets) {
  let last = null;
  for (const to of targets) {
    const { link, created } = addLink(ctx, card, to);
    if (created) last = emit(ctx, { type: 'link.added', board: card.board, row: card, payload: { link: linkOf(ctx, link, null, { stub: true }) } });
  }
  return last;
}

// A card's attachments: the request's, then each proof file not among them (R-PROOF-9).
function cardAttachments(ctx, a, p) {
  const atts = [...resolveAttachments(ctx, a.attachments)];
  for (const f of p.files) if (!atts.some((x) => x.sha256 === f.sha256)) atts.push(f);
  if (atts.length > MAX_ATTACHMENTS) usage(`the card would have ${atts.length} attachments`, `at most ${MAX_ATTACHMENTS} attachments for each message`);
  return atts;
}

// R-SOURCE-2: the same content changes nothing; other content replaces the block, the text and the attachments, and
// sets waystone.status and waystone.inbox, in one step with one message.edited. The attachments and their file
// references come from the update as they would on a new card, so the card attaches the files its proof names.
function updateSourceCard(ctx, old, a, block, text, atts) {
  const labels = old.labels;
  const was = labels['waystone.inbox'];
  // From the new content, as R-CARD-1 sets it: open with an ask, else none, whatever the card had before.
  const inbox = a.ask ? 'open' : undefined;
  const same = JSON.stringify(JSON.parse(old.blocks)) === JSON.stringify([block]) && JSON.stringify(JSON.parse(old.attachments)) === JSON.stringify(atts)
    && old.text === text && labels['waystone.status'] === a.status && was === inbox;
  // created: so a key replay of an update replays it as a create's replay does (R-IDEM-2), with this cursor.
  if (same) return { status: 200, body: { ref: qualify(ctx, ctx.board, old.id), message: messageOf(old), cursor: cursorOf(ctx.store.head()), replayed: true }, created: { objectId: old.id, cursor: ctx.store.head() } };
  labels['waystone.status'] = a.status;
  if (inbox === undefined) delete labels['waystone.inbox'];
  else labels['waystone.inbox'] = inbox;
  const forPerson = labels['waystone.for'] ?? personOf(old.by);
  replaceLabels(ctx.store, old.seq, labels);
  ctx.store.run('UPDATE messages SET text = ?, text_fold = ?, blocks = ?, attachments = ?, revision = revision + 1, inbox_for = ? WHERE id = ?', text, simpleFold(text), JSON.stringify([block]), JSON.stringify(atts), inbox === 'open' ? forPerson : null, old.id);
  dropFileRefs(ctx, old.id);
  addFileRefs(ctx, old.id, atts);
  const next = messageRow(ctx.store, old.id);
  const pos = emit(ctx, { type: 'message.edited', board: ctx.board, row: next });
  return { status: 200, body: { ref: qualify(ctx, ctx.board, next.id), message: messageOf(next), cursor: cursorOf(pos) }, created: { objectId: next.id, cursor: pos } };
}

// Closes a card: waystone.inbox=done, and waystone.choice when the answer is an option label; one labels.changed.
function closeCard(ctx, row, answer) {
  const set = { 'waystone.inbox': 'done' };
  const options = JSON.parse(row.blocks)[0]?.data?.ask?.options ?? [];
  if (answer !== null && options.some((o) => o.label === answer)) set['waystone.choice'] = answer;
  setLabels(ctx.store, row.seq, set);
  ctx.store.run('UPDATE messages SET inbox_for = NULL WHERE id = ?', row.id);
  const next = messageRow(ctx.store, row.id);
  emit(ctx, { type: 'labels.changed', board: row.board, row: next, payload: { set, unset: [] } });
  return next;
}

// A reply in a card's or a task's thread.
function replyTo(ctx, row, text) {
  const reply = insertMessage(ctx, { channel: row.channel, re: row.re ?? row.id, replyTo: row.re ? row.id : null, text });
  emit(ctx, { type: 'message.posted', board: row.board, row: reply });
  return reply;
}

// Who an item waits on (R-INBOX-2).
const cardFor = (row) => row.labels['waystone.for'] ?? personOf(row.by);

function resolveItem(ctx, a) {
  const row = a.id ? visibleRow(ctx, a.id) : null;
  assertNotMoved(ctx, row, ctx.board);
  if (!row || row.board !== ctx.board) fail('message_not_found', `no message ${a.raw} on ${ctx.board}`, 'check the id');
  if (row.deleted) fail('message_deleted', `${row.id} is deleted`, 'a deleted message takes no writes');
  const labels = row.labels;
  if (Object.hasOwn(labels, 'waystone.source')) fail('source_card', `${row.id} is a source card of ${labels['waystone.source']}`, 'answer it in its source tool, which closes the card');
  const t = row.re ? null : taskRow(ctx.store, row.id);
  const isTask = t && t.state === 'blocked' && t.block_kind === 'person';
  if (labels['waystone.inbox'] !== 'open' && !isTask) fail('invalid_card', `${row.id} waits on nobody`, 'resolve an open card or a task blocked on a person');
  const forPerson = isTask ? personOf(t.owner) : cardFor(row);
  const perms = permissionsOf(ctx.store, ctx.board, ctx.person);
  if (forPerson !== ctx.person && !perms.resolve) fail('forbidden', `${row.id} waits on ${forPerson}`, 'only the person it waits on, or a person with resolve on the board, resolves it');
  const text = a.dismiss ? `Dismissed: ${a.note || 'no reason given'}` : a.answer;
  let reply;
  let task;
  if (isTask) {
    assertOwnerOp(ctx, t, 'unblock', { from: ['blocked'] });
    task = taskOf(ctx, unblockTask(ctx, t));
    reply = replyTo(ctx, row, text);
  } else {
    reply = replyTo(ctx, row, text);
    closeCard(ctx, row, a.dismiss ? null : a.answer);
  }
  const body = { ref: qualify(ctx, ctx.board, reply.id), message: messageOf(reply), item: qualify(ctx, ctx.board, row.id) };
  if (task) body.task = task;
  body.cursor = cursorOf(ctx.store.head());
  return { status: 200, body };
}

function closeSourceCard(ctx, a) {
  const k = ctx.store.get('SELECT id FROM source_cards WHERE board = ? AND source = ? AND ref = ?', ctx.board, a.key.source, a.key.ref);
  const row = k ? messageRow(ctx.store, k.id) : null;
  if (!row) fail('message_not_found', `no source card ${a.key.source}:${a.key.ref} on ${ctx.board}`, 'check source and sourceRef');
  if (row.deleted) fail('message_deleted', `${row.id} is deleted`, 'a deleted card takes no writes');
  if (row.by !== ctx.actor) fail('message_not_owned', `${row.id} was written by ${row.by}`, 'only the card\'s source actor closes it');
  if (labelOf(ctx.store, row.seq, 'waystone.inbox') === 'done') return { status: 200, body: { ref: qualify(ctx, ctx.board, row.id), message: messageOf(row), cursor: cursorOf(ctx.store.head()), replayed: true } };
  const text = a.answer ?? a.note;
  if (text) replyTo(ctx, row, text);
  const next = closeCard(ctx, row, a.answer ?? null);
  return { status: 200, body: { ref: qualify(ctx, ctx.board, next.id), message: messageOf(next), cursor: cursorOf(ctx.store.head()) } };
}

// GET /inbox (R-INBOX-1 to R-INBOX-3): every open item for the person across the boards, oldest first by insertion. The
// contract has no inbox page, so nothing is left out; three index ranges find them (see the README, "Resource bounds").
function inbox(ctx, a) {
  return ctx.store.read(() => {
    const cursor = cursorOf(ctx.store.head());
    const boards = a.boards ?? ctx.store.all('SELECT name FROM boards ORDER BY seq').map((r) => r.name).filter((b) => permissionsOf(ctx.store, b, ctx.person).read);
    if (!boards.length) return { status: 200, body: { items: [], cursor } };
    const inB = `IN (${boards.map(() => '?').join(', ')})`;
    const repo = a.repo ? ` AND ${labelSql('m.seq')}` : '';
    const rp = a.repo ? ['repo', a.repo] : [];
    // The labels of every card, in one read.
    const cardLabels = new Map();
    for (const r of ctx.store.all(
      `SELECT l.msg, l.key, v.value FROM messages m JOIN message_labels l ON l.msg = m.seq JOIN label_values v ON v.id = l.kv
       WHERE m.inbox_for = ? AND m.board ${inB}${repo} ORDER BY l.msg, l.rowid`,
      ctx.person, ...boards, ...rp,
    )) {
      if (!cardLabels.has(r.msg)) cardLabels.set(r.msg, {});
      defineLabel(cardLabels.get(r.msg), r.key, r.value);
    }
    const cards = ctx.store.all(`SELECT m.* FROM messages m WHERE m.inbox_for = ? AND m.board ${inB}${repo} ORDER BY m.seq`, ctx.person, ...boards, ...rp)
      .map((m) => ({ seq: Number(m.seq), item: cardItem(ctx, m, cardLabels.get(m.seq) ?? {}) }));
    const blocked = ctx.store.all(`SELECT m.*, t.owner AS t_owner, t.reason AS t_reason FROM tasks t JOIN messages m ON m.id = t.id WHERE t.owner_person = ? AND t.state = 'blocked' AND t.block_kind = 'person' AND t.board ${inB}${repo} ORDER BY m.seq`, ctx.person, ...boards, ...rp)
      .map((m) => ({ seq: Number(m.seq), item: taskItem(ctx, m, 'task') }));
    const stuckRows = ctx.store.all(
      `SELECT m.*, t.owner AS t_owner, t.reason AS t_reason FROM tasks t JOIN messages m ON m.id = t.id WHERE t.owner_person = ? AND t.state = 'waiting' AND t.bad_needs > 0
         AND t.board ${inB}${repo} ORDER BY m.seq`,
      ctx.person, ...boards, ...rp,
    );
    // The failed or canceled needs of every stuck task, in one read of the marked need links.
    const bad = new Map();
    if (stuckRows.length) {
      for (const r of ctx.store.all(
        `SELECT n.task, x.id, x.board FROM tasks t JOIN task_needs n ON n.task = t.id AND n.bad = 1 JOIN tasks x ON x.id = n.need
         WHERE t.owner_person = ? AND t.state = 'waiting' AND t.bad_needs > 0 AND t.board ${inB} ORDER BY n.task, n.pos`,
        ctx.person, ...boards,
      )) {
        if (!bad.has(r.task)) bad.set(r.task, []);
        bad.get(r.task).push(r);
      }
    }
    const stuck = stuckRows.map((m) => ({ seq: Number(m.seq), item: taskItem(ctx, m, 'stuck', bad.get(m.id) ?? []) }));
    // Open link notices (R-LINK-7) of this person's links from these boards, each placed after the last message that
    // existed when it opened; in their own order among themselves (the sort is stable). The link shows the target's
    // status as last recorded, so a lapse no write has recorded yet does not change it.
    const readable = new Map();
    const notices = ctx.store.all(
      `SELECT l.*, m.board AS board, m.channel AS channel, n.previous, n.after_msg, n.created_at AS opened_at FROM link_notices n
         JOIN links l ON l.id = n.link_id JOIN messages m ON m.id = l.from_id
       WHERE n.person = ? AND m.board ${inB} ORDER BY n.seq`,
      ctx.person, ...boards,
    ).map((l) => ({ seq: Number(l.after_msg) + 0.5, item: noticeItem(ctx, l, readable) }));
    const items = [...cards, ...blocked, ...stuck, ...notices].sort((x, y) => x.seq - y.seq).map((x) => x.item);
    return { status: 200, body: { items, cursor } };
  });
}

function noticeItem(ctx, l, readable) {
  return {
    id: qualify(ctx, l.board, l.id), type: 'link', board: l.board, channel: l.channel, by: l.by, for: ctx.person, createdAt: iso(Number(l.opened_at)),
    question: 'a linked message changed', options: [], recommendation: null, source: null,
    link: linkOf(ctx, l, ctx.person, { recorded: true, readable }), previousStatus: l.previous,
  };
}

function cardItem(ctx, m, labels) {
  const ask = JSON.parse(m.blocks)[0]?.data?.ask ?? {};
  return {
    id: qualify(ctx, m.board, m.id), type: 'card', board: m.board, channel: m.channel, by: m.by, for: m.inbox_for, createdAt: iso(Number(m.created_at)),
    question: ask.question ?? '', options: ask.options ?? [], recommendation: ask.recommendation ?? null, source: labels['waystone.source'] ?? null,
    text: m.text, labels,
  };
}

// A task or stuck item from a message row joined with its task's owner and reason; `needs` are a stuck task's failed
// or canceled needs.
function taskItem(ctx, m, type, needs = null) {
  const item = {
    id: qualify(ctx, m.board, m.id), type, board: m.board, channel: m.channel, by: m.by, for: personOf(m.t_owner), createdAt: iso(Number(m.created_at)),
    question: type === 'task' ? (m.t_reason ?? '') : 'a need failed or was canceled', options: [], recommendation: null, source: null,
  };
  if (type === 'stuck') item.needs = qualifiedNeeds(ctx, needs);
  return item;
}

export const routes = [
  {
    name: 'writeCard',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/cards$/,
    board: 'board',
    perm: 'write',
    body: 'json',
    idempotent: true,
    write: true,
    idem: () => ({ kind: 'message', target: '', create: true }),
    args: (ctx, input) => cardArgs({ ...ctx, headers: input.headers }, input.body),
    run: writeCard,
    replay: replayMessage,
  },
  {
    name: 'closeSourceCard',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/cards\/close$/,
    board: 'board',
    perm: 'write',
    body: 'json',
    idempotent: true,
    write: true,
    idem: (ctx, a) => ({ kind: 'cardClose', target: `${a.key.source}\0${a.key.ref}` }),
    args(ctx, { body: b }) {
      const key = sourceArgs(b);
      if (!key) usage('card close needs source and sourceRef');
      const has = (k) => b[k] !== undefined && b[k] !== null;
      if (has('answer') && has('note')) usage('send answer or note, not both');
      return { key, answer: has('answer') ? checkText(b.answer) : null, note: has('note') ? checkText(b.note) : null };
    },
    run: closeSourceCard,
  },
  {
    // R-PERM-3: read, and no write; R-INBOX-7 decides the rest.
    name: 'resolveItem',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/messages\/(?<id>[^/]+)\/resolve$/,
    board: 'board',
    perm: 'read',
    body: 'json',
    idempotent: true,
    write: true,
    idem: (ctx, a) => ({ kind: 'resolve', target: a.id ?? '' }),
    args(ctx, input) {
      // R-INBOX-8: the person acting directly.
      if (ctx.agent !== null) fail('as_required', `${ctx.actor} is an agent; only the person resolves`, 'the person answers directly, or an MCP client relays the person\'s words with as: user');
      const b = input.body;
      if (b.dismiss !== undefined && b.dismiss !== null && typeof b.dismiss !== 'boolean') usage('dismiss must be true or false');
      const dismiss = b.dismiss === true;
      const answer = checkText(b.answer);
      if (!dismiss && !answer) usage('resolve needs answer or dismiss: true', 'send answer, or dismiss with an optional note');
      return { id: parsePathId(ctx, input.params.id, ctx.board), raw: input.params.id, answer, dismiss, note: checkText(b.note) };
    },
    run: resolveItem,
  },
  {
    name: 'getInbox',
    method: 'GET',
    path: /^\/inbox$/,
    access(ctx, input) {
      const raw = input.query.get('boards');
      if (raw === null) return;
      for (const b of raw.split(',').filter((x) => x !== '')) {
        if (!BOARD_RE.test(b) || !boardRow(ctx.store, b) || !permissionsOf(ctx.store, b, ctx.person).read) fail('forbidden', `${ctx.person} cannot read ${b}`, null);
      }
    },
    args(ctx, { query: q }) {
      const repo = q.get('repo');
      if (repo !== null && !REPO_RE.test(repo)) usage(`invalid repo ${JSON.stringify(repo.slice(0, 80))}`);
      const boards = q.get('boards') === null ? null : [...new Set(q.get('boards').split(',').filter((x) => x !== ''))];
      return { boards, repo };
    },
    run: inbox,
  },
];
