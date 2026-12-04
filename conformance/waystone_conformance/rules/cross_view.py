"""Cross-board rule tests: board counts, task history and backlinks (R-VIEW-1 to R-VIEW-3)."""
from .cross_link import STUB_KEYS, link, qid, without_carol
from .kit import EVERY, URL_PROOF, board, mid, rule
from .messages_file import differences, header_differences, headers_of, masked, same_but_id
from .tasks_inbox import ask_card
from .tasks_task import hold, op

AREA = "cross-board"
WEEK = 604800000
NO_CAROL = {"alice": EVERY, "bob": EVERY, "dave": EVERY}


def same_as_other_boards(r, theirs, name, others, what):
    """D-42: carol's answer about a board that holds things, against her answers about boards that hold nothing (two
    about one board and one about another), each with its own board name masked."""
    bodies = [same_but_id(a.body, n) for a, n in others]
    found = differences(same_but_id(theirs.body, name), *bodies)
    found += [f"header {x}" for x in differences(headers_of(theirs, name), *(headers_of(a, n) for a, n in others))]
    r.true(not found, f"{what}, board names masked: " + "; ".join(found))


@rule("R-VIEW-1 counts show each task state as reads do, a lapse counted and not recorded, and the open cards; a "
      "non-reader's 403 says nothing of the board", area=AREA)
def view_1(r):
    r.reset(boards=[board("alpha", NO_CAROL), board("beta"), board("gamma", NO_CAROL), board("delta", NO_CAROL)])
    a, b = mid(r.task(channel="q/v1")), mid(r.task(channel="q/v1"))
    r.task(channel="q/v1")
    r.claim("alpha", a, who="bob", leaseMs=60000)
    r.need(op(r, "alpha", b, "block", {"reason": "x", **hold(r.claim("alpha", b, who="bob"))}, who="bob"), 200,
           what="block b")
    ask_card(r, channel="v1")
    gone = mid(ask_card(r, channel="v1/gone"))
    r.need(r.call("DELETE", f"/boards/alpha/messages/{gone}"), 200, what="delete an open card")

    def counts(what):
        got = r.need(r.get("/boards/alpha/counts"), 200, what=what)
        return got.at("board"), got.at("tasks"), got.at("cards")

    zero = dict.fromkeys(("waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"), 0)
    r.eq(counts("the counts"), ("alpha", {**zero, "ready": 1, "claimed": 1, "blocked": 1}, {"open": 1}),
         "the board, task counts and card counts")
    head = r.head()
    r.advance(61000)
    r.eq(counts("the counts after the lapse")[1], {**zero, "ready": 2, "blocked": 1}, "the task counts after the lapse")
    r.eq(r.head(), head, "the head after the lapse and the counts")

    def hidden():
        theirs = r.call("GET", "/boards/alpha/counts", who="carol")
        r.expect(theirs, 403, "forbidden", "carol's counts of alpha")
        others = [(r.call("GET", f"/boards/{n}/counts", who="carol"), n) for n in ("gamma", "gamma", "delta")]
        same_as_other_boards(r, theirs, "alpha", others,
                             "carol's 403 for alpha's counts against her 403s for boards that hold nothing")
    r.part("carol, who cannot read alpha", hidden)


NO_SUCH = "msg_nosuchmessage0"


def same_403(r, theirs, x, ask, what):
    """D-42: carol's 403 about an ID that exists against her 403s about IDs that do not (two about one, one about
    another), each masked by its own ID, body and headers."""
    others = [(ask(y), y) for y in (NO_SUCH, NO_SUCH, "msg_nosuchmessage1")]
    for a, y in [(theirs, x)] + others:
        r.expect(a, 403, "forbidden", f"{what} of {y}")
    found = differences(masked(theirs.body, [x]), *(masked(a.body, [y]) for a, y in others))
    found += header_differences(theirs, [x], [(a, [y]) for a, y in others])
    r.true(not found, f"{what} of an ID that exists against IDs that do not, IDs masked: " + "; ".join(found))


def history(r, t, query="", expect=200, what="the history", who="alice"):
    a = r.get(f"/boards/alpha/tasks/{t}/history{query}", who=who)
    if expect is not None:
        r.need(a, expect, what=what)
    return a


@rule("R-VIEW-2 a task's history is its thread's events, oldest first and paged, as GET /events?ids= shows them; "
      "truncated once an event of the thread was pruned", area=AREA)
