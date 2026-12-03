"""Messages rule tests: ownership and revisions (R-OWN, R-REV)."""
from .kit import mid, rule

AREA = "messages"


def edit(r, m, who="alice", agent=None, **body):
    return r.call("PATCH", f"/boards/alpha/messages/{m}", who=who, agent=agent, body={"text": "edited", **body})


@rule("R-OWN-1 only the author, the author's person or a manager edits; anyone else gets 403 message_not_owned",
      area=AREA)
def own_1(r):
    r.reset()
    m = mid(r.post(channel="o1", agent="claude:a"))
    for who, agent, status, reason in (("alice", "claude:b", 403, "message_not_owned"), ("alice", None, 200, None),
                                       ("bob", None, 403, "message_not_owned"), ("dave", None, 200, None)):
        actor = who + (f"/{agent}" if agent else "")
        r.expect(edit(r, m, who, agent), status, reason, f"{actor} edits alice/claude:a's message")


@rule("R-OWN-2 only the owner, the owner's person or a manager runs an owner operation, else 403 task_not_owned",
      area=AREA)
def own_2(r):
    r.reset()
    t = mid(r.task(channel="q/o2", agent="claude:a"))
    c = r.claim("alpha", t, agent="claude:a")
    r.need(r.call("POST", f"/boards/alpha/tasks/{t}/block", agent="claude:a",
                  body={"reason": "waiting", "epoch": c.at("epoch"), "token": c.at("token")}), 200, what="block")
    r.expect(r.post_json(f"/boards/alpha/tasks/{t}/cancel", {"reason": "no"}, who="bob"), 403, "task_not_owned",
             "bob cancels alice/claude:a's blocked task")
    r.expect(r.post_json(f"/boards/alpha/tasks/{t}/cancel", {"reason": "no"}), 200, what="alice cancels it")


@rule("R-OWN-3 labels need no ownership, and a label change keeps the revision", area=AREA)
def own_3(r):
    r.reset()
    m = mid(r.post(channel="o3"))
    a = r.post_json(f"/boards/alpha/messages/{m}/labels", {"set": {"k": "v"}}, who="bob")
    if r.expect(a, 200, what="bob labels alice's message k=v"):
        r.eq(a.at("message", "revision"), 1, "the revision after the label")


@rule("R-REV-1 revision starts at 1 and counts edits and deletes, not labels or reactions", area=AREA)
def rev_1(r):
    r.reset()
    a = r.post(channel="r1")
    m = mid(a)
    got = [a.at("message", "revision")]
    for what, method, path, body in (("edit", "PATCH", "", {"text": "edited"}),
                                     ("label", "POST", "/labels", {"set": {"k": "v"}}),
                                     ("react", "POST", "/reactions", {"emoji": "+1"}),
                                     ("delete", "DELETE", "", None)):
        kw = {} if body is None else {"body": body}
        got.append(r.need(r.call(method, f"/boards/alpha/messages/{m}{path}", **kw), 200, what=what)
                   .at("message", "revision"))
    r.eq(got, [1, 2, 2, 2, 3], "the revision after post, edit, label, react and delete")


@rule("R-REV-2 an edit with a stale ifRevision gets 409 revision_conflict and changes nothing", area=AREA)
def rev_2(r):
    r.reset()
    m = mid(r.post(channel="r2", text="before"))
    head = r.head()
    r.expect(edit(r, m, ifRevision=7), 409, "revision_conflict", "an edit with ifRevision 7")
    r.eq(r.thread("alpha", m).at("message", "text"), "before", "the text after the refused edit")
    r.eq(r.head(), head, "head after the refused edit")
    a = edit(r, m, ifRevision=1)
    if r.expect(a, 200, what="an edit with ifRevision 1"):
        r.eq(a.at("message", "revision"), 2, "the revision after it")


@rule("R-REV-3 a move with a stale ifRevision gets 409 revision_conflict and the message stays", area=AREA)
def rev_3(r):
    r.reset()
    m = mid(r.post(channel="r3"))
    r.expect(r.post_json(f"/boards/alpha/messages/{m}/move", {"to": "beta", "ifRevision": 5}), 409,
             "revision_conflict", "a move with ifRevision 5")
    r.eq(r.thread("alpha", m).at("message", "id"), m, "the message on alpha after the refused move")


@rule("R-REV-4 edit checks ownership before the revision: 403 message_not_owned, not 409", area=AREA)
def rev_4(r):
    r.reset()
    m = mid(r.post(channel="r4"))
    r.expect(edit(r, m, who="bob", ifRevision=7), 403, "message_not_owned",
             "bob edits alice's message with a stale ifRevision")
