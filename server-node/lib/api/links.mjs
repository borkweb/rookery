// links.mjs — the link routes (R-LINK-1 to R-LINK-9), link notices' resolve (R-INBOX-10) and GET /refs (R-LINK-5).
import { fail, usage } from '../errors.mjs';
import { addLink, LINK_ID_RE, linkOf, linkRow, linksFrom, parseRef, refTarget, targetOf } from '../links.mjs';
import { assertNotMoved, cursorOf, emit, permissionsOf, visibleRow } from '../model.mjs';
import { nextTail, pageBudget, pageStart, pageToken } from '../pages.mjs';
import { personOf } from '../tasks.mjs';
import { checkText, parsePathId } from './messages.mjs';

const source = (ctx, input) => ({ id: parsePathId(ctx, input.params.id, ctx.board), raw: input.params.id });

// Step 9: the source message on this board, deleted or not (409 message_moved for the board it left).
function sourceRow(ctx, a) {
  const row = a.id ? visibleRow(ctx, a.id) : null;
  assertNotMoved(ctx, row, ctx.board);
  if (!row || row.board !== ctx.board) fail('message_not_found', `no message ${a.raw} on ${ctx.board}`, 'check the id');
  return row;
}

// R-BOUND-5: the page token of a link list.
const LINKS_KIND = 'links';

// R-BOUND-4 (DEFAULT D-113): the most IDs one GET /refs takes.
export const MAX_REFS = 100;

// The link as an event's payload shows it: every reader of the source board reads the event, so the target is the
// stub, whatever the creator may read (R-PERM-5).
const eventLink = (ctx, l) => linkOf(ctx, l, null, { stub: true });

// Adds the link from `from` to the message `ref` names, in the write's transaction: link.added on the source board.
// Returns {link, created}.
export function linkTo(ctx, from, ref) {
  const to = refTarget(ctx, ref);
  const out = addLink(ctx, from, to);
  if (out.created) emit(ctx, { type: 'link.added', board: from.board, row: from, payload: { link: eventLink(ctx, out.link) } });
  return out;
}

