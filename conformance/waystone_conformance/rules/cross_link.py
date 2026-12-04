"""Cross-board rule tests: links, their targets and stubs, change notices and removal (R-LINK-1 to R-LINK-8)."""
from .kit import EVERY, URL_PROOF, board, mid, rule
from .messages_file import differences, header_differences, same_but_id
from .tasks_inbox import ask_card, inbox
from .tasks_task import hold, op

AREA = "cross-board"
STUB_KEYS = ["board", "id", "ref", "status", "stub"]


def qid(b, m):
    return f"test:{b}:{m}"


def without_carol():
    """alpha, which carol cannot read; beta, which everyone can."""
    return [board("alpha", {"alice": EVERY, "bob": EVERY, "dave": EVERY}), board("beta")]


def link(r, b, source, to, who="alice", agent=None, expect=201, what=None):
    a = r.call("POST", f"/boards/{b}/messages/{source}/links", who=who, agent=agent, body={"to": to})
    if expect is not None:
        r.need(a, expect, what=what or f"{who} links {source} to {to}")
    return a


def unlink(r, b, source, lid, who="alice", agent=None):
    return r.call("DELETE", f"/boards/{b}/messages/{source}/links/{lid}", who=who, agent=agent)


def links_answer(r, b, source, who="alice"):
    return r.need(r.get(f"/boards/{b}/messages/{source}/links", who=who), 200,
                  what=f"{who} lists the links of {source}")


def links_of(r, b, source, who="alice"):
    return links_answer(r, b, source, who).at("links") or []


def target_of(r, b, source, who="alice"):
    """The target of the one link from source, as `who` reads it."""
    got = links_of(r, b, source, who)
    if not r.true(len(got) == 1, f"the links of {source}: {got}"):
        return {}
    return got[0].get("target") or {}


def refs(r, ids, who="alice", expect=200):
    a = r.get(f"/refs?ids={','.join(ids)}", who=who)
    if expect == 200:
        return r.need(a, 200, what=f"{who}'s GET /refs").at("refs") or []
    return a


def notices(r, who="alice"):
    return [x for x in inbox(r, who) if x.get("type") == "link"]


@rule("R-LINK-1 a link is each person's own: the same person again replays it, another person gets a new one, and "
      "a reply cannot be a source", area=AREA)
def link_1(r):
    r.reset()
    a = mid(r.post(channel="l1"))
    b = mid(r.task(board="beta", channel="q/l1"))
    start = r.head()
    first = link(r, "alpha", a, f"beta:{b}").at("link") or {}
    r.eq([first.get(k) for k in ("from", "to", "by")], [qid("alpha", a), qid("beta", b), "alice"],
         "the link's from, to and by")
    r.true(isinstance(first.get("createdAt"), str), f"the link's createdAt: {first.get('createdAt')}")
    again = link(r, "alpha", a, f"beta:{b}", agent="claude:x", expect=200, what="alice/claude:x links the same pair")
    r.eq([again.at("link", "id"), again.at("replayed")], [first.get("id"), True],
         "alice/claude:x's link ID and replayed")
    bobs = link(r, "alpha", a, f"beta:{b}", who="bob", what="bob links the same pair").at("link") or {}
    r.true(bobs.get("id") not in (None, first.get("id")),
           f"bob's link ID: {bobs.get('id')}, alice's: {first.get('id')}")
    added = [e for e in r.all_events("alpha", start) if e.get("type") == "link.added"]
    r.eq(sorted((e.get("payload") or {}).get("link", {}).get("by") for e in added), ["alice", "bob"],
         "the by of each link.added")
    r.claim("beta", b, who="carol")
    for who, lk in (("alice", first), ("bob", bobs)):
        r.eq([x.get("id") for x in notices(r, who)], [qid("alpha", lk.get("id"))], f"{who}'s link notices")

    def from_reply():
        re_ = r.need(r.post_json(f"/boards/alpha/messages/{a}/replies", {"text": "a reply"}), 201, what="reply")
        r.expect(link(r, "alpha", mid(re_), f"beta:{b}", expect=None), 400, "usage", "a link from a reply")
    r.part("a reply as the source", from_reply)


