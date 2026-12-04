// files.mjs — PUT, GET and HEAD /files/{sha256} (R-FILE-1 to R-FILE-6), and the attachment check of R-FILE-4.
//
// Who may read a file (R-FILE-5): a person who uploaded it, or one who reads a board that holds a message attaching it.
// A reference counts only while its message is on that board and not deleted, so the check joins messages: a delete
// empties the attachments and ends the grant, and a move (B4) carries it to the new board. A person who may not read a
// file gets the same answer as for a file the server does not hold, so no answer shows whether a file exists. A
// reference from a reply hidden from the person does not count (R-SHARE-15 (7)).
import { createHash } from 'node:crypto';
import { ApiError, fail, usage } from '../errors.mjs';
import { iso } from '../clock.mjs';
import { notHiddenSql } from '../model.mjs';

export const MAX_FILE_BYTES = 26214400;
const SHA_RE = /^[0-9a-f]{64}$/;
const codePoints = (s) => { let n = 0; for (const _ of s) n++; return n; };

export function mayReadFile(store, person, sha) {
  if (store.get('SELECT 1 FROM file_uploads WHERE sha256 = ? AND person = ?', sha, person)) return true;
  return !!store.get(
    `SELECT 1 FROM file_refs r JOIN messages m ON m.id = r.message_id
     WHERE r.sha256 = ? AND m.deleted = 0
       AND EXISTS (SELECT 1 FROM grants g WHERE g.board = m.board AND g.perm = 'read' AND (g.person = ? OR g.person = '*'))
       AND ${notHiddenSql('m.id')}
     LIMIT 1`,
    sha, person, person ?? '', person ?? '',
  );
}

// R-FILE-4: each attachment names a file the person may read now; size and sha256 come from the stored file, and name
// and type from the request, else from this person's own upload, else the defaults. Never from another person's upload.
export function resolveAttachments(ctx, atts) {
  return atts.map((a) => {
    const sha = a.id.slice(5);
    const file = mayReadFile(ctx.store, ctx.person, sha) ? ctx.store.get('SELECT size FROM files WHERE sha256 = ?', sha) : null;
    if (!file) fail('proof_missing_file', 'no file you can read has this ID', 'upload the file first with PUT /files/{sha256}');
    const mine = ctx.store.get('SELECT name, type FROM file_uploads WHERE sha256 = ? AND person = ?', sha, ctx.person);
    return { id: a.id, name: a.name ?? mine?.name ?? 'file', type: a.type ?? mine?.type ?? 'application/octet-stream', size: Number(file.size), sha256: sha };
  });
}

// Records the references of a new message, so that readers of its board may read its files (R-FILE-5).
export function addFileRefs(ctx, messageId, attachments) {
  for (const a of attachments) ctx.store.run('INSERT OR IGNORE INTO file_refs (sha256, message_id) VALUES (?, ?)', a.sha256, messageId);
}

export const dropFileRefs = (ctx, messageId) => ctx.store.run('DELETE FROM file_refs WHERE message_id = ?', messageId);

function checkSha(raw) {
  if (!SHA_RE.test(raw)) usage(`invalid file hash ${JSON.stringify(raw.slice(0, 80))}`, 'the path holds the lower-case hex SHA-256 of the bytes');
  return raw;
}

// The answer to a file the person may not read, the same as for an unknown path (R-FILE-5).
const hidden = (method, sha) => new ApiError('route_not_found', `no route ${method} /files/${sha}`, 'check the path');

function fileHeader(value, what, fallback) {
  if (value === undefined) return fallback;
  if (Array.isArray(value)) value = value[0];
  if (value === '') usage(`${what} is empty`);
  if (codePoints(value) > 255) usage(`${what} is over 255 characters`);
  return value;
}

export const routes = [
  {
    name: 'uploadFile',
    method: 'PUT',
    path: /^\/files\/(?<sha>[^/]+)$/,
    body: 'raw',
    // The body limit of this route, and its refusal (R-FILE-2), in place of the JSON limit and request_too_large.
    bodyLimit: MAX_FILE_BYTES,
    tooLarge: (size) => new ApiError('proof_too_large', size === null ? `the file is over ${MAX_FILE_BYTES} bytes` : `the file is ${size} bytes`, `upload at most ${MAX_FILE_BYTES} bytes (25 MB)`),
    // No Idempotency-Key: the hash makes an upload idempotent (R-IDEM-3).
    write: true,
    args(ctx, input) {
      const sha = checkSha(input.params.sha);
      let name = input.headers?.['waystone-file-name'];
      if (name !== undefined) {
        try { name = decodeURIComponent(Array.isArray(name) ? name[0] : name); } catch { usage('Waystone-File-Name is not percent-encoded UTF-8'); }
      }
      return {
        sha,
        bytes: input.body,
        name: fileHeader(name, 'Waystone-File-Name', 'file'),
        type: fileHeader(input.headers?.['content-type'], 'Content-Type', 'application/octet-stream'),
      };
    },
    run(ctx, a) {
      if (createHash('sha256').update(a.bytes).digest('hex') !== a.sha) fail('file_hash_mismatch', 'the bytes do not hash to the SHA-256 in the path', 'send the bytes under their own SHA-256; nothing was stored');
      ctx.store.run('INSERT OR IGNORE INTO files (sha256, size, bytes, created_at) VALUES (?, ?, ?, ?)', a.sha, a.bytes.length, a.bytes, ctx.now);
      // R-FILE-3: the answer is this person's own: created, createdAt, name and type.
      let mine = ctx.store.get('SELECT * FROM file_uploads WHERE sha256 = ? AND person = ?', a.sha, ctx.person);
      const created = !mine;
      if (created) {
        ctx.store.run('INSERT INTO file_uploads (sha256, person, name, type, created_at) VALUES (?, ?, ?, ?, ?)', a.sha, ctx.person, a.name, a.type, ctx.now);
        mine = ctx.store.get('SELECT * FROM file_uploads WHERE sha256 = ? AND person = ?', a.sha, ctx.person);
      }
      const size = Number(ctx.store.get('SELECT size FROM files WHERE sha256 = ?', a.sha).size);
      return { status: created ? 201 : 200, body: { id: `file_${a.sha}`, sha256: a.sha, size, type: mine.type, name: mine.name, createdAt: iso(Number(mine.created_at)), created } };
    },
  },
  {
    name: 'downloadFile',
    method: 'GET',
    path: /^\/files\/(?<sha>[^/]+)$/,
    args: (ctx, input) => ({ sha: checkSha(input.params.sha) }),
    run(ctx, a) {
      return ctx.store.read(() => {
        const row = mayReadFile(ctx.store, ctx.person, a.sha) ? ctx.store.get('SELECT bytes FROM files WHERE sha256 = ?', a.sha) : null;
        if (!row) throw hidden('GET', a.sha);
        return { status: 200, raw: Buffer.from(row.bytes), headers: { 'Content-Type': 'application/octet-stream' } };
      });
    },
  },
  {
    name: 'fileExists',
    method: 'HEAD',
    path: /^\/files\/(?<sha>[^/]+)$/,
    args: (ctx, input) => ({ sha: checkSha(input.params.sha) }),
    run(ctx, a) {
      const held = mayReadFile(ctx.store, ctx.person, a.sha) && ctx.store.get('SELECT 1 FROM files WHERE sha256 = ?', a.sha);
      if (!held) throw hidden('HEAD', a.sha);
      return { status: 200, raw: Buffer.alloc(0), headers: {} };
    },
  },
];
