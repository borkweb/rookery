"""Cross-board rule tests: POST /batch, its order, failures, keys, agents, results, limits and dependencies
(R-BATCH-1 to R-BATCH-9)."""
import re
import secrets

from .cross_link import link
from .cross_move import move
from .kit import EVERY, board, mid, rule
from .messages_file import differences, masked

AREA = "cross-board"


def pid(tag):
    """A fresh proposed message ID (R-ID-2)."""
    return f"msg_{tag}{secrets.token_hex(8)}"


def op(name, key, body, board_name="alpha", target=None, **extra):
    out = {"op": name, "board": board_name, "idempotencyKey": key, "body": body, **extra}
    if target is not None:
        out["target"] = target
    return out


def post_op(key, m, channel="b", text="from a batch", **extra):
    return op("message.post", key, {"id": m, "channel": channel, "text": text}, **extra)


def send(r, ops, who="alice", agent=None, stop=None, expect=200, what="the batch", **kw):
    body = {"ops": ops}
    if stop is not None:
        body["stopOnError"] = stop
    a = r.call("POST", "/batch", who=who, agent=agent, body=body, **kw)
    if expect is not None:
        r.need(a, expect, what=what)
    return a


def outcomes(a):
    """Each result's index, status and error reason."""
    return [(x.get("index"), x.get("status"), (x.get("error") or {}).get("reason")) for x in a.at("results") or []]


def exists(r, m, board_name="alpha"):
    return r.get(f"/boards/{board_name}/messages/{m}").status == 200


@rule("R-BATCH-1 a batch applies its ops in order, so a reply can follow the root it names", area=AREA)
def batch_1(r):
    r.reset()
    root = pid("b1")
    a = send(r, [post_op("b1:1", root), op("message.reply", "b1:2", {"text": "a reply"}, target=root),
                 post_op("b1:3", pid("b1"))])
    r.eq(outcomes(a), [(0, 201, None), (1, 201, None), (2, 201, None)], "the results")
    results = a.at("results") or []
    if len(results) == 3:
        r.eq(((results[1].get("result") or {}).get("message") or {}).get("re"), root, "the reply's re")
        cursors = [(x.get("result") or {}).get("cursor") for x in results]
        events = [e.get("cursor") for e in r.all_events("alpha") if e.get("type") == "message.posted"]
        r.eq(events, cursors, "the message.posted cursors, in the order of the ops")


def failing_batch(n):
    """Post, an edit that fails (a stale ifRevision), post: the batch of R-BATCH-2."""
    first, second = pid("bf"), pid("bf")
    ops = [post_op(f"b{n}:1", first),
           op("message.edit", f"b{n}:2", {"text": "edited", "ifRevision": 9}, target=first),
           post_op(f"b{n}:3", second)]
    return ops, first, second


@rule("R-BATCH-2 each op is its own step: a failed op does not undo the ops before it", area=AREA)
def batch_2(r):
    r.reset()
    ops, first, second = failing_batch(2)
    a = send(r, ops)
    r.eq(outcomes(a), [(0, 201, None), (1, 409, "revision_conflict"), (2, 201, None)], "the results")
    r.eq([exists(r, first), exists(r, second)], [True, True], "the two posts exist")


@rule("R-BATCH-3 with stopOnError, every op after a failed op is skipped with 424 and a usage error that names it",
      area=AREA)
def batch_3(r):
    r.reset()
    ops, first, second = failing_batch(3)
    a = send(r, ops, stop=True)
    r.eq(outcomes(a), [(0, 201, None), (1, 409, "revision_conflict"), (2, 424, "usage")], "the results")
    results = a.at("results") or []
    if len(results) == 3:
        r.eq(results[2].get("skipped"), True, "the third op's skipped")
        said = (results[2].get("error") or {}).get("message") or ""
        r.true(re.search(r"\b1\b", said), f"the skipped op's error does not name op 1: {said!r}")
    r.eq([exists(r, first), exists(r, second)], [True, False], "the posts that exist")
    a = send(r, ops[:1] + ops[2:], stop=False, what="the batch without stopOnError")
    r.eq(outcomes(a), [(0, 200, None), (1, 201, None)], "the results without stopOnError: a replay, then a post")


