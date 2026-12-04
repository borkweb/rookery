// proof.mjs — proof items (R-PROOF-1 to R-PROOF-11): a request's items checked, normalized to waystone-proof@1 and
// marked verified by the server only. Used by complete (R-TASK-6) and by cards (R-CARD-1).
import { fail, usage } from './errors.mjs';
import { mayReadFile } from './api/files.mjs';

const KINDS = new Set(['command', 'file', 'url', 'note']);
const FILE_KINDS = new Set(['diff', 'screenshot', 'log', 'report']);
const FILE_ID_RE = /^file_[0-9a-f]{64}$/;
// The most proof items of one request: a card's limit (R-CARD-2), applied to complete too (see the README,
// "Resource bounds").
export const MAX_PROOF_ITEMS = 20;
export const MAX_ATTACHMENTS = 10;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Cuts a string to n code points; a cut string ends with … in place of its last kept code point (R-PROOF-8).
export function cut(s, n) {
  const cps = [...s];
  return cps.length <= n ? s : `${cps.slice(0, n - 1).join('')}…`;
}
const lastChars = (s, n) => { const cps = [...s]; return cps.length <= n ? s : cps.slice(-n).join(''); };

// Step 7: the list itself. Each item is checked later, in the order of its operation.
export function checkProofList(proof, { required }) {
  if (proof === undefined || proof === null) {
    if (required) usage('proof is required', 'send proof as a list of items, such as [{"kind": "url", "url": "https://..."}]');
    return [];
  }
  if (!Array.isArray(proof)) usage('proof must be a list of items');
  if (proof.length > MAX_PROOF_ITEMS) usage(`${proof.length} proof items`, `at most ${MAX_PROOF_ITEMS} proof items`);
  return proof;
}

// The file IDs that items name (fileId and outputFileId), for the read check of R-FILE-4.
const fileIdsOf = (items) => items.filter(isObject).flatMap((i) => [i.kind === 'file' ? i.fileId : undefined, i.kind === 'command' ? i.outputFileId : undefined])
  .filter((x) => typeof x === 'string' && FILE_ID_RE.test(x));

export function checkFilesReadable(ctx, items) {
  for (const id of fileIdsOf(items)) {
    if (!mayReadFile(ctx.store, ctx.person, id.slice(5)) || !ctx.store.get('SELECT 1 FROM files WHERE sha256 = ?', id.slice(5))) {
      fail('proof_missing_file', 'no file you can read has this ID', 'upload the file first with PUT /files/{sha256}');
    }
  }
}

function attachmentOf(ctx, id) {
  const sha = id.slice(5);
  const f = ctx.store.get('SELECT size FROM files WHERE sha256 = ?', sha);
  const mine = ctx.store.get('SELECT name, type FROM file_uploads WHERE sha256 = ? AND person = ?', sha, ctx.person);
  return { id, name: mine?.name ?? 'file', type: mine?.type ?? 'application/octet-stream', size: Number(f.size), sha256: sha };
}

const bad = (i, why) => fail('invalid_block', `proof item ${i}: ${why}`, 'see proof-item.schema.json');

