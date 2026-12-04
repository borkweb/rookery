"""Tasks rule tests: handoff cards (R-CARD-1 to R-CARD-4, R-CARD-6, R-CARD-7). R-CARD-5 is covered by R-TASK-3."""
from .kit import URL_PROOF, mid, rule

AREA = "tasks"
CARDS = "/boards/alpha/cards"


def card(r, who="alice", check_request=True, **fields):
    body = {"status": "in-progress", "asked": "a", "did": "d", **fields}
    return r.call("POST", CARDS, who=who, body={k: v for k, v in body.items() if v is not None},
                  check_request=check_request)


def inbox_ids(r, who):
    a = r.need(r.get("/inbox?boards=alpha", who=who), 200, what=f"{who}'s inbox")
    return [x.get("id") for x in a.at("items")]


@rule("R-CARD-1 a card is one waystone-handoff@1 block, its labels and the text [<status>] <did's first line>",
      area=AREA)
def card_1(r):
    r.reset()
    a = card(r, status="needs-decision", question="ship it?", repo="demo")
    if not r.expect(a, 201, what="a needs-decision card with a question and repo demo"):
        return
    r.eq(a.at("message", "labels"), {"waystone.card": "handoff", "waystone.status": "needs-decision",
                                     "waystone.inbox": "open", "repo": "demo"}, "the card's labels")
    r.eq(a.at("message", "text"), "[needs-decision] d", "the card's text")
    r.eq([(b.get("schema"), b.get("version")) for b in a.at("message", "blocks") or []], [("waystone-handoff", 1)],
         "the card's blocks")


@rule("R-CARD-2 a card that breaks its rules gets 422 invalid_card", area=AREA)
def card_2(r):
    r.reset()
    ask = {"status": "needs-decision", "question": "which?"}
    cases = [
        ("no asked", dict(asked=None)),
        ("no did", dict(did=None)),
        ("asked of 2,001 characters", dict(asked="a" * 2001)),
        ("did of 4,001 characters", dict(did="d" * 4001)),
        ("next of 2,001 characters", dict(next="n" * 2001)),
        ("status maybe", dict(status="maybe")),
        ("kind other", dict(ask, kind="other")),
        ("21 proof items", dict(proof=URL_PROOF * 21)),
        ("a blocked card with no question", dict(status="blocked")),
        ("a needs-decision card with no question", dict(status="needs-decision")),
        ("a card with options and no question", dict(options=[{"label": "A"}])),
        ("a card with kind and question \"\"", dict(kind="info", question="")),
        ("an option with no label", dict(ask, options=[{"description": "x"}])),
        ("an option with label \"\"", dict(ask, options=[{"label": ""}])),
        ("a duplicate option label", dict(ask, options=[{"label": "A"}, {"label": "A"}])),
        ("a recommendation that is no option's label", dict(ask, options=[{"label": "A"}], recommendation="B")),
    ]
    for what, fields in cases:
        r.expect(card(r, channel="c2", check_request=False, **fields), 422, "invalid_card", what)
    r.eq(r.threads(channel="c2").at("threads"), [], "the threads of channel c2")


@rule("R-CARD-3 a card with no channel goes to cards/<repo>; with neither, 400 no_repo", area=AREA)
def card_3(r):
    r.reset()
    a = card(r, repo="demo")
    if r.expect(a, 201, what="a card with repo demo and no channel"):
        r.eq(a.at("message", "channel"), "cards/demo", "the card's channel")
    r.expect(card(r), 400, "no_repo", "a card with neither a channel nor a repo")


@rule("R-CARD-4 a card's caller labels follow R-LABEL-2", area=AREA)
def card_4(r):
    r.reset()
    r.expect(card(r, channel="c4", labels={"waystone.source": "tracker"}), 400, "reserved_label",
             "a card with the label waystone.source=tracker")


@rule("R-CARD-6 a card for a person sets waystone.for, and its inbox item is that person's", area=AREA)
def card_6(r):
    r.reset()
    a = card(r, channel="c6", status="needs-decision", question="ship it?", **{"for": "bob"})
    if not r.expect(a, 201, what="alice's needs-decision card for bob"):
        return
    r.eq(a.at("message", "labels").get("waystone.for"), "bob", "the card's waystone.for")
    ref = f"test:alpha:{mid(a)}"
    r.true(ref in inbox_ids(r, "bob"), "bob's inbox does not list the card")
    r.true(ref not in inbox_ids(r, "alice"), "alice's inbox lists the card")


@rule("R-CARD-7 a card's links are made with it; a bad target refuses the whole card", area=AREA)
def card_7(r):
    r.reset()
    target = mid(r.post(board="beta", channel="c7"))
    a = card(r, channel="c7", links=[f"beta:{target}"])
    if r.expect(a, 201, what="a card with links [beta:<id>]"):
        links = r.thread("alpha", mid(a)).at("links")
        r.eq([x.get("to") for x in links or []], [f"test:beta:{target}"], "the links in the card's thread view")
    r.expect(card(r, channel="c7-bad", links=[f"other:beta:{target}"]), 400, "cross_server_reference",
             "a card with links [other:beta:<id>]")
    r.eq(r.threads(channel="c7-bad").at("threads"), [], "the threads of channel c7-bad")

    def cursor():
        # R-EVT-9: a write answers the cursor of the last event it emitted, and a card's link.added events are its own.
        two = [mid(r.post(board="beta", channel="c7c")) for _ in range(2)]
        head = r.head()
        a = card(r, channel="c7c", links=[f"beta:{x}" for x in two])
        if r.expect(a, 201, what="a card with two links"):
            r.eq([e.get("type") for e in r.all_events(after=head)], ["message.posted", "link.added", "link.added"],
                 "the events of the card")
            r.eq(a.at("cursor"), r.head(), "the card's cursor against the head after it")
    r.part("the cursor of a card with links", cursor)
