// test_cards.mjs — cards (R-CARD-1 to R-CARD-6), source cards (R-SOURCE-1 to R-SOURCE-7), the inbox and resolve
// (R-INBOX-1 to R-INBOX-9), and R-PREC-2's card order.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { testServer } from './testkit.mjs';

let s;
before(async () => { s = await testServer(); });
after(async () => { await s.close(); });

// A done card needs proof (R-PROOF-1), so the default card is in-progress.
const card = (body, o = {}) => s.req('POST', `/boards/${o.board ?? 'alpha'}/cards`, { person: o.person ?? 'alice', agent: o.agent, key: o.key, body: { status: 'in-progress', asked: 'a', did: 'd', channel: 'c/x', ...body } });
const ask = (extra = {}) => ({ status: 'needs-decision', question: 'which?', options: [{ label: 'A' }, { label: 'B' }], recommendation: 'A', ...extra });
const resolve = (id, body, o = {}) => s.req('POST', `/boards/${o.board ?? 'alpha'}/messages/${id}/resolve`, { person: o.person ?? 'alice', agent: o.agent, body });
const close = (body, o = {}) => s.req('POST', '/boards/alpha/cards/close', { person: o.person ?? 'alice', agent: o.agent ?? 'source:tracker', body: { source: 'tracker', sourceRef: 'T-1', ...body } });
const inbox = (q = '', person = 'alice') => s.req('GET', `/inbox${q}`, { person });
const read = (id, person = 'alice') => s.req('GET', `/boards/alpha/messages/${id}`, { person });
const head = async () => (await s.req('GET', '/events/head', { person: 'alice' })).body.cursor;
const types = async (h) => (await s.req('GET', `/events?boards=alpha&after=${h}`, { person: 'alice' })).body.events.map((e) => e.type);
const reason = (r) => [r.status, r.body?.reason];
const SRC = { source: 'tracker', sourceRef: 'T-1' };
const AS_SOURCE = { agent: 'source:tracker' };