@rule("R-BATCH-4 every op needs idempotencyKey, and each op's agent sets its actor; the batch's Waystone-Agent is "
      "ignored", area=AREA)
def batch_4(r):
    r.reset()
    m, n = pid("b4"), pid("b4")
    keyless = {k: v for k, v in post_op("x", pid("b4")).items() if k != "idempotencyKey"}
    r.expect(send(r, [post_op("b4:0", m), post_op("b4:1", n), keyless], expect=None, check_request=False), 400,
             "usage", "a batch whose op 2 has no idempotencyKey")
    r.eq([exists(r, m), exists(r, n)], [False, False], "ops 0 and 1 after the refused batch")
    a = send(r, [post_op("b4:2", pid("b4"), agent="claude:a"), post_op("b4:3", pid("b4"), agent="codex:b"),
                 post_op("b4:4", pid("b4"))], agent="claude:zz")
    r.eq([((x.get("result") or {}).get("message") or {}).get("by") for x in a.at("results") or []],
         ["alice/claude:a", "alice/codex:b", "alice"], "the by of each op's message, sent as alice/claude:zz")


@rule("R-BATCH-5 each op result carries the status, result or error that its single endpoint gives", area=AREA)
def batch_5(r):
    m, unknown = pid("b5"), pid("b5")
    body = {"id": m, "channel": "b5", "text": "the same post"}
    ops = [op("message.post", "b5:1", body), op("message.edit", "b5:2", {"text": "x"}, target=unknown)]

    def run(single):
        r.reset()
        if single:
            got = [r.call("POST", "/boards/alpha/messages", body=body, key="b5:other"),
                   r.call("PATCH", f"/boards/alpha/messages/{unknown}", body={"text": "x"}, key="b5:edit")]
            got.append(r.call("POST", "/boards/alpha/messages", body=body, key="b5:other"))
            return [(a.status, a.body) for a in got]
        out = []
        for _ in range(2):
            out += [(x.get("status"), x.get("result", x.get("error"))) for x in send(r, ops).at("results") or []]
        return out[:3]

    def without_cursor(v):
        return {k: x for k, x in v.items() if k != "cursor"} if isinstance(v, dict) else v

    def ops_as_single():
        batched, single = run(False), run(True)
        for what, b, s in zip(("the post", "the edit of an unknown message", "the post again"), batched, single):
            r.eq((b[0], without_cursor(b[1])), (s[0], without_cursor(s[1])),
                 f"{what}: the batch's status and result against the single endpoint's, cursors aside")
    r.part("each op as its single endpoint", ops_as_single)

    def hidden_link():
        # D-42 (SQ-1): a link.remove names only a link, and the single endpoint would need its source. A link whose
        # source is on a board carol cannot read, or has moved there, answers as an unknown link does: 404
        # link_not_found about the link ID alone, not the source's ID and not 409 message_moved with its new board.
        r.reset(boards=[board("alpha", {"alice": EVERY, "bob": EVERY}),
                        board("beta", {"*": ["read", "write"], "alice": EVERY})])
        to = mid(r.post(board="beta", channel="b5l"))
        hidden = link(r, "alpha", mid(r.post(channel="b5l")), f"beta:{to}").at("link", "id")
        gone = mid(r.post(board="beta", channel="b5m"))
        moved = link(r, "beta", gone, f"beta:{to}").at("link", "id")
        r.need(move(r, gone, to="alpha", frm="beta"), 200, what="the move of the linked source to alpha")
        one, other = f"lnk_{secrets.token_hex(8)}", f"lnk_{secrets.token_hex(8)}"
        ids = [hidden, moved, one, one, other]
        a = send(r, [op("link.remove", f"b5l:{n}", {}, "beta", target=x) for n, x in enumerate(ids)], who="carol")
        r.eq(outcomes(a), [(n, 404, "link_not_found") for n in range(5)], "carol's link.remove results")
        got = [masked({k: v for k, v in x.items() if k != "index"}, [i])
               for x, i in zip(a.at("results") or [], ids)]
        if len(got) == 5:
            for what, theirs in (("a link from alpha", got[0]), ("a link whose source moved to alpha", got[1])):
                found = differences(theirs, *got[2:])
                r.true(not found, f"carol's link.remove of {what} against those of unknown links, IDs masked: "
                       + "; ".join(found))
    r.part("a link carol cannot see", hidden_link)


