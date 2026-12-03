"""Cross-board rule tests: moving a thread to another board, who may, what moves, the old path, references and
events (R-MOVE-1 to R-MOVE-6)."""
from .cross_link import link, links_of, qid
from .kit import EVERY, URL_PROOF, board, mid, rule
from .tasks_source import source_card
from .tasks_task import hold, op

AREA = "cross-board"


def move(r, m, to="beta", frm="alpha", who="alice", agent=None, **fields):
    return r.call("POST", f"/boards/{frm}/messages/{m}/move", who=who, agent=agent, body={"to": to, **fields})


def reply(r, m, who="alice", agent=None, b="alpha", **fields):
    return r.need(r.call("POST", f"/boards/{b}/messages/{m}/replies", who=who, agent=agent,
                         body={"text": f"a reply by {who}", **fields}), 201, what=f"{who} replies")


def on(r, m, b, who="alice"):
    """True when the message reads on board b."""
    return r.get(f"/boards/{b}/messages/{m}", who=who).status == 200


@rule("R-MOVE-1 a move takes the root, its replies, its task and its links to the new board, keeping IDs and "
      "revisions; earlier events stay on the old board", area=AREA)
def move_1(r):
    r.reset()

    def waiting():
        n = mid(r.task(channel="q/m1n"))
        t = mid(r.task(channel="q/m1", needs=[n]))
        r.need(r.call("PATCH", f"/boards/alpha/messages/{t}", body={"text": "edited"}), 200, what="edit the root")
        reply(r, t)
        reply(r, t, agent="claude:x")
        lid = link(r, "alpha", t, f"gamma:{mid(r.post(board='gamma', channel='m1'))}").at("link", "id")
        before = r.thread("alpha", t)
        r.need(move(r, t), 200, what="move the waiting task")
        after = r.thread("beta", t)
        for key in ("message", "replies", "task"):
            r.eq(after.at(key), before.at(key), f"the moved thread's {key}")
        moved = links_of(r, "beta", t)
        r.eq([(x.get("id"), x.get("from")) for x in moved], [(lid, qid("beta", t))], "the moved root's links")
        created = [e for e in r.all_events("alpha") if e.get("type") == "task.created"
                   and (e.get("message") or {}).get("id") == t]
        r.eq(len(created), 1, "task.created for the task on alpha's stream")
    r.part("a waiting task with replies and a link", waiting)

    def blocked():
        t = mid(r.task(channel="q/m1b"))
        r.need(op(r, "alpha", t, "block", {"reason": "needs a decision", **hold(r.claim("alpha", t, who="bob"))},
                  who="bob"), 200, what="block")
        before = r.thread("alpha", t).at("task")
        r.need(move(r, t), 200, what="move the blocked task")
        r.eq(r.thread("beta", t).at("task"), before, "the moved blocked task")
    r.part("a blocked task", blocked)


@rule("R-MOVE-2 a move needs write on both boards and the root's author, their person or a manager; another person's "
      "reply or link needs manage; a source card moves only by its source actor; checks run in order", area=AREA)