describe('cards (R-CARD)', () => {
  before(() => s.reset());
  test('R-CARD-1: labels, text and one block', async () => {
    const r = await card({ ...ask(), did: 'd\nmore', repo: 'demo', channel: undefined });
    assert.equal(r.status, 201);
    const m = r.body.message;
    assert.deepEqual([m.text, m.blocks.length, m.blocks[0].schema, m.channel], ['[needs-decision] d', 1, 'waystone-handoff', 'cards/demo']);
    assert.deepEqual(m.labels, { 'waystone.card': 'handoff', 'waystone.status': 'needs-decision', 'waystone.inbox': 'open', repo: 'demo' });
    const long = await card({ status: 'done', did: 'x'.repeat(400), proof: [{ kind: 'url', url: 'https://example.test/ci' }] });
    assert.equal(long.body.message.text, `[done] ${'x'.repeat(299)}…`);
  });

  test('R-CARD-2: each bad card is 422 invalid_card', async () => {
    const cases = [
      { asked: undefined }, { did: undefined }, { asked: 'x'.repeat(2001) }, { did: 'x'.repeat(4001) }, { next: 'x'.repeat(2001) },
      { status: 'nope' }, { ...ask(), kind: 'other' }, { proof: Array.from({ length: 21 }, () => ({ kind: 'note', summary: 'n' })) },
      { status: 'blocked' }, { status: 'needs-decision' }, { options: [{ label: 'A' }] }, { recommendation: 'A', question: '' },
      { ...ask(), options: [{ label: '' }] }, { ...ask(), options: [{ label: 'A' }, { label: 'A' }] }, { ...ask(), recommendation: 'C' },
    ];
    for (const c of cases) assert.deepEqual(reason(await card(c)), [422, 'invalid_card'], JSON.stringify(c).slice(0, 80));
  });

  test('R-CARD-3, R-CARD-4: no channel and no repo is 400 no_repo; caller labels follow R-LABEL-2', async () => {
    assert.deepEqual(reason(await card({ channel: undefined })), [400, 'no_repo']);
    assert.deepEqual(reason(await card({ labels: { 'waystone.source': 'tracker' } })), [400, 'reserved_label']);
  });

  test('R-CARD-6, R-INBOX-2: for sets waystone.for; the item is that person\'s', async () => {
    const r = await card({ ...ask(), for: 'bob' });
    assert.equal(r.body.message.labels['waystone.for'], 'bob');
    assert.equal((await inbox('', 'bob')).body.items.some((i) => i.id.endsWith(r.body.message.id)), true);
    assert.equal((await inbox('', 'alice')).body.items.some((i) => i.id.endsWith(r.body.message.id)), false);
  });

  test('R-CARD-7: a card makes its links in its own step; a bad target, or more than 100 links, refuses the whole card', async () => {
    const target = (await s.req('POST', '/boards/beta/messages', { person: 'alice', body: { channel: 'c7', text: 't' } })).body.message.id;
    const h = await head();
    const r = await card({ channel: 'c7/ok', links: [`beta:${target}`, `test:beta:${target}`] });
    assert.equal(r.status, 201);
    const links = (await read(r.body.message.id)).body.links;
    assert.deepEqual(links.map((l) => [l.to, l.by, l.target.stub]), [[`test:beta:${target}`, 'alice', false]], 'the same target twice is one link (R-LINK-1)');
    assert.deepEqual(await types(h), ['message.posted', 'link.added']);
    const h2 = await head();
    assert.deepEqual(reason(await card({ channel: 'c7/bad', links: [`beta:${target}`, 'beta:msg_000000000missing00'] })), [404, 'message_not_found']);
    assert.deepEqual(reason(await card({ channel: 'c7/bad', links: Array.from({ length: 101 }, () => `beta:${target}`) })), [400, 'usage']);
    assert.equal(await head(), h2, 'a refused card writes nothing');
    assert.equal((await card({ channel: 'c7/cap', links: Array.from({ length: 100 }, () => `beta:${target}`) })).status, 201, '100 links pass');
  });

  test('R-EVT-9, R-CARD-7: a card\'s cursor is its last event, link.added included, and so is its key replay\'s', async () => {
    const t = async () => (await s.req('POST', '/boards/beta/messages', { person: 'alice', body: { channel: 'c7', text: 't' } })).body.message.id;
    const [x, y] = [await t(), await t()];
    const r = await card({ channel: 'c7/cursor', links: [`beta:${x}`, `beta:${y}`] }, { key: 'c7-cursor' });
    assert.equal(r.status, 201);
    assert.equal(r.body.cursor, await head(), 'the cursor of the second link.added');
    const again = await card({ channel: 'c7/cursor', links: [`beta:${x}`, `beta:${y}`] }, { key: 'c7-cursor' });
    assert.deepEqual([again.status, again.body.replayed, again.body.cursor], [200, true, r.body.cursor]);
  });

  test('R-SOURCE-2, R-CARD-7, R-EVT-1: a source card\'s links are its content: a new link is a change, and the same links again are a replay that emits nothing', async () => {
    const target = (await s.req('POST', '/boards/beta/messages', { person: 'alice', body: { channel: 'c7', text: 't' } })).body.message.id;
    const body = { ...SRC, sourceRef: 'L-1', channel: 'c7/src' };
    assert.equal((await card(body, AS_SOURCE)).status, 201);
    const h = await head();
    const linked = await card({ ...body, links: [`beta:${target}`] }, AS_SOURCE);
    assert.deepEqual([linked.status, linked.body.replayed, linked.body.cursor], [200, undefined, await head()]);
    assert.deepEqual(await types(h), ['link.added'], 'the same content with a new link: its link.added, no message.edited');
    const h2 = await head();
    const same = await card({ ...body, links: [`beta:${target}`] }, AS_SOURCE);
    assert.deepEqual([same.status, same.body.replayed, same.body.cursor], [200, true, h2]);
    assert.equal(await head(), h2, 'a replay emits nothing');
  });

  test('R-IDEM-2, R-SOURCE-2: a key replay of a source card update, with new links or without, and of a same-content write, is 200 replayed with that write\'s cursor', async () => {
    const target = (await s.req('POST', '/boards/beta/messages', { person: 'alice', body: { channel: 'c7', text: 't' } })).body.message.id;
    const body = { ...SRC, sourceRef: 'K-1', channel: 'c7/key' };
    assert.equal((await card(body, { ...AS_SOURCE, key: 'k-create' })).status, 201);
    const writes = [
      ['k-links', { ...body, did: 'd2', links: [`beta:${target}`] }],
      ['k-edit', { ...body, did: 'd3' }],
      ['k-same', { ...body, did: 'd3' }],
    ];
    for (const [key, b] of writes) {
      const first = await card(b, { ...AS_SOURCE, key });
      assert.equal(first.status, 200, key);
      const h = await head();
      const again = await card(b, { ...AS_SOURCE, key });
      assert.deepEqual([again.status, again.body.replayed, again.body.cursor], [200, true, first.body.cursor], key);
      assert.equal(await head(), h, `${key}: the replay emits nothing`);
    }
  });

  test('R-PREC-2: a card checks invalid_block, proof_missing_file, proof_required, proof_failed, then message_exists', async () => {
    const missing = `file_${'0'.repeat(64)}`;
    assert.deepEqual(reason(await card({ proof: [{ kind: 'file', fileId: missing }, { kind: 'video' }] })), [422, 'invalid_block']);
    assert.deepEqual(reason(await card({ proof: [{ kind: 'file', fileId: missing }] })), [422, 'proof_missing_file']);
    assert.deepEqual(reason(await card({ status: 'done', proof: [{ kind: 'note', summary: 'n' }] })), [422, 'proof_required']);
    assert.equal((await card({ status: 'in-progress', proof: [{ kind: 'note', summary: 'n' }] })).status, 201, 'a note alone is fine on an open card');
    const taken = (await card({ status: 'in-progress' })).body.message.id;
    assert.deepEqual(reason(await card({ id: taken, status: 'done', proof: [{ kind: 'command', command: 'x', exitCode: 1 }] })), [422, 'proof_failed']);
    assert.deepEqual(reason(await card({ id: taken, status: 'in-progress' })), [409, 'message_exists']);
  });
});

