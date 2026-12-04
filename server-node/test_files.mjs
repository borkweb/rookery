// test_files.mjs — PUT, GET and HEAD /files/{sha256} (R-FILE-1 to R-FILE-6) and attachments (R-FILE-4).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { after, before, describe, test } from 'node:test';
import { CONTROL, TOKENS, testServer } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });

const sha = (b) => createHash('sha256').update(b).digest('hex');
const put = (person, bytes, o = {}) => s.req('PUT', `/files/${o.sha ?? sha(bytes)}`, { person, raw: bytes, key: o.key, headers: { 'Content-Type': o.type ?? 'text/plain', ...(o.name ? { 'Waystone-File-Name': o.name } : {}) } });
const head = (person, h) => s.req('HEAD', `/files/${h}`, { person });
const get = (person, h) => s.req('GET', `/files/${h}`, { person });
const post = (person, board, body) => s.req('POST', `/boards/${board}/messages`, { person, body: { channel: 'files', ...body } });
const cursor = async () => (await s.req('GET', '/events/head', { person: 'alice' })).body.cursor;

describe('upload', () => {
  test('R-FILE-1, R-FILE-6: a file is stored under its SHA-256; HEAD is 404 before and 200 after', async () => {
    const h = sha('report body');
    assert.equal((await head('alice', h)).status, 404);
    const r = await put('alice', 'report body', { name: 'report.txt' });
    assert.equal(r.status, 201);
    assert.deepEqual(r.body, { id: `file_${h}`, sha256: h, size: 11, type: 'text/plain', name: 'report.txt', createdAt: '2030-01-01T00:00:00.000Z', created: true });
    assert.equal((await head('alice', h)).status, 200);
    const g = await get('alice', h);
    assert.deepEqual([g.status, g.headers.get('content-type'), g.text], [200, 'application/octet-stream', 'report body']);
  });

  test('R-FILE-3: created is per person, and every field of the answer is this person\'s own', async () => {
    const h = sha('per person');
    const a = await put('alice', 'per person', { name: 'report.txt' });
    const a2 = await put('alice', 'per person', { name: 'other.txt', type: 'text/x-other' });
    assert.deepEqual([a.status, a.body.created, a2.status, a2.body.created], [201, true, 200, false]);
    assert.deepEqual(a2.body, { ...a.body, created: false });
    await s.req('POST', '/test/clock/advance', { token: CONTROL, body: { ms: 3600000 } });
    const b = await put('bob', 'per person', { name: encodeURIComponent('bob copy é.md'), type: 'text/markdown' });
    assert.deepEqual(b.body, { id: `file_${h}`, sha256: h, size: 10, type: 'text/markdown', name: 'bob copy é.md', createdAt: '2030-01-01T01:00:00.000Z', created: true });
    assert.equal(b.status, 201);
    assert.equal((await head('carol', h)).status, 404);
  });

  test('R-FILE-2: bytes that do not hash to the path are 422 file_hash_mismatch, and nothing is stored', async () => {
    const r = await put('alice', 'abc', { sha: sha('abd') });
    assert.deepEqual([r.status, r.body.reason], [422, 'file_hash_mismatch']);
    assert.equal((await head('alice', sha('abd'))).status, 404);
    assert.equal((await head('alice', sha('abc'))).status, 404);
  });

  test('R-FILE-2: a body over 26,214,400 bytes is 413 proof_too_large, and HEAD then returns 404', async () => {
    const big = Buffer.alloc(26214401, 0x61);
    const h = sha(big);
    const r = await s.req('PUT', `/files/${h}`, { person: 'alice', raw: big, headers: { 'Content-Type': 'application/octet-stream' } });
    assert.deepEqual([r.status, r.body.reason], [413, 'proof_too_large']);
    assert.equal((await head('alice', h)).status, 404);
    // Exactly the limit is stored, above the 16 MiB limit of a JSON body.
    const max = Buffer.alloc(26214400, 0x62);
    const ok = await s.req('PUT', `/files/${sha(max)}`, { person: 'alice', raw: max, headers: { 'Content-Type': 'application/octet-stream' } });
    assert.deepEqual([ok.status, ok.body.size], [201, 26214400]);
  });

  test('R-FILE-2: a body streamed past the limit with no Content-Length is refused too', async () => {
    const res = await new Promise((resolve, reject) => {
      const req = request(`${s.url}/files/${'0'.repeat(64)}`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKENS.alice}`, 'Waystone-Contract': '0.3.0', 'Transfer-Encoding': 'chunked' } }, (r) => {
        let text = '';
        r.on('data', (d) => { text += d; });
        r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(text) }));
      });
      req.on('error', reject);
      const chunk = Buffer.alloc(1 << 20, 0x63);
      let sent = 0;
      const pump = () => {
        while (sent < 27) { sent++; if (!req.write(chunk)) return req.once('drain', pump); }
        req.end();
      };
      pump();
    });
    assert.deepEqual([res.status, res.body.reason], [413, 'proof_too_large']);
  });

  test('R-IDEM-3: an upload ignores Idempotency-Key: two uploads with one key store two files', async () => {
    const a = await put('alice', 'key one', { key: 'same' });
    const b = await put('alice', 'key two', { key: 'same' });
    assert.deepEqual([a.status, b.status, a.body.sha256 === b.body.sha256], [201, 201, false]);
  });

  test('a path that is not a lower-case SHA-256 is usage', async () => {
    assert.equal((await s.req('PUT', `/files/${'A'.repeat(64)}`, { person: 'alice', raw: 'x' })).body.reason, 'usage');
    assert.equal((await get('alice', 'abc')).body.reason, 'usage');
  });
});

describe('attachments and reads', () => {
  test('R-FILE-4: size and sha256 come from the file; name and type from the request, else this person\'s upload, else the defaults', async () => {
    const bytes = 'attach me';
    const h = sha(bytes);
    await put('alice', bytes, { name: 'a.txt' });
    await put('bob', bytes, { name: 'b.md', type: 'text/markdown' });
    const own = await post('bob', 'alpha', { text: 'x', attachments: [{ id: `file_${h}` }] });
    assert.deepEqual(own.body.message.attachments, [{ id: `file_${h}`, name: 'b.md', type: 'text/markdown', size: 9, sha256: h }]);
    const named = await post('bob', 'alpha', { text: 'x', attachments: [{ id: `file_${h}`, name: 'given.bin', type: 'application/x-given' }] });
    assert.deepEqual(named.body.message.attachments[0], { id: `file_${h}`, name: 'given.bin', type: 'application/x-given', size: 9, sha256: h });
    // dave never uploaded it, but reads alpha where it is attached: the defaults, never alice's or bob's name.
    const dave = await post('dave', 'alpha', { attachments: [{ id: `file_${h}` }] });
    assert.deepEqual(dave.body.message.attachments[0], { id: `file_${h}`, name: 'file', type: 'application/octet-stream', size: 9, sha256: h });
    assert.equal(dave.body.message.text, '');
  });

  test('R-FILE-4: 10 attachments pass, 11 are usage, an ID never uploaded is proof_missing_file', async () => {
    const h = sha('ten');
    await put('alice', 'ten');
    const ten = await post('alice', 'alpha', { text: 'x', attachments: Array.from({ length: 10 }, () => ({ id: `file_${h}` })) });
    assert.equal(ten.status, 201);
    const eleven = await post('alice', 'alpha', { text: 'x', attachments: Array.from({ length: 11 }, () => ({ id: `file_${h}` })) });
    assert.deepEqual([eleven.status, eleven.body.reason], [400, 'usage']);
    const none = await post('alice', 'alpha', { text: 'x', attachments: [{ id: `file_${'9'.repeat(64)}` }] });
    assert.deepEqual([none.status, none.body.reason], [422, 'proof_missing_file']);
  });

  test('R-FILE-4, R-FILE-5: carol, who cannot read alpha and never uploaded it, cannot attach or fetch alice\'s file; bob, who reads alpha, can fetch it', async () => {
    const bytes = 'alpha only';
    const h = sha(bytes);
    await put('alice', bytes, { name: 'secret.txt' });
    const c0 = await cursor();
    const before = await post('carol', 'beta', { text: 'x', attachments: [{ id: `file_${h}` }] });
    assert.equal((await post('alice', 'alpha', { text: 'here', attachments: [{ id: `file_${h}` }] })).status, 201);
    const c1 = await cursor();
    const taken = await post('carol', 'beta', { text: 'x', attachments: [{ id: `file_${h}` }] });
    const unknown = await post('carol', 'beta', { text: 'x', attachments: [{ id: `file_${'8'.repeat(64)}` }] });
    assert.deepEqual([taken.status, taken.body], [422, unknown.body]);
    assert.deepEqual(before.body, unknown.body);
    assert.equal(await cursor(), c1);
    assert.notEqual(c0, c1);
    const g = await get('carol', h);
    const missing = await get('carol', '8'.repeat(64));
    assert.deepEqual([g.status, g.body.reason], [404, 'route_not_found']);
    assert.equal(g.body.message.replace(h, '<sha>'), missing.body.message.replace('8'.repeat(64), '<sha>'));
    assert.equal((await head('carol', h)).status, 404);
    const b = await get('bob', h);
    assert.deepEqual([b.status, b.text], [200, bytes]);
    assert.equal((await head('bob', h)).status, 200);
  });

  test('R-FILE-5: an upload by one person never makes the file readable by another', async () => {
    const h = sha('mine alone');
    await put('alice', 'mine alone');
    assert.deepEqual([(await head('bob', h)).status, (await get('bob', h)).status, (await head('dave', h)).status], [404, 404, 404]);
  });

  test('R-FILE-5, R-MSG-8: a reference grants read only while its message holds it: a delete ends it', async () => {
    const h = sha('until deleted');
    await put('alice', 'until deleted');
    const m = await post('alice', 'alpha', { text: 'x', attachments: [{ id: `file_${h}` }] });
    assert.equal((await head('bob', h)).status, 200);
    const d = await s.req('DELETE', `/boards/alpha/messages/${m.body.message.id}`, { person: 'alice' });
    assert.equal(d.status, 200);
    assert.deepEqual(d.body.message.attachments, []);
    assert.equal((await head('bob', h)).status, 404);
    assert.equal((await head('alice', h)).status, 200);
  });
});