@rule("R-LINK-2 a link's target status is deleted, the task state with lazy expiry, the card status or message",
      area=AREA)
def link_2(r):
    r.reset()

    def status(source):
        return target_of(r, "alpha", source).get("status")

    def task():
        s, t = mid(r.post(channel="l2")), mid(r.task(board="beta", channel="q/l2"))
        link(r, "alpha", s, f"beta:{t}")
        r.eq(status(s), "ready", "the status of a ready task")
        r.claim("beta", t, who="bob", leaseMs=60000)
        r.eq(status(s), "claimed", "the status after the claim")
        head = r.head()
        r.advance(61000)
        r.eq(status(s), "ready", "the status after the lease lapsed")
        r.eq(r.head(), head, "the head after the lapse and the reads")

    def card():
        s, c = mid(r.post(channel="l2c")), mid(ask_card(r, channel="l2c/card"))
        link(r, "alpha", s, c)
        r.eq(status(s), "needs-decision", "the status of a needs-decision card")

    def message():
        s, m = mid(r.post(channel="l2m")), mid(r.post(board="beta", channel="l2m"))
        link(r, "alpha", s, f"beta:{m}")
        r.eq(status(s), "message", "the status of a plain message")
        r.need(r.call("DELETE", f"/boards/beta/messages/{m}"), 200, what="delete the target")
        r.eq(status(s), "deleted", "the status of a deleted message")

    for name, fn in (("a task", task), ("a card", card), ("a message", message)):
        r.part(name, fn)


@rule("R-LINK-3 a reader of the target's board gets the full target: stub false, kind, the message and the task",
      area=AREA)
def link_3(r):
    r.reset()
    t = mid(r.task(board="beta", channel="q/l3"))
    c = mid(ask_card(r, channel="l3/card"))
    m = mid(r.post(board="beta", channel="l3"))
    for kind, b, target in (("task", "beta", t), ("card", "alpha", c), ("message", "beta", m)):
        def check(kind=kind, b=b, target=target):
            s = mid(r.post(channel=f"l3/{kind}"))
            link(r, "alpha", s, f"{b}:{target}")
            got = target_of(r, "alpha", s)
            view = r.thread(b, target)
            r.eq([got.get("stub"), got.get("kind")], [False, kind], f"the {kind}'s stub and kind")
            r.eq(len(got.get("message") or {}), 14, f"the number of keys of the {kind}'s message")
            r.eq(got.get("message"), view.at("message"), f"the {kind}'s message against its thread view")
            r.eq(got.get("task"), (view.body or {}).get("task"), f"the {kind}'s task against its thread view")
        r.part(f"a {kind}", check)


@rule("R-LINK-4 a person who cannot read the target's board gets exactly the five stub keys, which say nothing "
      "else about the target", area=AREA)
def link_4(r):
    r.reset(boards=without_carol())
    s = mid(r.post(board="beta", channel="l4", who="carol"))
    x = mid(r.task(channel="q/l4", text="a long secret: the launch is on Friday", who="bob", labels={"team": "red"}))
    r.need(r.post_json(f"/boards/alpha/messages/{x}/replies", {"text": "more"}, who="bob"), 201, what="reply")
    link(r, "beta", s, f"alpha:{x}", who="carol")
    got = target_of(r, "beta", s, who="carol")
    r.eq(sorted(got), STUB_KEYS, "the keys of carol's target")
    r.eq([got.get("ref"), got.get("stub"), got.get("status")], [qid("alpha", x), True, "ready"],
         "the stub's ref, stub and status")
    # D-42: up to its ID, the stub of bob's task must be the stub of any other ready task of alpha, and the headers of
    # carol's link list must be the headers of her lists of links to those tasks.
    y, z = (mid(r.task(channel="q/l4", text=f"plain {n}")) for n in (1, 2))
    sources = []
    for target in (y, y, z):
        o = mid(r.post(board="beta", channel="l4", who="carol"))
        link(r, "beta", o, f"alpha:{target}", who="carol")
        sources.append((o, target))
    lists = [(links_answer(r, "beta", o, "carol"), [o, t]) for o, t in [(s, x)] + sources]
    stubs = [(((a.at("links") or [{}])[0] or {}).get("target") or {}, ids) for a, ids in lists]
    found = differences(*(same_but_id(stub, ids[1]) for stub, ids in stubs))
    found += header_differences(lists[0][0], lists[0][1], lists[1:])
    r.true(not found, "carol's stub of bob's task against her stubs of other ready tasks, IDs masked: "
           + "; ".join(found))