describe('source cards (R-SOURCE)', () => {
  before(() => s.reset());
  test('R-SOURCE-1: the reserved labels; grammar and pairing; one key for each board', async () => {
    const r = await card({ ...SRC, status: 'in-progress' }, AS_SOURCE);
    assert.equal(r.status, 201);
    assert.deepEqual([r.body.message.labels['waystone.source'], r.body.message.labels['waystone.source-ref'], r.body.message.by], ['tracker', 'T-1', 'alice/source:tracker']);
    assert.deepEqual(reason(await card({ source: 'Tracker', sourceRef: 'T-1' }, AS_SOURCE)), [400, 'invalid_label']);
    assert.deepEqual(reason(await card({ source: 'tracker' }, AS_SOURCE)), [400, 'usage']);
    const beta = await card({ ...SRC, status: 'in-progress' }, { ...AS_SOURCE, board: 'beta' });
    assert.equal(beta.status, 201);
    assert.notEqual(beta.body.message.id, r.body.message.id);
    const post = await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'p', text: 'x', labels: { 'waystone.source-ref': 'T-1' } } });
    assert.deepEqual(reason(post), [400, 'reserved_label']);
  });

  test('R-SOURCE-2: the same content changes nothing; new content updates in place with one message.edited', async () => {
    const first = (await card({ ...SRC, sourceRef: 'T-2', status: 'in-progress' }, AS_SOURCE)).body.message;
    const h = await head();
    const same = await card({ ...SRC, sourceRef: 'T-2', status: 'in-progress' }, AS_SOURCE);
    assert.deepEqual([same.status, same.body.replayed, same.body.message.id, await head()], [200, true, first.id, h]);
    const up = await card({ ...SRC, sourceRef: 'T-2', ...ask({ status: 'blocked' }), channel: 'other/place' }, AS_SOURCE);
    const m = up.body.message;
    assert.deepEqual([up.status, m.id, m.revision, m.labels['waystone.status'], m.labels['waystone.inbox'], m.channel], [200, first.id, 2, 'blocked', 'open', 'c/x']);
    assert.deepEqual(await types(h), ['message.edited']);
    assert.deepEqual(reason(await card({ ...SRC, sourceRef: 'T-2', status: 'done' }, { person: 'bob', agent: 'source:tracker' })), [403, 'message_not_owned']);
    await s.req('DELETE', `/boards/alpha/messages/${first.id}`, { person: 'alice', agent: 'source:tracker' });
    assert.deepEqual(reason(await card({ ...SRC, sourceRef: 'T-2', status: 'done' }, AS_SOURCE)), [409, 'message_deleted']);
  });

  test('R-SOURCE-2, R-CARD-1: an update sets waystone.inbox from the new content: open with an ask, else absent, even on a closed card', async () => {
    const asked = (await card({ ...SRC, sourceRef: 'T-2b', ...ask() }, AS_SOURCE)).body.message;
    assert.equal(asked.labels['waystone.inbox'], 'open');
    assert.equal((await close({ sourceRef: 'T-2b' })).status, 200);
    const up = await card({ ...SRC, sourceRef: 'T-2b', status: 'in-progress' }, AS_SOURCE);
    const fresh = await card({ ...SRC, sourceRef: 'T-2c', status: 'in-progress' }, AS_SOURCE);
    assert.deepEqual([up.status, Object.hasOwn(up.body.message.labels, 'waystone.inbox')], [200, false], JSON.stringify(up.body.message.labels));
    assert.equal(Object.hasOwn(fresh.body.message.labels, 'waystone.inbox'), false, 'a new card with the same content has none');
    const again = await card({ ...SRC, sourceRef: 'T-2b', ...ask() }, AS_SOURCE);
    assert.equal(again.body.message.labels['waystone.inbox'], 'open');
    assert.equal((await inbox()).body.items.some((i) => i.id.endsWith(asked.id)), true);
  });

  test('R-SOURCE-2, R-PROOF-9: an update with file proof attaches the file, as a new card does, and the board reads it', async () => {
    const bytes = Buffer.from('source card report');
    const sha = createHash('sha256').update(bytes).digest('hex');
    await s.req('PUT', `/files/${sha}`, { person: 'alice', raw: bytes, headers: { 'Content-Type': 'text/plain', 'Waystone-File-Name': 'r.txt' } });
    assert.equal((await s.req('GET', `/files/${sha}`, { person: 'bob' })).status, 404, 'only the uploader reads it before a card attaches it');
    const first = (await card({ ...SRC, sourceRef: 'T-2d', status: 'in-progress' }, AS_SOURCE)).body.message;
    assert.deepEqual(first.attachments, []);
    const proof = [{ kind: 'file', fileId: `file_${sha}` }];
    const up = await card({ ...SRC, sourceRef: 'T-2d', status: 'done', proof }, AS_SOURCE);
    const fresh = await card({ ...SRC, sourceRef: 'T-2e', status: 'done', proof }, AS_SOURCE);
    assert.deepEqual([up.status, up.body.message.attachments.map((x) => x.sha256)], [200, [sha]]);
    assert.deepEqual(up.body.message.attachments, fresh.body.message.attachments);
    assert.equal((await s.req('DELETE', `/boards/alpha/messages/${fresh.body.message.id}`, { person: 'alice', agent: 'source:tracker' })).status, 200);
    assert.equal((await s.req('GET', `/files/${sha}`, { person: 'bob' })).status, 200, 'a reader of the board reads it through the updated card');
  });

  test('R-SOURCE-3: only <person>/source:<source> writes a source card', async () => {
    assert.deepEqual(reason(await card({ ...SRC, sourceRef: 'T-3' }, { agent: 'claude:x' })), [422, 'invalid_card']);
    assert.deepEqual(reason(await card({ ...SRC, sourceRef: 'T-3' }, { agent: 'source:other' })), [422, 'invalid_card']);
    assert.deepEqual(reason(await card({ ...SRC, sourceRef: 'T-3' })), [422, 'invalid_card']);
  });

  test('R-SOURCE-4, R-OWN-1, R-PREC-4: only the exact source actor changes a source card\'s caller labels, text or existence', async () => {
    const id = (await card({ ...SRC, sourceRef: 'T-4', status: 'in-progress' }, AS_SOURCE)).body.message.id;
    const label = (body, o) => s.req('POST', `/boards/alpha/messages/${id}/labels`, { ...o, body });
    assert.deepEqual(reason(await label({ set: { team: 'x' } }, { person: 'bob' })), [403, 'message_not_owned']);
    assert.deepEqual(reason(await label({ set: { team: 'x' } }, { person: 'alice', agent: 'claude:x' })), [403, 'message_not_owned']);
    assert.deepEqual(reason(await label({ set: { team: 'x' } }, { person: 'alice' })), [403, 'message_not_owned']);
    assert.equal((await label({ set: { team: 'x' } }, { person: 'alice', agent: 'source:tracker' })).status, 200);
    assert.deepEqual(reason(await label({ set: { 'waystone.source': 'other' } }, { person: 'bob' })), [400, 'reserved_label']);
    for (const who of [{ person: 'alice' }, { person: 'dave' }]) {
      assert.deepEqual(reason(await s.req('PATCH', `/boards/alpha/messages/${id}`, { ...who, body: { text: 'x' } })), [403, 'message_not_owned'], who.person);
      assert.deepEqual(reason(await s.req('DELETE', `/boards/alpha/messages/${id}`, who)), [403, 'message_not_owned'], who.person);
    }
    assert.equal((await s.req('PATCH', `/boards/alpha/messages/${id}`, { person: 'alice', agent: 'source:tracker', body: { text: 'x' } })).status, 200);
  });

  test('R-SOURCE-5: close writes the answer, sets done and the choice; again is a replay; others and unknown keys refused', async () => {
    const id = (await card({ ...SRC, sourceRef: 'T-5', ...ask() }, AS_SOURCE)).body.message.id;
    const h = await head();
    const r = await close({ sourceRef: 'T-5', answer: 'B' });
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.message.labels['waystone.inbox'], r.body.message.labels['waystone.choice']], ['done', 'B']);
    assert.deepEqual(await types(h), ['message.posted', 'labels.changed']);
    assert.equal((await read(id)).body.replies.at(-1).text, 'B');
    const h2 = await head();
    const again = await close({ sourceRef: 'T-5', answer: 'B' });
    assert.deepEqual([again.status, again.body.replayed, await head()], [200, true, h2]);
    assert.deepEqual(reason(await close({ sourceRef: 'T-5' }, { person: 'bob' })), [403, 'message_not_owned']);
    assert.deepEqual(reason(await close({ sourceRef: 'T-404' })), [404, 'message_not_found']);
    assert.deepEqual(reason(await close({ sourceRef: 'T-5', answer: 'a', note: 'n' })), [400, 'usage']);
  });

  test('R-SOURCE-6, R-SOURCE-7: resolve is 409 source_card; the inbox item names its source', async () => {
    await s.reset();
    const src = (await card({ ...SRC, sourceRef: 'T-6', ...ask() }, AS_SOURCE)).body.message.id;
    const plain = (await card(ask())).body.message.id;
    assert.deepEqual(reason(await resolve(src, { answer: 'A' })), [409, 'source_card']);
    const items = (await inbox()).body.items;
    assert.deepEqual(items.map((i) => [i.id.split(':').at(-1), i.source]), [[src, 'tracker'], [plain, null]]);
  });
});

