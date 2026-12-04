"""Tasks rule tests: the inbox, its items and resolve (R-INBOX-1 to R-INBOX-10)."""
from .kit import EVERY, board, mid, rule
from .tasks_task import hold, op

AREA = "tasks"


def ask_card(r, channel="i", who="alice", **fields):
    a = r.call("POST", "/boards/alpha/cards", who=who,
               body={"status": "needs-decision", "asked": "a", "did": "d", "question": "which?", "channel": channel,
                     **fields})
    return r.need(a, 201, what="a needs-decision card")


def inbox(r, who="alice", query=""):
    return r.need(r.get(f"/inbox?boards=alpha{query}", who=who), 200, what=f"{who}'s inbox").at("items") or []


def resolve(r, m, body, who="alice", agent=None):
    return r.call("POST", f"/boards/alpha/messages/{m}/resolve", who=who, agent=agent, body=body)


def person_blocked(r, channel, who="alice", agent=None):
    """A task of alice's, claimed by `who` and blocked with kind person."""
    t = mid(r.task(channel=channel))
    c = r.claim("alpha", t, who=who, agent=agent)
    r.need(op(r, "alpha", t, "block", {"reason": "need a token", "kind": "person", **hold(c)}, who=who,
              agent=agent), 200, what="block with kind person")
    return t


def linked_notice(r, channel):
    """alice links a message to a task, and the task is then claimed: a link notice for alice. Returns its ID."""
    source = mid(r.post(channel=channel))
    target = mid(r.task(channel=f"q/{channel}"))
    a = r.need(r.post_json(f"/boards/alpha/messages/{source}/links", {"to": target}), 201, what="link add")
    r.claim("alpha", target, who="bob")
    return a.at("link", "id")


def reply_texts(r, m):
    return [x.get("text") for x in r.thread("alpha", m).at("replies") or []]


@rule("R-INBOX-1 the inbox lists the person's open card, task, stuck and link items, once each", area=AREA)
def inbox_1(r):
    """Each item is made in its own part, so a write route the server does not serve leaves the other items checked."""
    r.reset()
    made = []

    def stuck():
        need = mid(r.task(channel="q/i1-need"))
        r.task(channel="q/i1", needs=[need])
        r.need(op(r, "alpha", need, "cancel", {"reason": "dropped"}), 200, what="cancel the need")

    for kind, fn in (("card", lambda: ask_card(r)), ("task", lambda: person_blocked(r, "q/i1")), ("stuck", stuck),
                     ("link", lambda: linked_notice(r, "i1"))):
        def make(kind=kind, fn=fn):
            fn()
            made.append(kind)
        r.part(f"the {kind} item", make)
    r.eq(sorted(x.get("type") for x in inbox(r)), sorted(made), "the types in alice's inbox")
    r.eq(inbox(r, "bob"), [], "bob's inbox")


@rule("R-INBOX-2 a task item is for the owner's person, whoever blocked it", area=AREA)
def inbox_2(r):
    r.reset()
    t = person_blocked(r, "q/i2", who="bob", agent="claude:x")
    ref = f"test:alpha:{t}"
    r.true(ref in [x.get("id") for x in inbox(r)], "alice's inbox does not list the task bob/claude:x blocked")
    r.true(ref not in [x.get("id") for x in inbox(r, "bob")], "bob's inbox lists alice's task")


@rule("R-INBOX-3 the repo filter keeps the items whose message has repo=<slug>", area=AREA)
def inbox_3(r):
    r.reset()
    a = mid(ask_card(r, repo="a"))
    ask_card(r, repo="b")
    r.eq([x.get("id") for x in inbox(r, query="&repo=a")], [f"test:alpha:{a}"], "the inbox with repo=a")


@rule("R-INBOX-4 resolving a card writes the answer and sets waystone.inbox=done, and waystone.choice for an option",
      area=AREA)