def view_2(r):
    def whole():
        r.reset()
        t = mid(r.task(channel="q/v2"))
        c = r.claim("alpha", t)
        r.need(op(r, "alpha", t, "renew", hold(c)), 200, what="renew")
        r.need(op(r, "alpha", t, "complete", {"proof": URL_PROOF, **hold(c)}), 200, what="complete")
        got = history(r, t)
        types = ["task.created", "task.ready", "task.claimed", "task.renewed", "message.posted", "task.completed"]
        r.eq([e.get("type") for e in got.at("events") or []], types, "the history's event types")
        r.eq([got.at("more"), got.at("truncated")], [False, False], "the history's more and truncated")
        r.eq(got.at("events"), r.events(f"ids={qid('alpha', t)}").at("events"), "the history against GET /events?ids=")
        first = history(r, t, "?limit=2")
        r.eq([[e.get("type") for e in first.at("events") or []], first.at("more")], [types[:2], True],
             "the first page of two")
        rest = history(r, t, f"?after={first.at('cursor')}")
        r.eq([e.get("type") for e in rest.at("events") or []], types[2:], "the page after the first")
        m = mid(r.post(channel="v2"))
        r.expect(history(r, m, expect=None), 404, "message_not_found", "the history of a message that is no task")
    r.part("a task's whole history", whole)

    def pruned():
        r.reset(eventRetentionMs=WEEK)
        t = mid(r.task(channel="q/v2"))
        r.advance(8 * 86400000)
        r.post(channel="v2")
        r.need(r.call("POST", "/test/prune", who="control", body={}), 200, what="prune")
        r.eq(history(r, t).at("truncated"), True, "truncated after the task's events were pruned")
    r.part("a task whose events were pruned", pruned)

    def non_reader():
        # R-PREC-1: permission comes before the target, so a missing ID gets the same 403 as a task.
        r.reset(boards=without_carol())
        t = mid(r.task(channel="q/v2"))

        def ask(x):
            return history(r, x, expect=None, who="carol")
        same_403(r, ask(t), t, ask, "carol's history")
    r.part("a person who cannot read the board", non_reader)

    def older_root():
        r.reset(eventRetentionMs=WEEK)
        root = mid(r.post(channel="v2"))
        r.advance(8 * 86400000)
        r.need(r.post_json("/boards/alpha/tasks", {"root": root}), 201, what="a task from the old root")
        r.need(r.call("POST", "/test/prune", who="control", body={}), 200, what="prune")
        got = history(r, root)
        r.eq(got.at("truncated"), True, "truncated after the root's message.posted was pruned")
        r.eq([e.get("type") for e in got.at("events") or []][-2:], ["task.created", "task.ready"],
             "the events that remain")
    r.part("a task made from a root whose events were pruned", older_root)


def backlinks(r, b, m, who="alice", query="", expect=200):
    a = r.get(f"/boards/{b}/messages/{m}/backlinks{query}", who=who)
    if expect is not None:
        r.need(a, expect, what=f"{who}'s backlinks of {m}{query}")
    return a


@rule("R-VIEW-3 backlinks list the links to a message from any board, oldest first and paged; a non-reader of the "
      "source board gets no link and a stub that says nothing else", area=AREA)