@rule("R-LINK-5 GET /refs answers one target per ID in the order asked, full or stub, and 404 for an unknown ID",
      area=AREA)
def link_5(r):
    r.reset(boards=without_carol())
    a = mid(r.task(channel="q/l5"))
    b = mid(r.post(board="beta", channel="l5"))
    got = refs(r, [qid("alpha", a), f"beta:{b}"], who="carol")
    r.eq([(x.get("id"), x.get("stub")) for x in got], [(a, True), (b, False)], "carol's refs of A and B")
    got = refs(r, [f"beta:{b}", qid("alpha", a)], who="carol")
    r.eq([x.get("id") for x in got], [b, a], "carol's refs of B and A, in that order")
    unknown = "msg_" + "0" * 19 + "9"
    r.expect(refs(r, [f"beta:{b}", f"beta:{unknown}"], who="carol", expect=None), 404, "message_not_found",
             "GET /refs with an unknown ID")
    r.expect(refs(r, [f"beta:{b}", ""], who="carol", expect=None), 400, "usage", "GET /refs with an empty entry last")


@rule("R-LINK-6 GET /events?ids= returns a thread's events from every board, as stubs with an empty payload on a "
      "board the person cannot read", area=AREA)
def link_6(r):
    r.reset(boards=without_carol())
    a = mid(r.task(channel="q/l6"))
    start = r.head(who="carol")
    r.claim("alpha", a, who="bob")
    r.need(r.post_json(f"/boards/alpha/messages/{a}/replies", {"text": "on it"}, who="bob"), 201, what="reply")
    mine = {e.get("type"): e for e in r.events(f"ids={qid('alpha', a)}&after={start}").at("events") or []}
    theirs = r.events(f"ids={qid('alpha', a)}&after={start}", who="carol").at("events") or []
    r.eq([e.get("type") for e in theirs], ["task.claimed", "message.posted"],
         "the types of carol's events, the reply's included")
    r.eq([e.get("type") for e in theirs], list(mine), "the types of carol's events, against alice's")
    for e in theirs:
        kind = e.get("type")
        r.eq(sorted(e), sorted((set(mine.get(kind) or {}) - {"message"}) | {"stub"}),
             f"the keys of carol's {kind}")
        r.eq(e.get("payload"), {}, f"the payload of carol's {kind}")
        r.eq(sorted(e.get("stub") or {}), STUB_KEYS, f"the keys of the stub of carol's {kind}")
    claimed = [e for e in theirs if e.get("type") == "task.claimed"]
    if r.true(claimed, "carol gets no task.claimed"):
        r.eq((claimed[0].get("stub") or {}).get("status"), "claimed", "the stub status of task.claimed")


@rule("R-LINK-7 a link notice opens or is replaced on a recorded status change, not on an unrecorded lapse, and "
      "resolve closes it", area=AREA)