def inbox_4(r):
    r.reset()
    options = [{"label": "A"}, {"label": "B"}]
    for answer, choice in (("B", "B"), ("maybe", None)):
        def case(answer=answer, choice=choice):
            m = mid(ask_card(r, options=options))
            start = r.head()
            r.need(resolve(r, m, {"answer": answer}), 200, what=f"resolve with answer {answer}")
            r.eq(reply_texts(r, m), [answer], "the card's replies")
            labels = r.thread("alpha", m).at("message", "labels")
            r.eq((labels.get("waystone.inbox"), labels.get("waystone.choice")), ("done", choice),
                 "waystone.inbox and waystone.choice")
            changed = [e for e in r.all_events(after=start) if e.get("type") == "labels.changed"]
            r.eq(len(changed), 1, "labels.changed events")
        r.part(f"answer {answer}", case)


@rule("R-INBOX-5 resolving a person-blocked task unblocks it, then writes the reply", area=AREA)
def inbox_5(r):
    r.reset()
    t = person_blocked(r, "q/i5")
    start = r.head()
    r.need(resolve(r, t, {"answer": "token is X"}), 200, what="resolve the blocked task")
    r.eq([e.get("type") for e in r.all_events(after=start)], ["task.unblocked", "task.ready", "message.posted"],
         "the events of the resolve")


@rule("R-INBOX-6 dismiss closes the item with the reply Dismissed: <note>", area=AREA)
def inbox_6(r):
    r.reset()
    m = mid(ask_card(r))
    r.need(resolve(r, m, {"dismiss": True, "note": "dupe"}), 200, what="dismiss with note dupe")
    r.eq(reply_texts(r, m), ["Dismissed: dupe"], "the card's replies")
    r.eq(r.thread("alpha", m).at("message", "labels").get("waystone.inbox"), "done", "waystone.inbox")

    def link_notice():
        # The usage error holds on the link notice route too, and comes before link_not_found (errors.md).
        lid = linked_notice(r, "i6")
        for what, x in (("the notice", lid), ("an unknown link", "lnk_nosuchlink0")):
            r.expect(r.call("POST", f"/boards/alpha/links/{x}/resolve", body={}), 400, "usage",
                     f"resolve {what} with neither answer nor dismiss")
        r.eq(len([x for x in inbox(r) if x.get("type") == "link"]), 1, "alice's link items after the refusals")
    r.part("a link notice", link_notice)


@rule("R-INBOX-7 only the item's person or a person with resolve may resolve it", area=AREA)
def inbox_7(r):
    r.reset(boards=[board("alpha", {"*": ["read", "write", "claim"], "dave": EVERY})])
    m = mid(ask_card(r))
    r.expect(resolve(r, m, {"answer": "x"}, who="bob"), 403, "forbidden", "bob resolves alice's card")
    r.expect(resolve(r, m, {"answer": "x"}, who="dave"), 200, what="dave, with resolve, resolves alice's card")


@rule("R-INBOX-8 resolve is made by the person acting directly; an agent gets 403 as_required", area=AREA)
def inbox_8(r):
    r.reset()
    m = mid(ask_card(r))
    r.expect(resolve(r, m, {"answer": "x"}, agent="claude:x"), 403, "as_required", "alice/claude:x resolves")
    r.expect(resolve(r, m, {"answer": "x"}), 200, what="alice resolves")


@rule("R-INBOX-9 resolving an item that waits on nobody gets 422 invalid_card", area=AREA)
def inbox_9(r):
    r.reset()
    r.expect(resolve(r, mid(r.post(channel="i9")), {"answer": "x"}), 422, "invalid_card", "resolve a plain message")
    m = mid(ask_card(r))
    r.need(resolve(r, m, {"answer": "x"}), 200, what="resolve the card")
    r.expect(resolve(r, m, {"answer": "x"}), 422, "invalid_card", "resolve the card again")


@rule("R-INBOX-10 a link notice is resolved only by its person, acting directly", area=AREA)
def inbox_10(r):
    r.reset()
    lid = linked_notice(r, "i10")
    path = f"/boards/alpha/links/{lid}/resolve"
    r.expect(r.call("POST", path, agent="claude:x", body={"dismiss": True}), 403, "as_required",
             "alice/claude:x resolves the notice")
    r.expect(r.call("POST", path, who="dave", body={"dismiss": True}), 403, "forbidden",
             "dave, with resolve and manage, resolves the notice")
    r.expect(r.call("POST", path, body={"dismiss": True}), 200, what="alice resolves the notice")
    r.eq([x for x in inbox(r) if x.get("type") == "link"], [], "the link items in alice's inbox")