@rule("R-BATCH-6 the same batch again replays each op that succeeded and runs each op that failed again", area=AREA)
def batch_6(r):
    r.reset()
    ops, first, second = failing_batch(6)
    send(r, ops)
    a = send(r, ops, what="the same batch again")
    r.eq(outcomes(a), [(0, 200, None), (1, 409, "revision_conflict"), (2, 200, None)], "the results again")
    r.eq([(x.get("result") or {}).get("replayed") for x in a.at("results") or []], [True, None, True],
         "the replayed of each result")
    r.eq(len(r.threads("alpha", channel="b").at("threads") or []), 2, "the number of posts after the second batch")

    def runs_again():
        m = pid("b6")
        again = [post_op("b6r:1", m), op("message.edit", "b6r:2", {"text": "second", "ifRevision": 2}, target=m)]
        r.eq(outcomes(send(r, again)), [(0, 201, None), (1, 409, "revision_conflict")], "the first send")
        r.need(r.call("PATCH", f"/boards/alpha/messages/{m}", body={"text": "first"}), 200, what="edit to revision 2")
        r.eq(outcomes(send(r, again)), [(0, 200, None), (1, 200, None)], "the second send, at revision 2")
    r.part("a failed op runs again", runs_again)

    def source_card():
        # A source card's create and its update, by alice/source:tracker with keys: the second send replays both.
        card = {"status": "in-progress", "asked": "a", "did": "d", "channel": "b6s", "source": "tracker",
                "sourceRef": "T-B6"}
        ops = [op("card.write", "b6s:1", card, agent="source:tracker"),
               op("card.write", "b6s:2", {**card, "status": "blocked", "question": "which?"}, agent="source:tracker")]
        r.eq(outcomes(send(r, ops)), [(0, 201, None), (1, 200, None)], "the first send")
        head = r.head()
        a = send(r, ops, what="the same batch again")
        r.eq(outcomes(a), [(0, 200, None), (1, 200, None)], "the second send")
        r.eq([(x.get("result") or {}).get("replayed") for x in a.at("results") or []], [True, True],
             "the replayed of each result of the second send")
        r.eq(r.head(), head, "the head after the second send")
    r.part("a source card's create and update", source_card)


@rule("R-BATCH-7 a batch of more than maxBatchOps ops is refused whole", area=AREA)
def batch_7(r):
    r.reset()
    most = (r.need(r.get("/meta"), 200, what="meta").at("limits") or {}).get("maxBatchOps")
    if not r.true(isinstance(most, int) and most > 0, f"meta's maxBatchOps: {most!r}"):
        return
    ids = [pid("b7") for _ in range(most + 1)]
    a = send(r, [post_op(f"b7:{n}", m, channel="b7") for n, m in enumerate(ids)], expect=None, check_request=False)
    if (a.status, a.reason) != (413, "request_too_large"):
        r.expect(a, 400, "usage", "a batch of maxBatchOps + 1 ops (or 413 request_too_large)")
    r.eq(r.threads("alpha", channel="b7").at("threads"), [], "the posts after the refused batch")


@rule("R-BATCH-8 version and authentication errors refuse the whole batch; board and permission errors only their op",
      area=AREA)
