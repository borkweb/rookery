// cards.mjs — a handoff card is a message with one waystone-handoff@1 block.
import { createHash } from 'node:crypto';
import { fail, usage } from './errors.mjs';
import { createMessage, insertMessage } from './messages.mjs';
import { applyLabels, emit, messageOf, messageRow, write } from './model.mjs';
import { checkProofRules } from './proof.mjs';
import { BUILTIN, checkBlockData } from './schemas.mjs';
import { needRepo } from './actor.mjs';
import { charCount, checkLabels, checkText, cut, headChars, jparse } from './util.mjs';

const STATUSES = ['done', 'in-progress', 'blocked', 'needs-decision', 'failed'];
const KINDS = ['decision', 'review', 'unblock', 'info'];
const LIMITS = { asked: 2000, did: 4000, next: 2000 };

const str = (name, v, { required = false } = {}) => {
  if (v === undefined || v === null || v === '') { if (required) fail('invalid_card', `${name} is required`, 'a card needs asked, did and status'); return undefined; }
  if (typeof v !== 'string') fail('invalid_card', `${name} must be text`);
  if (LIMITS[name] && v.length > LIMITS[name] && charCount(v) > LIMITS[name]) fail('invalid_card', `${name} is ${charCount(v)} characters`, `at most ${LIMITS[name]} characters`);
  return v;
};

// The block data of a card. proof is the list of prepared proof items.
export function cardData(o) {
  if (!STATUSES.includes(o.status)) fail('invalid_card', `status ${JSON.stringify(String(o.status).slice(0, 20))} is not one of ${STATUSES.join(', ')}`);
  const data = { asked: str('asked', o.asked, { required: true }), did: str('did', o.did, { required: true }), status: o.status };
  if ((o.proof ?? []).length > 20) fail('invalid_card', `${o.proof.length} proof items`, 'at most 20 proof items');
  if (o.proof?.length) data.proof = o.proof;
  const wantsAsk = o.question !== undefined || (o.options?.length ?? 0) > 0 || o.recommendation !== undefined || o.kind !== undefined;
  if (wantsAsk || ['blocked', 'needs-decision'].includes(o.status)) {
    const question = typeof o.question === 'string' ? o.question.trim() : '';
    if (!question) fail('invalid_card', `a ${o.status} card needs ask.question`, 'pass --question');
    const ask = { kind: o.kind ?? 'decision', question };
    if (!KINDS.includes(ask.kind)) fail('invalid_card', `ask kind ${JSON.stringify(String(ask.kind).slice(0, 20))} is not one of ${KINDS.join(', ')}`);
    if (o.options?.length) {
      const seen = new Set();
      ask.options = o.options.map((x) => {
        if (!x || typeof x.label !== 'string' || !x.label.trim()) fail('invalid_card', 'every option needs a non-empty label');
        if (seen.has(x.label)) fail('invalid_card', `duplicate option label ${JSON.stringify(x.label)}`);
        seen.add(x.label);
        return { label: x.label, description: typeof x.description === 'string' ? x.description : '' };
      });
    }
    if (o.recommendation !== undefined) {
      if (!ask.options?.some((x) => x.label === o.recommendation)) fail('invalid_card', 'recommendation must equal an option label', 'pass --option label=description for each option');
      ask.recommendation = o.recommendation;
    }
    data.ask = ask;
  }
  const next = str('next', o.next);
  if (next) data.next = next;
  for (const k of ['repo', 'repoPath', 'branch', 'run', 'task']) if (o[k]) data[k] = headChars(String(o[k]), 500);
  checkBlockData(BUILTIN['waystone-handoff@1'], data);
  return data;
}

// Write a card. o.proofItems / o.attachments were prepared before this call. o.channel defaults to cards/<repo slug>.
export function writeCard(ctx, o) {
  const data = cardData({ ...o, proof: o.proofItems });
  checkProofRules(o.proofItems ?? [], { status: data.status });
  const channel = o.channel ?? `cards/${needRepo(o.repo)}`;
  const labels = { ...(o.repo ? { repo: o.repo } : {}), ...(o.labels ?? {}) };
  const internalLabels = { 'waystone.card': 'handoff', 'waystone.status': data.status, ...(data.ask ? { 'waystone.inbox': 'open' } : {}), ...(o.internalLabels ?? {}) };
  const first = data.did.split('\n')[0];
  return createMessage(ctx, {
    channel, text: `[${data.status}] ${cut(first, 300)}`, labels, internalLabels, idem: o.idem, attachments: o.attachments,
    blocks: [{ schema: 'waystone-handoff', version: 1, data }, ...(o.extraBlocks ?? [])],
  });
}



// ---- source cards ------------------------------------------------------------------------------------------
//
// An outside tool mirrors its own items as cards keyed by (source, ref). The key lives in the reserved labels
// waystone.source and waystone.source-ref, and in an idempotency key derived from both, so a write with the same key finds
// the same card inside one transaction. ctx.actor is source:<name> (resolveActor with --source).

export const SOURCE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9:._\/-]{0,127}$/;

