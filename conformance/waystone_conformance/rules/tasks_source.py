"""Tasks rule tests: source cards, their key, actor, guard, close and inbox items (R-SOURCE-1 to R-SOURCE-7)."""
import json

from .core_ids import MCP_HEADERS, MCP_INIT
from .kit import mid, rule

AREA = "tasks"
TRACKER = "source:tracker"
CARDS = "/boards/alpha/cards"


def source_card(r, ref="T-1", agent=TRACKER, board="alpha", check_request=True, key=None, **fields):
    body = {"status": "in-progress", "asked": "a", "did": "d", "channel": "s", "source": "tracker", "sourceRef": ref,
            **fields}
    return r.call("POST", f"/boards/{board}/cards", agent=agent, body={k: v for k, v in body.items() if v is not None},
                  check_request=check_request, key=key)


def decision(r, ref="T-1", **fields):
    """alice's needs-decision source card with the options A and B."""
    a = source_card(r, ref, status="needs-decision", question="which?", options=[{"label": "A"}, {"label": "B"}],
                    **fields)
    return r.need(a, 201, what="alice/source:tracker writes a needs-decision source card")


def mcp_tool(r, name, arguments):
    """One tool call in a new MCP session as alice: the tool result, or {} when a step failed."""
    a = r.need(r.call("POST", "/mcp", body=MCP_INIT, version=None, headers=MCP_HEADERS), 200, what="MCP initialize")
    session = a.header("Mcp-Session-Id")
    if not r.true(bool(session), "MCP initialize: no Mcp-Session-Id"):
        return {}
    h = {**MCP_HEADERS, "Mcp-Session-Id": session}
    r.need(r.call("POST", "/mcp", body={"jsonrpc": "2.0", "method": "notifications/initialized"}, version=None,
                  headers=h), 202, what="MCP notifications/initialized")
    call = {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": name, "arguments": arguments}}
    a = r.need(r.call("POST", "/mcp", body=call, version=None, headers=h), 200, what=f"MCP {name}")
    return (a.body or {}).get("result") or {} if isinstance(a.body, dict) else {}


def tool_text(result):
    content = result.get("content") or [{}]
    return content[0].get("text") or ""


def labels_of(r, m):
    return r.thread("alpha", m).at("message", "labels") or {}


@rule("R-SOURCE-1 a source card is keyed by (board, source, sourceRef) and carries the reserved source labels",
      area=AREA)
def source_1(r):
    r.reset()
    a = source_card(r)
    if r.expect(a, 201, what="alice/source:tracker writes a card with source tracker and sourceRef T-1"):
        labels = a.at("message", "labels")
        r.eq((labels.get("waystone.source"), labels.get("waystone.source-ref")), ("tracker", "T-1"),
             "waystone.source and waystone.source-ref")
    r.expect(source_card(r, source="Tracker", check_request=False), 400, "invalid_label", "source Tracker")
    r.expect(source_card(r, sourceRef=None, check_request=False), 400, "usage", "source with no sourceRef")
    other = source_card(r, board="beta")
    if r.expect(other, 201, what="the same key on beta") and a.status == 201:
        r.true(mid(other) != mid(a), "the same key on beta gave the alpha card")
    r.expect(r.post(channel="s1", labels={"waystone.source-ref": "T-1"}, expect=None), 400, "reserved_label",
             "a post with the label waystone.source-ref=T-1")


@rule("R-SOURCE-2 a source card's key updates its card: unchanged content replays, a change edits in place",
      area=AREA)
def source_2(r):
    r.reset()
    first = r.need(source_card(r), 201, what="the card of R-SOURCE-1, in-progress")
    head = r.head()
    again = source_card(r)
    if r.expect(again, 200, what="the same card again"):
        r.eq((again.body.get("replayed"), mid(again)), (True, mid(first)), "replayed and the ID")
    r.eq(r.head(), head, "the head after the same card")
    changed = source_card(r, status="blocked", question="which?", channel="other/place")
    if r.expect(changed, 200, what="the card with status blocked, a question and channel other/place"):
        labels = changed.at("message", "labels")
        r.eq((mid(changed), changed.at("message", "revision"), labels.get("waystone.status"),
              labels.get("waystone.inbox"), changed.at("message", "channel")),
             (mid(first), 2, "blocked", "open", "s"), "the ID, revision, waystone.status, waystone.inbox and channel")
    r.eq([e.get("type") for e in r.all_events(after=head)], ["message.edited"], "the events after the change")

    def links():
        # SQ-2: a card's links are content. The same card with a new link is a change: it is no replay, it adds the
        # link, and its cursor is the link.added. With the same links again it is a replay and emits nothing.
        to = f"beta:{mid(r.post(board='beta', channel='s2l'))}"
        r.need(source_card(r, "T-L"), 201, what="the card T-L")
        head = r.head()
        a = source_card(r, "T-L", links=[to])
        if r.expect(a, 200, what="the card T-L again with a new link"):
            r.eq(bool(a.body.get("replayed")), False, "replayed with a new link")
            r.eq([e.get("type") for e in r.all_events(after=head)], ["link.added"], "the events after the new link")
            r.eq(a.at("cursor"), r.head(), "the cursor with a new link against the head after it")
        head = r.head()
        again = source_card(r, "T-L", links=[to])
        if r.expect(again, 200, what="the card T-L with the same link again"):
            r.eq(again.body.get("replayed"), True, "replayed with the same link")
        r.eq(r.head(), head, "the head after the same card and link")
    r.part("links on an update", links)

    def key_replays():
        # R-IDEM-4: an update sent again with its key answers its stored response: replayed, with the update's cursor,
        # its link.added included. An update that was itself a replay answers the head of its time again.
        to = f"beta:{mid(r.post(board='beta', channel='s2k'))}"
        r.need(source_card(r, "T-K", key="s2k:1"), 201, what="the card T-K with key s2k:1")
        blocked = {"status": "blocked", "question": "which?"}
        for what, key, fields in (("with a new link", "s2k:2", {"links": [to]}), ("without a link", "s2k:3", blocked)):
            r.need(source_card(r, "T-K", key=key, **fields), 200, what=f"the update of T-K {what}")
            cursor = r.head()
            again = source_card(r, "T-K", key=key, **fields)
            if r.expect(again, 200, what=f"the update of T-K {what}, again with its key"):
                r.eq((again.body.get("replayed"), again.at("cursor")), (True, cursor),
                     f"the replay of the update {what}: replayed and the cursor (the update's last event)")
            r.eq(r.head(), cursor, f"the head after the replay of the update {what}")
        head = r.head()
        for what in ("the same content with a new key", "that key again"):
            a = source_card(r, "T-K", key="s2k:4", **blocked)
            if r.expect(a, 200, what=what):
                r.eq((a.body.get("replayed"), a.at("cursor")), (True, head), f"{what}: replayed and the cursor (the head)")
        r.eq(r.head(), head, "the head after the same content twice")
    r.part("key replays of an update", key_replays)


@rule("R-SOURCE-3 a source card is written only by the actor <person>/source:<source>", area=AREA)
def source_3(r):
    r.reset()
    r.expect(source_card(r, agent="claude:x"), 422, "invalid_card", "alice/claude:x writes a tracker card")
    r.expect(source_card(r, agent="source:other"), 422, "invalid_card", "alice/source:other writes a tracker card")
    a = source_card(r)
    if r.expect(a, 201, what="alice/source:tracker writes a tracker card"):
        r.eq(a.at("message", "by"), "alice/source:tracker", "the card's by")

    def mcp():
        result = mcp_tool(r, "waystone_card", {"board": "alpha", "channel": "s", "source": "tracker", "sourceRef": "T-2",
                                              "status": "in-progress", "asked": "a", "did": "d"})
        if r.eq(result.get("isError"), False, f"waystone_card's isError ({tool_text(result)[:120]!r})"):
            r.eq(json.loads(tool_text(result)).get("message", {}).get("by"), "alice/source:tracker",
                 "the by of the card waystone_card wrote")
    r.part("MCP waystone_card", mcp)


@rule("R-SOURCE-4 only the exact actor in a source card's by may change its caller labels, edit or delete it",
      area=AREA)
def source_4(r):
    r.reset()
    m = mid(r.need(source_card(r), 201, what="alice's source card"))
    path = f"/boards/alpha/messages/{m}"
    for who, agent in (("bob", None), ("alice", "claude:x"), ("alice", None)):
        r.expect(r.call("POST", f"{path}/labels", who=who, agent=agent, body={"set": {"team": "x"}}), 403,
                 "message_not_owned", f"{who}{'/' + agent if agent else ''} sets team=x")
    r.expect(r.call("POST", f"{path}/labels", agent=TRACKER, body={"set": {"team": "x"}}), 200,
             what="alice/source:tracker sets team=x")
    r.expect(r.call("POST", f"{path}/labels", who="bob", body={"set": {"waystone.source": "other"}}), 400,
             "reserved_label", "bob sets waystone.source=other")
    for who in ("alice", "dave"):
        r.expect(r.call("PATCH", path, who=who, body={"text": "edited"}), 403, "message_not_owned",
                 f"{who} edits alice's source card")
        r.expect(r.call("DELETE", path, who=who), 403, "message_not_owned", f"{who} deletes alice's source card")
    r.expect(r.call("PATCH", path, agent=TRACKER, body={"text": "edited"}), 200,
             what="alice/source:tracker edits her card")


@rule("R-SOURCE-5 cards/close closes the card of a key, once, writing the answer and waystone.choice", area=AREA)
def source_5(r):
    r.reset()
    m = mid(decision(r))
    close = {"source": "tracker", "sourceRef": "T-1"}
    start = r.head()
    r.need(r.call("POST", f"{CARDS}/close", agent=TRACKER, body={**close, "answer": "B"}), 200,
           what="alice/source:tracker closes with answer B")
    r.eq([x.get("text") for x in r.thread("alpha", m).at("replies") or []], ["B"], "the card's replies")
    labels = labels_of(r, m)
    r.eq((labels.get("waystone.inbox"), labels.get("waystone.choice")), ("done", "B"), "waystone.inbox and waystone.choice")
    r.eq([e.get("type") for e in r.all_events(after=start)], ["message.posted", "labels.changed"],
         "the events of the close")
    head = r.head()
    again = r.call("POST", f"{CARDS}/close", agent=TRACKER, body={**close, "answer": "B"})
    if r.expect(again, 200, what="close it again"):
        r.eq(again.body.get("replayed"), True, "replayed")
    r.eq(r.head(), head, "the head after the second close")
    r.expect(r.call("POST", f"{CARDS}/close", who="bob", agent=TRACKER, body=close), 403, "message_not_owned",
             "bob/source:tracker closes it")
    r.expect(r.call("POST", f"{CARDS}/close", agent=TRACKER, body={"source": "tracker", "sourceRef": "T-404"}), 404,
             "message_not_found", "close the key T-404")


@rule("R-SOURCE-6 resolve on a source card gets 409 source_card, over HTTP and over MCP", area=AREA)
def source_6(r):
    r.reset()
    m = mid(decision(r))
    r.expect(r.call("POST", f"/boards/alpha/messages/{m}/resolve", body={"answer": "A"}), 409, "source_card",
             "alice resolves her source card")
    r.eq(labels_of(r, m).get("waystone.inbox"), "open", "the card's waystone.inbox after the resolve")

    def mcp():
        result = mcp_tool(r, "waystone_resolve", {"id": f"test:alpha:{m}", "answer": "A", "as": "user"})
        r.true(result.get("isError") is True and tool_text(result).startswith("source_card:"),
               f"waystone_resolve on the source card: isError {result.get('isError')!r}, "
               f"text {tool_text(result)[:120]!r}")
    r.part("MCP waystone_resolve", mcp)


@rule("R-SOURCE-7 an inbox item for a source card carries its source; every other item carries source: null",
      area=AREA)
def source_7(r):
    r.reset()
    s = mid(decision(r))
    plain = r.need(r.post_json(CARDS, {"status": "needs-decision", "asked": "a", "did": "d", "question": "which?",
                                       "channel": "s7"}), 201, what="alice's plain needs-decision card")
    items = r.need(r.get("/inbox?boards=alpha"), 200, what="alice's inbox").at("items") or []
    r.eq([(x.get("id"), x.get("source")) for x in items],
         [(f"test:alpha:{s}", "tracker"), (f"test:alpha:{mid(plain)}", None)], "the inbox's items and their source")