def link_7(r):
    r.reset()
    s = mid(r.post(channel="l7"))
    b = mid(r.task(channel="q/l7"))
    lid = link(r, "alpha", s, b).at("link", "id")
    c = r.claim("alpha", b, who="bob")
    r.need(op(r, "alpha", b, "complete", {"proof": URL_PROOF, **hold(c)},
              who="bob"), 200, what="complete B")
    got = notices(r)
    if r.eq(len(got), 1, "the number of alice's link notices"):
        r.eq([got[0].get("previousStatus"), ((got[0].get("link") or {}).get("target") or {}).get("status")],
             ["claimed", "completed"], "the notice's previousStatus and status")
    r.need(r.post_json(f"/boards/alpha/links/{lid}/resolve", {"dismiss": True}), 200, what="alice resolves the notice")
    r.eq(notices(r), [], "alice's link notices after resolve")
    unknown = "lnk_" + "0" * 19 + "9"
    r.expect(r.post_json(f"/boards/alpha/links/{unknown}/resolve", {"dismiss": True}), 404, "link_not_found",
             "resolve an unknown link")

    s2, t = mid(r.post(channel="l7b")), mid(r.task(channel="q/l7b"))
    link(r, "alpha", s2, t)
    r.claim("alpha", t, who="bob", leaseMs=60000)
    r.eq([x.get("previousStatus") for x in notices(r)], ["ready"], "the notice after the claim")
    head = r.head()
    r.advance(61000)
    r.eq([x.get("status") for x in refs(r, [t])], ["ready"], "GET /refs after the lapse")
    r.eq([(x.get("previousStatus"), ((x.get("link") or {}).get("target") or {}).get("status")) for x in notices(r)],
         [("ready", "claimed")], "the notice's previousStatus and status after the unrecorded lapse")
    r.eq([(((x.get("link") or {}).get("target") or {}).get("task") or {}).get("state") for x in notices(r)],
         ["claimed"], "the notice's target task state after the unrecorded lapse")
    r.eq(r.head(), head, "the head after the lapse and the reads")
    r.post(channel="l7c")
    got = notices(r)
    r.eq([(x.get("previousStatus"), ((x.get("link") or {}).get("target") or {}).get("status")) for x in got],
         [("claimed", "ready")], "the notice after a post records the expiry")


@rule("R-LINK-8 only the link's creator, the creator's person acting directly or a manager removes a link; anyone "
      "else gets 403 message_not_owned, after 404 link_not_found", area=AREA)
def link_8(r):
    r.reset()
    a = mid(r.post(channel="l8"))
    b = mid(r.post(board="beta", channel="l8"))
    lid = link(r, "alpha", a, f"beta:{b}").at("link", "id")
    r.expect(unlink(r, "alpha", a, lid, who="bob"), 403, "message_not_owned", "bob removes alice's link")
    r.expect(unlink(r, "alpha", a, lid, agent="claude:x"), 403, "message_not_owned",
             "alice/claude:x removes alice's link")
    r.eq([x.get("id") for x in links_of(r, "alpha", a)], [lid], "the links after the refused removals")
    start = r.head()
    r.expect(unlink(r, "alpha", a, lid, who="dave"), 200, what="dave, with manage, removes the link")
    removed = [e for e in r.all_events("alpha", start) if e.get("type") == "link.removed"]
    r.eq([((e.get("payload") or {}).get("link") or {}).get("id") for e in removed], [lid], "the link.removed events")
    mine = link(r, "alpha", a, f"beta:{b}").at("link", "id")
    bobs = link(r, "alpha", a, f"beta:{b}", who="bob").at("link", "id")
    r.expect(unlink(r, "alpha", a, bobs), 403, "message_not_owned", "alice, the root's author, removes bob's link")
    r.eq(sorted(x.get("by") for x in r.thread("alpha", a).at("links") or []), ["alice", "bob"],
         "the by of each link in the thread view")
    r.expect(unlink(r, "alpha", a, mine), 200, what="alice removes her own link")
    r.expect(unlink(r, "alpha", a, mine), 404, "link_not_found", "alice removes it again")
    r.expect(unlink(r, "alpha", a, mine, who="bob"), 404, "link_not_found", "bob removes the removed link")
