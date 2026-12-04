// labels.mjs — message labels as rows (R-LABEL-1), so that a label condition is an index probe and a change to one
// label is a change to one row, whatever the size of the message's other labels.
//
// label_values holds each distinct (key, value) pair once, under an integer id. message_labels holds one row for each
// label of each message: (msg, key, kv), where msg is messages.seq and kv the pair's id. Its indexes:
//   message_labels_key (msg, key), unique: a message's labels, and one label of a message
//   message_labels_kv (kv, msg): the messages that carry a pair, in insertion order; this is the (key, value, message)
//                                index of a label condition, with the pair as its id
// A message's labels are read in rowid order, which is the order they were first set: a change to a label keeps its
// row and so its place, as a change to a property of a JavaScript object does. A pair that no row uses any longer is
// deleted, so a removed value does not stay in the store.
//
// Every function that writes runs inside the caller's write transaction.
import { fail } from './errors.mjs';

// Sets a property, including one named __proto__, as JSON.parse would.
export function defineLabel(obj, k, v) {
  Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true });
}

// The labels of the message with this seq, as a fresh object in their order.
export function labelsOf(store, msg) {
  const out = {};
  for (const r of store.all('SELECT l.key, v.value FROM message_labels l JOIN label_values v ON v.id = l.kv WHERE l.msg = ? ORDER BY l.rowid', msg)) defineLabel(out, r.key, r.value);
  return out;
}

// One label of a message, or undefined.
export const labelOf = (store, msg, key) => store.get('SELECT v.value FROM message_labels l JOIN label_values v ON v.id = l.kv WHERE l.msg = ? AND l.key = ?', msg, key)?.value;

export const hasLabel = (store, msg, key) => !!store.get('SELECT 1 FROM message_labels WHERE msg = ? AND key = ?', msg, key);

// The id of a pair, or undefined when no message carries it.
export const pairId = (store, key, value) => store.get('SELECT id FROM label_values WHERE key = ? AND value = ?', key, value)?.id;

function pairFor(store, key, value) {
  const id = pairId(store, key, value);
  if (id !== undefined) return id;
  return Number(store.run('INSERT INTO label_values (key, value) VALUES (?, ?)', key, value).lastInsertRowid);
}

function release(store, kv) {
  if (!store.get('SELECT 1 FROM message_labels WHERE kv = ? LIMIT 1', kv)) store.run('DELETE FROM label_values WHERE id = ?', kv);
}

// Sets one label of a message. Returns false when it already had that value.
export function setLabel(store, msg, key, value) {
  const old = store.get('SELECT rowid AS r, kv FROM message_labels WHERE msg = ? AND key = ?', msg, key);
  const kv = pairFor(store, key, value);
  if (old && Number(old.kv) === kv) return false;
  if (old) {
    store.run('UPDATE message_labels SET kv = ? WHERE rowid = ?', kv, old.r);
    release(store, old.kv);
  } else {
    store.run('INSERT INTO message_labels (msg, key, kv) VALUES (?, ?, ?)', msg, key, kv);
  }
  return true;
}

// Sets each label of an object, in its order.
export function setLabels(store, msg, labels) {
  for (const [k, v] of Object.entries(labels ?? {})) setLabel(store, msg, k, v);
}

// Removes one label of a message. Returns false when it had none.
export function unsetLabel(store, msg, key) {
  const old = store.get('SELECT rowid AS r, kv FROM message_labels WHERE msg = ? AND key = ?', msg, key);
  if (!old) return false;
  store.run('DELETE FROM message_labels WHERE rowid = ?', old.r);
  release(store, old.kv);
  return true;
}

// Makes a message's labels equal to an object: removes the labels it lacks, then sets the rest.
export function replaceLabels(store, msg, labels) {
  for (const k of Object.keys(labelsOf(store, msg))) if (!Object.hasOwn(labels, k)) unsetLabel(store, msg, k);
  setLabels(store, msg, labels);
}

// SQL that holds when the message whose seq is `col` carries a pair; its parameters are the key and the value. The
// pair's id is read once; the rest is one probe of message_labels_kv for each row.
export const labelSql = (col) => `EXISTS (SELECT 1 FROM message_labels lc WHERE lc.kv = (SELECT id FROM label_values WHERE key = ? AND value = ?) AND lc.msg = ${col})`;

// The label cap of a message (not in the contract; see "Spec questions" in README.md). R-EVT-12 stores a full copy of
// the message, its labels included, in each event, so the labels of one message bound what each event of it costs.
// All labels count against the bytes; board.* and waystone.* labels, which only the server writes, do not count against
// the 64. Only a write that sets caller labels is checked, so a change the server makes alone (a task's state, a card's
// close) never fails on the cap, and may take a message a few bytes past it.
export const MAX_LABELS = 64;
export const MAX_LABEL_BYTES = 16 * 1024;
const RESERVED_KEY = /^(board|waystone)\./;

// The caller labels of a set, and the bytes of all its labels.
function labelSize(labels) {
  let n = 0;
  let bytes = 0;
  for (const [k, v] of Object.entries(labels ?? {})) {
    bytes += Buffer.byteLength(k, 'utf8') + Buffer.byteLength(v, 'utf8');
    if (!RESERVED_KEY.test(k)) n++;
  }
  return { n, bytes };
}

// Refuses labels, the whole set a message would have after a write, past either limit, when the write grows the
// message on that limit. before: the labels the message had, so a write that does not grow a message already past a
// limit (one stored before the cap, or taken a few bytes past it by a server-set label) passes.
export function checkLabelCap(labels, before = {}) {
  const { n, bytes } = labelSize(labels);
  const had = labelSize(before);
  if (n > MAX_LABELS && n > had.n) fail('invalid_label', `the message would have ${n} caller labels`, `at most ${MAX_LABELS} caller labels for each message; board. and waystone. labels do not count`);
  if (bytes > MAX_LABEL_BYTES && bytes > had.bytes) fail('invalid_label', `the message's labels would have ${bytes} bytes`, `at most 16 KiB (${MAX_LABEL_BYTES} bytes) of label keys and values, in UTF-8, for each message; board. and waystone. labels count here`);
  return labels;
}