// R-PROOF-2 to R-PROOF-8, R-PROOF-11: one item normalized. `machine` is the Waystone-Machine header when the proof
// policy has the client origin (R-PROOF-6), else null. Returns { item, files, clientVerified }.
function normalize(ctx, raw, i, machine) {
  if (!isObject(raw) || !KINDS.has(raw.kind)) bad(i, 'an item is an object whose kind is command, file, url or note');
  const str = (k) => {
    if (raw[k] === undefined || raw[k] === null) return undefined;
    if (typeof raw[k] !== 'string') bad(i, `${k} must be a string`);
    return raw[k];
  };
  const summaryIn = str('summary');
  if (raw.verified !== undefined && typeof raw.verified !== 'boolean') bad(i, 'verified must be true or false');
  const item = { kind: raw.kind };
  const files = [];
  let clientVerified = false;
  let summary = summaryIn ?? '';
  if (raw.kind === 'command') {
    const command = str('command');
    if (command === undefined || !Number.isInteger(raw.exitCode)) bad(i, 'a command item needs command and an integer exitCode');
    item.command = command;
    item.exitCode = raw.exitCode;
    const output = str('output');
    if (output !== undefined) item.output = lastChars(output, 4000);
    if (raw.outputFileId !== undefined) {
      if (typeof raw.outputFileId !== 'string' || !FILE_ID_RE.test(raw.outputFileId)) bad(i, 'outputFileId must be file_<sha256>');
      item.outputFile = attachmentOf(ctx, raw.outputFileId);
      files.push(item.outputFile);
    }
    if (!summary) summary = `reported ${cut(command, 120)}, exit ${raw.exitCode}`;
    clientVerified = raw.verified === true && machine !== null;
    item.verified = clientVerified;
  } else if (raw.kind === 'file') {
    if (typeof raw.fileId !== 'string' || !FILE_ID_RE.test(raw.fileId)) bad(i, 'a file item needs fileId (file_<sha256>)');
    if (raw.fileKind !== undefined && !FILE_KINDS.has(raw.fileKind)) bad(i, 'fileKind is diff, screenshot, log or report');
    item.file = attachmentOf(ctx, raw.fileId);
    files.push(item.file);
    if (!summary) summary = `${raw.fileKind ?? 'file'}: ${item.file.name}`;
    item.verified = true;
  } else if (raw.kind === 'url') {
    const url = str('url');
    let ok = false;
    try { ok = url !== undefined && ['http:', 'https:'].includes(new URL(url).protocol); } catch { ok = false; }
    if (!ok) bad(i, 'a url item needs an http or https url');
    item.url = url;
    if (!summary) summary = `url: ${cut(url, 120)}`;
    item.verified = false;
  } else {
    item.verified = false;
  }
  if (!summary) bad(i, 'a note needs a summary');
  return { item: { kind: item.kind, summary: cut(summary, 500), ...item }, files, clientVerified };
}

// The items of complete or a card, after the claim: proof_missing_file, invalid_block (complete's order) or
// invalid_block, proof_missing_file (a card's order), then proof_required, proof_failed and, for complete,
// proof_unverified. Returns { items, files, origin } where origin is the machine when a command item was
// client-verified (R-PROOF-6).
export function prepareProof(ctx, raw, { order, done, requireVerified, machine }) {
  const run = () => raw.map((x, i) => normalize(ctx, x, i, machine));
  let parts;
  if (order === 'complete') {
    checkFilesReadable(ctx, raw);
    parts = run();
  } else {
    // A card checks each item's shape before its files.
    for (const [i, x] of raw.entries()) {
      if (!isObject(x) || !KINDS.has(x.kind)) bad(i, 'an item is an object whose kind is command, file, url or note');
    }
    checkFilesReadable(ctx, raw);
    parts = run();
  }
  const items = parts.map((p) => p.item);
  if (done) {
    if (!items.some((x) => x.kind !== 'note')) fail('proof_required', 'the proof has no command, file or url item', 'add a command, file or url item');
    const failed = items.find((x) => x.kind === 'command' && x.exitCode !== 0);
    if (failed) fail('proof_failed', `the command ${cut(failed.command, 120)} exited ${failed.exitCode}`, 'complete with a passing command, or fail the task');
  }
  if (requireVerified && !items.some((x) => x.kind === 'command' && x.verified && x.exitCode === 0)) {
    fail('proof_unverified', 'this task needs a command item that the client verified and that exited 0', 'run the command through a client that verifies it, with Waystone-Machine');
  }
  const files = [];
  const seen = new Set();
  for (const f of parts.flatMap((p) => p.files)) if (!seen.has(f.sha256)) { seen.add(f.sha256); files.push(f); }
  return { items, files, origin: parts.some((p) => p.clientVerified) ? machine : null };
}

// The machine whose client-verified command items count (R-PROOF-6): the header, when the policy has client.
export function machineOf(ctx, headers) {
  const raw = headers?.['waystone-machine'];
  if (raw === undefined) return null;
  const m = Array.isArray(raw) ? raw[0] : raw;
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(m)) usage(`invalid Waystone-Machine ${JSON.stringify(String(m).slice(0, 80))}`, 'a machine name matches ^[a-z0-9][a-z0-9._-]{0,63}$');
  return ctx.state.proofPolicy.origins.includes('client') ? m : null;
}