def batch_8(r):
    r.reset(boards=[board("alpha"), board("gamma", {"*": ["read"], "dave": EVERY})])
    m, n = pid("b8"), pid("b8")
    a = send(r, [post_op("b8:1", pid("b8"), board_name="nosuch"), post_op("b8:2", m),
                 post_op("b8:3", pid("b8"), board_name="gamma")], check_request=False)
    r.eq(outcomes(a), [(0, 404, "board_not_found"), (1, 201, None), (2, 403, "forbidden")], "the results")
    for what, kw, status, reason in (("an old version", {"version": "0.0.1"}, 426, "upgrade_required"),
                                     ("no token", {"who": None}, 401, "unauthenticated")):
        r.expect(send(r, [post_op("b8:4", n)], expect=None, **kw), status, reason, f"a batch with {what}")
    r.eq(exists(r, n), False, "the op of the refused batches")


@rule("R-BATCH-9 an op whose dependsOn names a failed or skipped op is skipped with dependency_failed; a bad "
      "dependsOn refuses the whole batch", area=AREA)
def batch_9(r):
    r.reset()
    taken = pid("b9")
    r.post(channel="taken", text="bob was first", who="bob", id=taken)
    # Op 1 depends on op 0, which fails; op 2 depends on op 1, which is skipped; op 4, a reply to op 3's post, depends
    # on op 3, which succeeds, so it is applied.
    later, root = pid("b9"), pid("b9")
    a = send(r, [post_op("b9:1", taken, channel="offline"),
                 op("message.reply", "b9:2", {"text": "a reply"}, target=taken, dependsOn=[0]),
                 post_op("b9:3", later, channel="offline", dependsOn=[1]),
                 post_op("b9:4", root, channel="offline"),
                 op("message.reply", "b9:5", {"text": "a reply to op 3"}, target=root, dependsOn=[3])])
    r.eq(outcomes(a), [(0, 409, "message_exists"), (1, 424, "dependency_failed"), (2, 424, "dependency_failed"),
                       (3, 201, None), (4, 201, None)], "the results")
    r.eq(exists(r, later), False, "op 2's message, which depends on the skipped op 1")
    r.eq([x.get("text") for x in r.thread("alpha", root).at("replies") or []], ["a reply to op 3"],
         "the replies of op 3's post")
    results = a.at("results") or []
    if len(results) == 5:
        r.eq(results[1].get("skipped"), True, "op 1's skipped")
        said = (results[1].get("error") or {}).get("message") or ""
        r.true(re.search(r"\b0\b", said), f"op 1's error does not name op 0: {said!r}")
    r.eq(r.thread("alpha", taken).at("replies"), [], "bob's message's replies")

    for what, deps, at in (("op 0 names itself", [0], 0), ("op 0 names op 1", [1], 0), ("[0, 0]", [0, 0], 1),
                           ("[-1]", [-1], 1), ('["0"]', ["0"], 1)):
        m = pid("b9")
        ops = [post_op(f"b9s:{what}:0", m), post_op(f"b9s:{what}:1", pid("b9"))]
        ops[at]["dependsOn"] = deps
        r.expect(send(r, ops, expect=None, check_request=False), 400, "usage", f"a batch whose dependsOn is {what}")
        r.eq(exists(r, m), False, f"op 0 after the batch whose dependsOn is {what}")

    def with_stop():
        # Op 2 is skipped only by the stop; op 3 names it, so dependency_failed wins.
        ops = [post_op("b9t:1", taken), post_op("b9t:2", pid("b9"), dependsOn=[0]), post_op("b9t:3", pid("b9")),
               post_op("b9t:4", pid("b9"), dependsOn=[2])]
        r.eq(outcomes(send(r, ops, stop=True)), [(0, 409, "message_exists"), (1, 424, "dependency_failed"),
                                                (2, 424, "usage"), (3, 424, "dependency_failed")],
             "the results with stopOnError")
    r.part("with stopOnError", with_stop)