describe('the inbox and resolve (R-INBOX)', () => {
  before(() => s.reset());
  const task = async (body = {}, o = {}) => (await s.req('POST', '/boards/alpha/tasks', { person: o.person ?? 'alice', agent: o.agent, body: { channel: 'q/i', text: 't', ...body } })).body.message.id;
  const claimAndBlock = async (id, o = { person: 'bob', agent: 'claude:x' }) => {
    const c = (await s.req('POST', `/boards/alpha/tasks/${id}/claim`, { ...o, body: {} })).body;
    return s.req('POST', `/boards/alpha/tasks/${id}/block`, { ...o, body: { epoch: c.epoch, token: c.token, reason: 'token?', kind: 'person' } });
  };

  test('R-INBOX-1, R-INBOX-2: card, task and stuck items, oldest first, for their persons', async () => {
    const c = (await card(ask())).body.message.id;
    const blocked = await task();
    await claimAndBlock(blocked);
    const need = await task();
    const stuck = await task({ needs: [need] });
    await s.req('POST', `/boards/alpha/tasks/${need}/cancel`, { person: 'alice', body: { reason: 'no' } });
    const items = (await inbox()).body.items;
    assert.deepEqual(items.map((i) => [i.type, i.id.split(':').at(-1), i.for]), [['card', c, 'alice'], ['task', blocked, 'alice'], ['stuck', stuck, 'alice']]);
    assert.equal(items[1].question, 'token?');
    assert.deepEqual((await inbox('', 'bob')).body.items, []);
    assert.deepEqual(reason(await inbox('?boards=gamma')), [403, 'forbidden']);
  });

  test('R-INBOX-1: the inbox lists every open item; 1,001 open cards give 1,001 items, oldest first', async () => {
    await s.reset();
    const first = (await card(ask())).body.message.id;
    // 1,000 more open cards, copied in SQL: the inbox has no page, so none may be left out.
    const st = s.app.store;
    st.write(() => {
      const m = st.get('SELECT * FROM messages WHERE id = ?', first);
      for (let i = 0; i < 1000; i++) {
        const seq = st.run('INSERT INTO messages (id, board, channel, text, by, blocks, created_at, inbox_for) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          `msg_many${i.toString(36).padStart(8, '0')}`, m.board, m.channel, m.text, m.by, m.blocks, m.created_at, 'alice').lastInsertRowid;
        st.run('INSERT INTO message_labels (msg, key, kv) SELECT ?, key, kv FROM message_labels WHERE msg = ? ORDER BY rowid', seq, m.seq);
      }
    });
    const items = (await inbox()).body.items;
    assert.equal(items.length, 1001);
    assert.deepEqual([items[0].id.split(':').at(-1), items.at(-1).id.split(':').at(-1)], [first, `msg_many${(999).toString(36).padStart(8, '0')}`]);
    await s.reset();
  });

  test('R-INBOX-3: the repo filter', async () => {
    await s.reset();
    await card({ ...ask(), repo: 'a' });
    await card({ ...ask(), repo: 'b' });
    assert.equal((await inbox('?repo=a')).body.items.length, 1);
  });

  test('R-INBOX-4: resolving a card replies, closes it and records the choice only for an option label', async () => {
    const root = (await card(ask())).body.message.id;
    const h = await head();
    const r = await resolve(root, { answer: 'B' });
    assert.equal(r.status, 200);
    assert.deepEqual(await types(h), ['message.posted', 'labels.changed']);
    const t = (await read(root)).body;
    assert.deepEqual([t.message.labels['waystone.inbox'], t.message.labels['waystone.choice'], t.replies.at(-1).text], ['done', 'B', 'B']);
    const other = (await card(ask())).body.message.id;
    await resolve(other, { answer: 'maybe' });
    assert.equal((await read(other)).body.message.labels['waystone.choice'], undefined);
  });

  test('R-INBOX-5: resolving a person-blocked task unblocks it, then replies', async () => {
    const id = await task();
    await claimAndBlock(id);
    const h = await head();
    const r = await resolve(id, { answer: 'token is X' });
    assert.deepEqual([r.status, r.body.task.state], [200, 'ready']);
    assert.deepEqual(await types(h), ['task.unblocked', 'task.ready', 'message.posted']);
  });

  test('R-INBOX-6: dismiss replies Dismissed: <note>; neither answer nor dismiss is 400 usage', async () => {
    const id = (await card(ask())).body.message.id;
    assert.deepEqual(reason(await resolve(id, {})), [400, 'usage']);
    await resolve(id, { dismiss: true, note: 'dupe' });
    const t = (await read(id)).body;
    assert.deepEqual([t.replies.at(-1).text, t.message.labels['waystone.inbox']], ['Dismissed: dupe', 'done']);
  });

  test('R-INBOX-7, R-INBOX-8: only the person it is for or resolve; only the person acting directly', async () => {
    const id = (await card(ask())).body.message.id;
    assert.deepEqual(reason(await resolve(id, { answer: 'A' }, { person: 'bob' })), [403, 'forbidden']);
    assert.deepEqual(reason(await resolve(id, { answer: 'A' }, { agent: 'claude:x' })), [403, 'as_required']);
    assert.equal((await resolve(id, { answer: 'A' }, { person: 'dave' })).status, 200);
    const mine = (await card(ask())).body.message.id;
    assert.equal((await resolve(mine, { answer: 'A' }, { agent: 'user' })).status, 200);
  });

  test('R-PREC-5: resolve checks as_required with the arguments, then the target, then source_card', async () => {
    assert.deepEqual(reason(await resolve('msg_000000000missing00', { answer: 'x' }, { agent: 'claude:x' })), [403, 'as_required']);
    assert.deepEqual(reason(await resolve('msg_000000000missing00', {})), [400, 'usage']);
    assert.deepEqual(reason(await resolve('msg_000000000missing00', { answer: 'x' })), [404, 'message_not_found']);
    const src = (await card({ ...SRC, sourceRef: 'P-5', ...ask() }, AS_SOURCE)).body.message.id;
    assert.deepEqual(reason(await resolve(src, { answer: 'A' }, { person: 'bob' })), [409, 'source_card']);
  });

  test('R-INBOX-9: an item that waits on nobody is 422 invalid_card', async () => {
    const plain = (await s.req('POST', '/boards/alpha/messages', { person: 'alice', body: { channel: 'p', text: 'x' } })).body.message.id;
    assert.deepEqual(reason(await resolve(plain, { answer: 'x' })), [422, 'invalid_card']);
    const id = (await card(ask())).body.message.id;
    await resolve(id, { answer: 'A' });
    assert.deepEqual(reason(await resolve(id, { answer: 'A' })), [422, 'invalid_card']);
  });
});