export const routes = [
  {
    // R-BOUND-5: the links in the order they were made, in pages of at most 4 MiB, continued by after.
    name: 'listLinks',
    method: 'GET',
    path: /^\/boards\/(?<board>[^/]+)\/messages\/(?<id>[^/]+)\/links$/,
    board: 'board',
    perm: 'read',
    args(ctx, input) {
      const a = source(ctx, input);
      // Step 7: a token of the link list of this root on this board.
      a.after = input.query?.has('after') ? pageStart(ctx.store, LINKS_KIND, [ctx.board, a.id ?? a.raw], input.query.get('after')) : 0;
      return a;
    },
    run(ctx, a) {
      return ctx.store.read(() => {
        const cursor = cursorOf(ctx.store.head());
        const row = sourceRow(ctx, a);
        const readable = new Map();
        const links = [];
        const budget = pageBudget({ links, cursor, more: true });
        let more = false;
        let last = a.after;
        for (const l of linksFrom(ctx.store, row.id)) {
          const seq = Number(l.seq);
          if (seq <= a.after) continue;
          const view = linkOf(ctx, l, ctx.person, { readable });
          if (!budget.take([['links', view]], nextTail(seq))) { more = true; break; }
          links.push(view);
          last = seq;
        }
        const body = { links, cursor, more };
        if (more) body.next = pageToken(ctx.store, LINKS_KIND, [ctx.board, row.id], last);
        return { status: 200, body };
      });
    },
  },
  {
    // R-LINK-1: a person's link of a pair is made once; a repeat by any of their actors replays it.
    name: 'addLink',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/messages\/(?<id>[^/]+)\/links$/,
    board: 'board',
    perm: 'write',
    body: 'json',
    idempotent: true,
    write: true,
    idem: (ctx, a) => ({ kind: 'link.add', target: a.id ?? '' }),
    args(ctx, input) {
      const b = input.body;
      if (b.to === undefined || b.to === null) usage('a link needs to', 'send {to: <id>, <board>:<id> or <server>:<board>:<id>}');
      return { ...source(ctx, input), to: parseRef(ctx, b.to, ctx.board, 'to') };
    },
    run(ctx, a) {
      const from = sourceRow(ctx, a);
      if (from.deleted) fail('message_deleted', `${from.id} is deleted`, 'a deleted message takes no writes');
      if (from.re) usage(`${from.id} is a reply; a link goes from a thread root`, 'link from the thread root');
      const { link, created } = linkTo(ctx, from, a.to);
      const body = { link: linkOf(ctx, link, ctx.person), cursor: cursorOf(ctx.store.head()) };
      return created ? { status: 201, body } : { status: 200, body: { ...body, replayed: true } };
    },
  },
  {
    // R-LINK-8: the link's creator, the creator's person acting directly, or a person with manage on the source board.
    name: 'removeLink',
    method: 'DELETE',
    path: /^\/boards\/(?<board>[^/]+)\/messages\/(?<id>[^/]+)\/links\/(?<linkId>[^/]+)$/,
    board: 'board',
    perm: 'write',
    body: 'json?',
    idempotent: true,
    write: true,
    idem: (ctx, a) => ({ kind: 'link.remove', target: a.linkId }),
    args: (ctx, input) => ({ ...source(ctx, input), linkId: input.params.linkId }),
    run(ctx, a) {
      const from = sourceRow(ctx, a);
      const l = LINK_ID_RE.test(a.linkId) ? linkRow(ctx.store, a.linkId) : null;
      if (!l || l.from_id !== from.id) fail('link_not_found', `no link ${a.linkId.slice(0, 80)} from ${from.id}`, 'list the links with GET .../links');
      const mine = ctx.actor === l.by || ctx.actor === personOf(l.by);
      if (!mine && !permissionsOf(ctx.store, ctx.board, ctx.person).manage) fail('message_not_owned', `${l.id} was made by ${l.by}`, 'only the link\'s creator, their person or a person with manage on the board removes it');
      const view = linkOf(ctx, l, ctx.person);
      const payload = { link: eventLink(ctx, l) };
      ctx.store.run('DELETE FROM link_notices WHERE link_id = ?', l.id);
      ctx.store.run('DELETE FROM links WHERE id = ?', l.id);
      const pos = emit(ctx, { type: 'link.removed', board: ctx.board, row: from, payload });
      return { status: 200, body: { link: view, cursor: cursorOf(pos) } };
    },
  },
  {
    // R-INBOX-10: only the person the notice is for, acting directly; a resolve grant does not apply (DEFAULT D-68).
    name: 'resolveLinkNotice',
    method: 'POST',
    path: /^\/boards\/(?<board>[^/]+)\/links\/(?<linkId>[^/]+)\/resolve$/,
    board: 'board',
    perm: 'read',
    body: 'json',
    idempotent: true,
    write: true,
    idem: (ctx, a) => ({ kind: 'link.resolve', target: a.linkId }),
    args(ctx, input) {
      if (ctx.agent !== null) fail('as_required', `${ctx.actor} is an agent; only the person resolves`, 'the person answers directly, or an MCP client relays the person\'s words with as: user');
      const b = input.body;
      if (b.dismiss !== undefined && b.dismiss !== null && typeof b.dismiss !== 'boolean') usage('dismiss must be true or false');
      const answer = checkText(b.answer);
      if (b.dismiss !== true && !answer) usage('resolve needs answer or dismiss: true', 'send answer, or dismiss with an optional note');
      checkText(b.note);
      return { linkId: input.params.linkId };
    },
    run(ctx, a) {
      const l = LINK_ID_RE.test(a.linkId) ? linkRow(ctx.store, a.linkId) : null;
      if (!l || l.board !== ctx.board) fail('link_not_found', `no link ${a.linkId.slice(0, 80)} on ${ctx.board}`, 'check the link id in the inbox item');
      if (l.person !== ctx.person) fail('forbidden', `the notice of ${l.id} is ${l.person}'s`, 'only the person who made the link resolves its notice');
      ctx.store.run('DELETE FROM link_notices WHERE link_id = ?', l.id);
      return { status: 200, body: { link: linkOf(ctx, l, ctx.person), cursor: cursorOf(ctx.store.head()) } };
    },
  },
  {
    // R-LINK-5: one target per ID, in order; R-MOVE-5: a reference to the board a message left follows it.
    name: 'resolveRefs',
    method: 'GET',
    path: /^\/refs$/,
    args(ctx, { query: q }) {
      const raw = q.get('ids');
      if (raw === null || raw === '') usage('GET /refs needs ids', 'send ids=<id>,<board>:<id>,...');
      const ids = raw.split(',');
      if (ids.length > MAX_REFS) usage(`GET /refs takes at most ${MAX_REFS} IDs; this asks for ${ids.length}`, 'ask in parts');
      return { refs: ids.map((x) => parseRef(ctx, x, null, 'id')) };
    },
    run(ctx, a) {
      return ctx.store.read(() => {
        const cursor = cursorOf(ctx.store.head());
        const readable = new Map();
        const refs = a.refs.map((ref) => targetOf(ctx, refTarget(ctx, ref, { moved: 'follow', hidden: 'stub' }), ctx.person, { readable }));
        return { status: 200, body: { refs, cursor } };
      });
    },
  },
];