def move_2(r):
    r.reset(boards=[board("alpha"), board("beta"), board("gamma", {"*": ["read"], "dave": EVERY})])

    def owner():
        card = mid(r.post(channel="m2"))
        r.expect(move(r, card, who="bob"), 403, "message_not_owned", "bob moves alice's root")
        r.expect(move(r, card, to="gamma"), 403, "forbidden", "alice moves it to gamma, where she lacks write")
        r.expect(move(r, card, to="nope"), 404, "board_not_found", "alice moves it to nope")
        r.expect(move(r, card, to="alpha"), 400, "usage", "alice moves it to its own board")
        r.expect(move(r, mid(reply(r, card))), 400, "usage", "alice moves a reply")
        r.expect(move(r, card, to="nope", who="bob"), 404, "board_not_found", "bob moves alice's root to nope")
    r.part("who may move, in order", owner)

    def others_reply():
        root = mid(r.post(channel="m2/r"))
        data = b"bob's notes for the move test"
        f = r.upload(data, who="bob", name="notes.txt", type="text/plain")
        reply(r, root, who="bob", attachments=[{"id": f.at("id")}])
        r.expect(move(r, root), 403, "forbidden", "alice moves a root with bob's reply")
        r.eq(on(r, root, "alpha"), True, "the root is still on alpha")
        r.expect(move(r, root, who="dave"), 200, what="dave, with manage, moves it")
        mine = mid(r.post(channel="m2/r"))
        reply(r, mine, agent="claude:x")
        r.expect(move(r, mine), 200, what="alice moves a root with her own agent's reply")
    r.part("another person's reply", others_reply)

    def source():
        card = mid(r.need(source_card(r, "T-2"), 201, what="alice/source:tracker writes T-2"))
        for who in ("alice", "dave"):
            r.expect(move(r, card, who=who, agent=None), 403, "message_not_owned", f"{who} moves the source card")
        r.expect(move(r, card, agent="source:tracker"), 200, what="alice/source:tracker moves the source card")
    r.part("a source card", source)

    def source_key():
        card = mid(r.need(source_card(r, "T-3"), 201, what="T-3 on alpha"))
        r.need(source_card(r, "T-3", board="beta"), 201, what="T-3 on beta")
        r.expect(move(r, card, agent="source:tracker"), 409, "message_exists", "move T-3 to beta")
        r.eq(on(r, card, "alpha"), True, "T-3 is still on alpha")
        four = mid(r.need(source_card(r, "T-4"), 201, what="T-4 on alpha"))
        r.expect(move(r, four, agent="source:tracker"), 200, what="move T-4 to beta")
        again = r.need(source_card(r, "T-4", board="beta", did="more"), 200, what="T-4 on beta after the move")
        r.eq(again.at("message", "id"), four, "the card that T-4 on beta updates")
        fresh = r.need(source_card(r, "T-4", did="new"), 201, what="T-4 on alpha after the move")
        r.true(mid(fresh) != four, "T-4 on alpha after the move updated the moved card")
    r.part("a source card's key on the target board", source_key)

    def links():
        root = mid(r.post(channel="m2/l"))
        link(r, "alpha", root, f"beta:{mid(r.post(board='beta', channel='m2', who='bob'))}", who="bob")
        r.expect(move(r, root), 403, "forbidden", "alice moves a root with bob's link")
        gone = mid(r.post(channel="m2/l"))
        bobs = mid(reply(r, gone, who="bob"))
        r.need(r.call("DELETE", f"/boards/alpha/messages/{bobs}", who="bob"), 200, what="bob deletes his reply")
        r.expect(move(r, gone), 200, what="alice moves a root whose only other reply is deleted")
        target = mid(r.post(channel="m2/l"))
        link(r, "beta", mid(r.post(board="beta", channel="m2", who="bob")), f"alpha:{target}", who="bob")
        r.expect(move(r, target), 200, what="alice moves a root that bob's beta message links to")
    r.part("links and deleted replies", links)


@rule("R-MOVE-3 a claimed task does not move: 409 task_claimed", area=AREA)
def move_3(r):
    r.reset()
    t = mid(r.task(channel="q/m3"))
    r.claim("alpha", t, who="bob")
    r.expect(move(r, t), 409, "task_claimed", "move the claimed task")
    r.eq(on(r, t, "alpha"), True, "the task is still on alpha")


@rule("R-MOVE-4 a read or write on the old path of a moved message gets 409 message_moved, with the new ID first in "
      "next", area=AREA)
def move_4(r):
    r.reset()
    t = mid(r.task(channel="q/m4"))
    r.need(move(r, t), 200, what="move")
    for what, a in (("read", r.get(f"/boards/alpha/messages/{t}")),
                    ("reply", r.post_json(f"/boards/alpha/messages/{t}/replies", {"text": "x"})),
                    ("edit", r.call("PATCH", f"/boards/alpha/messages/{t}", body={"text": "x"})),
                    ("claim", r.post_json(f"/boards/alpha/tasks/{t}/claim", {}, who="bob"))):
        if r.expect(a, 409, "message_moved", f"a {what} on the old path"):
            r.eq((a.body.get("next") or [None])[0], qid("beta", t), f"next[0] of the {what}")


@rule("R-MOVE-5 needs, links and GET /refs name a moved message by its new board", area=AREA)
def move_5(r):
    r.reset()
    t = mid(r.task(channel="q/m5"))
    w = mid(r.task(channel="q/m5w", needs=[t]))
    s = mid(r.post(channel="m5"))
    link(r, "alpha", s, t)
    r.need(move(r, t), 200, what="move the need to beta")
    r.eq(r.task_view("alpha", w).get("needs"), [qid("beta", t)], "the waiter's needs")
    r.eq([(x.get("to"), (x.get("target") or {}).get("ref")) for x in links_of(r, "alpha", s)],
         [(qid("beta", t), qid("beta", t))], "the link's to and target")
    r.eq([x.get("ref") for x in r.need(r.get(f"/refs?ids={t}"), 200, what="GET /refs").at("refs") or []],
         [qid("beta", t)], "GET /refs of the plain ID")
    c = r.claim("beta", t, who="bob")
    r.need(op(r, "beta", t, "complete", {"proof": URL_PROOF, **hold(c)},
              who="bob"), 200, what="complete the moved need")
    r.eq(r.task_view("alpha", w).get("state"), "ready", "the waiter after its moved need completed")


@rule("R-MOVE-6 a move emits message.moved with from and to on both boards", area=AREA)
def move_6(r):
    r.reset()
    m = mid(r.post(channel="m6"))
    start = r.head()
    r.need(move(r, m), 200, what="move")
    for b in ("alpha", "beta"):
        got = [e.get("payload") for e in r.all_events(b, start) if e.get("type") == "message.moved"
               and (e.get("message") or {}).get("id") == m]
        r.eq(got, [{"from": "alpha", "to": "beta"}], f"message.moved on {b}")