function sourceKey(ctx, source, ref) {
  if (typeof source !== 'string' || ctx.actor !== `source:${source}`) fail('usage', 'a source card is written with --source <name>', 'pass --source <name> and --source-ref <ref>');
  if (typeof ref !== 'string' || !SOURCE_REF_RE.test(ref)) fail('invalid_label', `invalid source ref ${JSON.stringify(String(ref).slice(0, 60))}`, 'a source ref matches ^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$');
  return `src:${createHash('sha256').update(`${source}\n${ref}`).digest('hex').slice(0, 40)}`;
}

const cardByKey = (ctx, key) => ctx.store.get('SELECT * FROM messages WHERE idem_key = ? AND deleted = 0', key);
const blockData = (row) => (jparse(row.blocks, []).find((b) => b.schema === 'waystone-handoff')?.data ?? null);

// Create the card for (source, ref), or update it. The same content changes nothing and returns replayed: true; other
// content replaces the card's handoff block, text, attachments and status labels, bumps its revision and emits
// message.edited. A source card keeps the channel it was created in.
export function writeSourceCard(ctx, o) {
  const key = sourceKey(ctx, o.source, o.sourceRef);
  if (o.idem) usage('a source card is keyed by --source and --source-ref; leave out --idempotency-key');
  const data = cardData({ ...o, proof: o.proofItems });
  checkProofRules(o.proofItems ?? [], { status: data.status });
  return write(ctx, () => {
    const row = cardByKey(ctx, key);
    if (!row) {
      const made = writeCard(ctx, { ...o, idem: key, internalLabels: { 'waystone.source': o.source, 'waystone.source-ref': o.sourceRef } });
      return { ...made, created: true };
    }
    if (o.channel !== undefined && o.channel !== row.channel) fail('invalid_card', `the source card ${row.id} is in ${row.channel}`, 'a source card keeps the channel it was created in; leave out the channel or pass the same one');
    const labels = jparse(row.labels, {});
    const text = `[${data.status}] ${cut(data.did.split('\n')[0], 300)}`;
    const attachments = o.attachments ?? [];
    const inbox = data.ask ? 'open' : (labels['waystone.inbox'] ? 'done' : undefined);
    const caller = { ...(o.repo ? { repo: o.repo } : {}), ...checkLabels(o.labels) };
    const same = JSON.stringify(blockData(row)) === JSON.stringify(data) && row.text === text && row.attachments === JSON.stringify(attachments)
      && labels['waystone.status'] === data.status && labels['waystone.inbox'] === inbox && Object.entries(caller).every(([k, v]) => labels[k] === v);
    if (same) return { message: messageOf(ctx, row), cursor: ctx.cursor, replayed: true };
    const blocks = [{ schema: 'waystone-handoff', version: 1, data }, ...(o.extraBlocks ?? [])];
    ctx.store.run('UPDATE messages SET text = ?, blocks = ?, attachments = ?, revision = revision + 1 WHERE id = ?', text, JSON.stringify(blocks), JSON.stringify(attachments), row.id);
    emit(ctx, 'message.edited', { row: messageRow(ctx.store, row.id) });
    const set = { ...caller, 'waystone.status': data.status, ...(inbox ? { 'waystone.inbox': inbox } : {}) };
    const unset = inbox === 'open' && labels['waystone.choice'] ? ['waystone.choice'] : [];
    applyLabels(ctx, row.id, set, unset, { event: true });
    return { message: messageOf(ctx, messageRow(ctx.store, row.id)), cursor: ctx.cursor, updated: true };
  });
}

// Close the card for (source, ref): an answer or a note becomes one reply, then waystone.inbox=done. A card that is already
// closed changes nothing (replayed: true). An unknown key is message_not_found.
export function closeSourceCard(ctx, { source, sourceRef, answer, note }) {
  const key = sourceKey(ctx, source, sourceRef);
  if (answer !== undefined && note !== undefined) usage('give --answer or --note, not both');
  const text = answer !== undefined ? checkText(answer, { required: true }) : note !== undefined ? checkText(note, { required: true }) : null;
  return write(ctx, () => {
    const row = cardByKey(ctx, key);
    if (!row) fail('message_not_found', `no card from source ${source} with ref ${sourceRef}`, 'write it first with waystone card --source <name> --source-ref <ref>');
    const labels = jparse(row.labels, {});
    if (labels['waystone.inbox'] !== 'open') return { message: messageOf(ctx, row), closed: true, replayed: true, cursor: ctx.cursor };
    let reply = null;
    if (text !== null) reply = messageOf(ctx, insertMessage(ctx, { channel: row.channel, text, re: row.re ?? row.id, replyTo: row.re ? row.id : null }));
    const choice = answer !== undefined ? blockData(row)?.ask?.options?.find((x) => x.label === text)?.label : undefined;
    applyLabels(ctx, row.id, { 'waystone.inbox': 'done', ...(choice ? { 'waystone.choice': choice } : {}) }, [], { event: true });
    return { message: messageOf(ctx, messageRow(ctx.store, row.id)), ...(reply ? { reply } : {}), closed: true, cursor: ctx.cursor };
  });
}