def view_3(r):
    r.reset(boards=without_carol())

    def line():
        m = mid(r.post(board="beta", channel="v3", who="carol"))
        t = mid(r.task(channel="q/v3"))
        lid = link(r, "alpha", t, f"beta:{m}").at("link", "id")
        got = backlinks(r, "beta", m, who="bob")
        items = got.at("backlinks") or []
        if r.eq(len(items), 1, "the number of bob's backlinks"):
            r.eq((items[0].get("link") or {}).get("id"), lid, "the link of bob's backlink")
            source = items[0].get("source") or {}
            r.eq([source.get("stub"), source.get("kind"), source.get("message")],
                 [False, "task", r.thread("alpha", t).at("message")], "the source of bob's backlink")
        r.eq(got.at("next"), None, "the next of bob's backlinks")
        items = backlinks(r, "beta", m, who="carol").at("backlinks") or []
        if r.eq(len(items), 1, "the number of carol's backlinks"):
            r.eq(items[0].get("link"), None, "the link of carol's backlink")
            source = items[0].get("source") or {}
            r.eq(sorted(source), STUB_KEYS, "the keys of the source of carol's backlink")
            r.eq([source.get("ref"), source.get("status")], [qid("alpha", t), "ready"], "the stub's ref and status")
        r.expect(backlinks(r, "alpha", t, who="carol", expect=None), 403, "forbidden",
                 "carol's backlinks of an alpha message")
    r.part("the Test line", line)

    def pages():
        m = mid(r.post(board="beta", channel="v3/p"))
        ids = []
        for n in range(3):
            s = mid(r.post(board="beta", channel="v3/p", text=f"source {n}"))
            ids.append(link(r, "beta", s, f"beta:{m}").at("link", "id"))
        first = backlinks(r, "beta", m, query="?limit=2")
        r.eq([(x.get("link") or {}).get("id") for x in first.at("backlinks") or []], ids[:2], "the first page of two")
        token = first.at("next")
        if r.true(isinstance(token, str), f"the first page's next: {token!r}"):
            s = mid(r.post(board="beta", channel="v3/p", text="a later source"))
            later = link(r, "beta", s, f"beta:{m}").at("link", "id")
            rest = backlinks(r, "beta", m, query=f"?limit=2&page={token}")
            r.eq([(x.get("link") or {}).get("id") for x in rest.at("backlinks") or []], [ids[2], later],
                 "the page after the first, with the link made between the pages")
            r.eq(rest.at("next"), None, "the last page's next")
        r.expect(backlinks(r, "beta", m, query="?page=never-issued", expect=None), 400, "usage",
                 "a page token the server never issued")
    r.part("pages", pages)

    def same_stubs():
        # D-42: up to its ID, carol's item for bob's labelled task with a reply, linked by bob, equals her items for
        # alice's plain tasks, linked by alice.
        m = mid(r.post(board="beta", channel="v3/d", who="carol"))
        x = mid(r.task(channel="q/v3", text="the launch is on Friday", who="bob", labels={"team": "red"}))
        r.need(r.post_json(f"/boards/alpha/messages/{x}/replies", {"text": "more"}, who="bob"), 201, what="reply")
        link(r, "alpha", x, f"beta:{m}", who="bob")
        y, z = (mid(r.task(channel="q/v3", text=f"plain {n}")) for n in (1, 2))
        for target in (y, z):
            link(r, "alpha", target, f"beta:{m}")
        one, two = (backlinks(r, "beta", m, who="carol").at("backlinks") or [] for _ in range(2))
        if r.eq([len(one), len(two)], [3, 3], "the number of carol's backlinks, read twice"):
            found = differences(same_but_id(one[0], x), same_but_id(one[1], y), same_but_id(two[1], y),
                                same_but_id(one[2], z))
            r.true(not found, "carol's backlink from bob's task against her backlinks from plain tasks, IDs masked: "
                   + "; ".join(found))
    r.part("stubs that say nothing else", same_stubs)

    def same_answers():
        # D-42 on the whole answer, headers included: carol's backlinks of a message that only bob's labelled task
        # with a reply links to, against her backlinks of messages that only alice's plain tasks link to (one of them
        # read twice). Each answer is masked by its message's ID and its source's ID.
        x = mid(r.task(channel="q/v3a", text="the launch is on Friday", who="bob", labels={"team": "red"}))
        r.need(r.post_json(f"/boards/alpha/messages/{x}/replies", {"text": "more"}, who="bob"), 201, what="reply")
        y, z = (mid(r.task(channel="q/v3a", text=f"plain {n}")) for n in (1, 2))
        pairs = []
        for source, who in ((x, "bob"), (y, "alice"), (z, "alice")):
            m = mid(r.post(board="beta", channel="v3/a", who="carol"))
            link(r, "alpha", source, f"beta:{m}", who=who)
            pairs.append((m, source))
        reads = [(backlinks(r, "beta", m, who="carol"), [m, s]) for m, s in (pairs[0], pairs[1], pairs[1], pairs[2])]
        found = differences(*(masked(a.body, ids) for a, ids in reads))
        found += header_differences(reads[0][0], reads[0][1], reads[1:])
        r.true(not found, "carol's backlinks of a message that bob's task links to against her backlinks of messages "
               "that plain tasks link to, IDs masked: " + "; ".join(found))
    r.part("whole answers", same_answers)

    def non_reader():
        # R-PREC-1: permission comes before the target, so a missing ID gets the same 403 as a message.
        m = mid(r.post(channel="v3/n"))

        def ask(x):
            return backlinks(r, "alpha", x, who="carol", expect=None)
        same_403(r, ask(m), m, ask, "carol's backlinks")
    r.part("a person who cannot read the board", non_reader)
