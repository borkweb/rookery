"""MCP rule tests: the tool list, tool results and errors, the actor, ignored arguments, the brief, usage errors and
writes with their keys (R-MCP-4, R-MCP-5, R-MCP-7, R-MCP-8, R-MCP-9, R-MCP-10, R-MCP-12)."""
import base64
import copy
import json
import os
import re

from .cross_link import qid, without_carol
from .kit import EVERY, URL_PROOF, board, mid, rule
from .mcp_session import Mcp, failed, ok
from .messages_file import differences, header_differences, same_but_id
from .tasks_inbox import ask_card, inbox, linked_notice
from .tasks_task import hold, op

AREA = "mcp"
TOOLS = sorted(["waystone_brief", "waystone_inbox", "waystone_resolve", "waystone_card", "waystone_post", "waystone_read",
                "waystone_tasks", "waystone_events"])
DROPPED = ("$schema", "$id", "title", "x-waystone-changed")
NAMES = ("properties", "patternProperties", "$defs")


def expected_schema(spec_dir, name):
    """The file's schema with each $ref replaced by its target and the four keys removed wherever they are keywords:
    at every level, inlined targets included, but not as names in properties, patternProperties or $defs (the
    reading of R-MCP-4 in the README)."""
    def load(path):
        with open(path) as f:
            return json.load(f)

    def walk(path, node):
        if isinstance(node, list):
            return [walk(path, x) for x in node]
        if not isinstance(node, dict):
            return node
        out = {}
        if "$ref" in node:
            ref_file, _, pointer = node["$ref"].partition("#")
            target_path = os.path.normpath(os.path.join(os.path.dirname(path), ref_file)) if ref_file else path
            target = load(target_path)
            for step in filter(None, pointer.split("/")):
                target = target[step]
            out.update(walk(target_path, target))
        for k, v in node.items():
            if k == "$ref" or k in DROPPED:
                continue
            out[k] = {n: walk(path, x) for n, x in v.items()} if k in NAMES and isinstance(v, dict) else walk(path, v)
        return out

    path = os.path.join(spec_dir, "schemas", "mcp-tools", f"{name}.schema.json")
    return walk(path, load(path))


def has_ref(node):
    if isinstance(node, dict):
        return "$ref" in node or any(has_ref(v) for v in node.values())
    return isinstance(node, list) and any(has_ref(v) for v in node)


@rule("R-MCP-4 tools/list returns exactly the eight tools, each with its input schema self-contained", area=AREA)
def mcp_4(r):
    r.reset()
    tools = Mcp(r).request("tools/list").at("result", "tools")
    r.eq(sorted(t.get("name") for t in tools), TOOLS, "the tool names, sorted")
    for t in tools:
        name, schema = t.get("name"), t.get("inputSchema")
        if name not in TOOLS:
            continue
        r.true(not has_ref(schema), f"{name}'s inputSchema contains a $ref")
        r.eq(schema, expected_schema(r.spec.dir, name), f"{name}'s inputSchema against the file's, inlined")


def whole(a, t):
    """A tool call's JSON-RPC body with its result's text read as JSON, and the ID t masked."""
    body = copy.deepcopy(a.body)
    item = body["result"]["content"][0]
    item["text"] = json.loads(item["text"])
    return same_but_id(body, t)


@rule("R-MCP-5 a waystone error in a tool is an isError result with <reason>: <message> and a hint line; a success is "
      "the sync API's JSON", area=AREA)
def mcp_5(r):
    r.reset(boards=without_carol())
    s = Mcp(r)
    err, text = s.tool("waystone_read", {"board": "alpha", "id": "msg_missing00"})
    r.true(err and re.match(r"^message_not_found: .+\nhint: .+", str(text)),
           f"waystone_read of msg_missing00: isError {err}, text {str(text)[:160]!r}")

    def same_json():
        t = mid(r.task(channel="q/m5", text="a task"))
        r.need(r.post_json(f"/boards/alpha/messages/{t}/replies", {"text": "a reply"}), 201, what="reply")
        got = ok(r, s.tool("waystone_read", {"board": "alpha", "id": t}), "waystone_read of the task")
        r.eq(got, r.thread("alpha", t).body, "waystone_read against GET /boards/alpha/messages/<id>")
        got = ok(r, s.tool("waystone_events", {"ids": [qid("alpha", t)]}), "waystone_events of the task")
        r.eq(got, r.events(f"ids={qid('alpha', t)}").body, "waystone_events against GET /events?ids=")
    r.part("a success is the sync API's JSON", same_json)

    def write_keys():
        # The results of waystone_card and of waystone_tasks complete have the keys of the sync answers to the same
        # writes; the record checks of tool_result check what the keys hold.
        card = {"status": "needs-decision", "asked": "a", "did": "d", "question": "which?",
                "options": [{"label": "A"}, {"label": "B"}]}
        mine = ok(r, s.tool("waystone_card", {"board": "alpha", "channel": "m5/c1", **card}), "waystone_card")
        sync = r.need(r.post_json("/boards/alpha/cards", {"channel": "m5/c2", **card}), 201, what="a card over HTTP")
        r.eq(sorted(mine), sorted(sync.body or {}), "the keys of waystone_card's result against the sync answer's")
        r.eq(sorted(mine.get("message") or {}), sorted(sync.at("message") or {}),
             "the keys of waystone_card's message against the sync answer's")
        t1, t2 = (mid(r.task(channel="q/m5c")) for _ in range(2))
        ok(r, s.tool("waystone_tasks", {"op": "claim", "board": "alpha", "id": t1}), "the claim")
        done = ok(r, s.tool("waystone_tasks", {"op": "complete", "board": "alpha", "id": t1, "proof": URL_PROOF}),
                  "waystone_tasks complete")
        c = r.claim("alpha", t2)
        sync = r.need(op(r, "alpha", t2, "complete", {"proof": URL_PROOF, **hold(c)}), 200, what="complete over HTTP")
        r.eq(sorted(done), sorted(sync.body or {}), "the keys of waystone_tasks complete's result against the sync "
             "answer's")
    r.part("write results have the sync API's keys", write_keys)

    def stubs():
        # D-42: carol's waystone_read of bob's labelled task with a reply on alpha, which she cannot read, equals her
        # reads of plain tasks there, up to the ID: the whole JSON-RPC body, with the result's text read as JSON, and
        # the headers. So do her waystone_events of their threads.
        x = mid(r.task(channel="q/m5s", text="the launch is on Friday", who="bob", labels={"team": "red"}))
        r.need(r.post_json(f"/boards/alpha/messages/{x}/replies", {"text": "more"}, who="bob"), 201, what="reply")
        y, z = (mid(r.task(channel="q/m5s", text=f"plain {n}")) for n in (1, 2))
        c = Mcp(r, who="carol")
        for tool, args in (("waystone_read", lambda t: {"id": qid("alpha", t)}),
                           ("waystone_events", lambda t: {"ids": [qid("alpha", t)]})):
            got, answers = [], []
            for t in (x, y, y, z):
                got.append((c.tool(tool, args(t)), t))
                answers.append((c.last, [t]))
            said = [str(o)[:80] for (_, o), _ in got]
            if not r.true(all(not e for (e, _), _ in got), f"carol's {tool} results: {said}"):
                continue
            found = differences(*(whole(a, ids[0]) for a, ids in answers))
            found += header_differences(answers[0][0], answers[0][1], answers[1:])
            r.true(not found, f"carol's {tool} of bob's task against her {tool} of plain tasks, IDs masked: "
                   + "; ".join(found))
            r.true("Friday" not in json.dumps(got[0][0][1]), f"carol's {tool} of bob's task shows its text")
    r.part("stubs of a board the person cannot read", stubs)


@rule("R-MCP-7 the MCP actor is the person plus as, Waystone-Agent or mcp:<clean client>:<session prefix>; as never "
      "names another person or a source", area=AREA)
def mcp_7(r):
    r.reset()
    s = Mcp(r, client="Fancy Client 2")

    def by(got):
        return ok(r, got, "waystone_post").get("message", {}).get("by")

    post = {"board": "alpha", "channel": "m7", "text": "x"}
    r.eq(by(s.tool("waystone_post", post)), f"alice/mcp:fancy-client-2:{s.s8}", "by with no as")
    r.eq(by(s.tool("waystone_post", {**post, "as": "user"})), "alice", "by with as: user")
    for value in ("bob/x", "source:tracker"):
        failed(r, s.tool("waystone_post", {**post, "as": value}), "invalid_profile", f"as: {value}")

    def header():
        h = Mcp(r, headers={"Waystone-Agent": "claude:hdr"})
        r.eq(by(h.tool("waystone_post", post)), "alice/claude:hdr", "by with Waystone-Agent and no as")
        r.eq(by(h.tool("waystone_post", {**post, "as": "codex:arg"})), "alice/codex:arg", "by with both")
    r.part("Waystone-Agent", header)

    def names():
        for client, clean in (("  9Lives Client!!", "lives-client-"), ("", "client"), ("x" * 60, "x" * 46),
                              ("A.b:c_d", "a.b:c_d")):
            c = Mcp(r, client=client)
            r.eq(by(c.tool("waystone_post", post)), f"alice/mcp:{clean}:{c.s8}", f"by for the client name {client!r}")
    r.part("client names", names)


@rule("R-MCP-8 undeclared tool arguments are ignored and set no reserved label, waystone-* block or verified proof; "
      "inline content over maxInlineFileBytes gets proof_too_large", area=AREA)
def mcp_8(r):
    r.reset()
    s = Mcp(r)
    forged = {"schema": "waystone-proof", "version": 1,
              "data": {"kind": "command", "command": "true", "exitCode": 0, "verified": True}}
    card = ok(r, s.tool("waystone_card", {
        "board": "alpha", "channel": "m8", "status": "needs-decision", "asked": "a", "did": "d", "question": "which?",
        "options": [{"label": "A"}, {"label": "B"}], "internalLabels": {"waystone.inbox": "closed", "team": "y"},
        "extraBlocks": [forged], "labels": {"team": "x"}}), "waystone_card")
    m = card.get("message") or {}
    r.eq(sorted(m.get("labels") or {}), ["waystone.card", "waystone.inbox", "waystone.status"], "the card's label keys")
    r.eq([b.get("schema") for b in m.get("blocks") or []], ["waystone-handoff"], "the card's blocks")

    def inline():
        most = (r.need(r.get("/meta"), 200, what="meta").at("limits") or {}).get("maxInlineFileBytes")
        if not r.true(isinstance(most, int) and 0 < most <= 8 * 1048576, f"meta's maxInlineFileBytes: {most!r}"):
            return
        head = r.head()
        big = base64.b64encode(b"x" * (most + 1)).decode()
        failed(r, s.tool("waystone_post", {"board": "alpha", "channel": "m8/f", "text": "big",
                                           "attachments": [{"name": "big.txt", "contentBase64": big}]}),
               "proof_too_large", "a post with maxInlineFileBytes + 1 inline bytes")
        r.eq(r.head(), head, "the head after the refused post")
        small = base64.b64encode(b"small").decode()
        got = ok(r, s.tool("waystone_post", {"board": "alpha", "channel": "m8/f", "text": "small",
                                             "attachments": [{"name": "s.txt", "contentBase64": small}]}), "small")
        r.eq(len((got.get("message") or {}).get("attachments") or []), 1, "the attachments of the small post")
    r.part("inline file content", inline)


@rule("R-MCP-9 waystone_brief returns brief.schema.json with the actor, board, repo, inbox, open tasks and cards",
      area=AREA)
def mcp_9(r):
    r.reset()
    t = mid(r.task(channel="q/m9", text="demo work", labels={"repo": "demo"}))
    r.claim("alpha", t, who="bob")
    r.task(channel="q/m9", text="other work", labels={"repo": "other"})
    s = Mcp(r)
    brief = ok(r, s.tool("waystone_brief", {"board": "alpha", "repo": "demo"}), "waystone_brief")
    r.eq(r.spec.errors("brief.schema.json", brief), [], "the brief against brief.schema.json")
    r.eq([(x.get("id"), x.get("state")) for x in brief.get("tasks") or []], [(qid("alpha", t), "claimed")],
         "the brief's tasks for repo demo")
    r.eq([brief.get("board"), brief.get("repo"), (brief.get("actor") or {}).get("name")],
         ["alpha", "demo", f"alice/mcp:fancy-client-2:{s.s8}"], "the brief's board, repo and actor")


@rule("R-MCP-10 a waystone_tasks op without its arguments names them in a usage error", area=AREA)
def mcp_10(r):
    r.reset()
    err, text = Mcp(r).tool("waystone_tasks", {"op": "complete"})
    r.true(err and str(text).startswith("usage: waystone_tasks op=complete needs: id, proof"),
           f"waystone_tasks op=complete: isError {err}, text {str(text)[:120]!r}")


@rule("R-MCP-12 a write tool behaves as its sync endpoint, keyed by id on posts, cards and creates and by "
      "idempotencyKey on the other ops; Waystone-Machine is ignored", area=AREA)
def mcp_12(r):
    r.reset(proofPolicy={"origins": ["server", "client"]})
    s = Mcp(r)
    post = {"board": "alpha", "channel": "m12", "text": "keyed", "id": "k1"}
    first = ok(r, s.tool("waystone_post", post), "the first post")
    again = ok(r, s.tool("waystone_post", post), "the second post")
    r.eq([again.get("replayed"), (again.get("message") or {}).get("id")],
         [True, (first.get("message") or {}).get("id")], "the second post's replayed and message ID")

    t = mid(r.task(channel="q/m12"))
    task = {"board": "alpha", "id": t}
    ok(r, s.tool("waystone_tasks", {"op": "claim", **task}), "the claim")
    ok(r, s.tool("waystone_tasks", {"op": "release", **task}), "the release")
    claim = ok(r, s.tool("waystone_tasks", {"op": "claim", **task}), "the claim again")
    r.eq([claim.get("epoch"), claim.get("replayed")], [2, None], "the second claim's epoch and replayed")
    done = {"op": "complete", **task, "idempotencyKey": "d1", "proof": URL_PROOF}
    ok(r, s.tool("waystone_tasks", done), "the complete")
    r.eq(ok(r, s.tool("waystone_tasks", done), "the complete again").get("replayed"), True, "the repeat's replayed")

    def machine():
        u = mid(r.task(channel="q/m12m"))
        m = Mcp(r, headers={"Waystone-Machine": "laptop-1"})
        ok(r, m.tool("waystone_tasks", {"op": "claim", "board": "alpha", "id": u}), "claim")
        item = {"kind": "command", "command": "make test", "exitCode": 0, "verified": True}
        got = ok(r, m.tool("waystone_tasks", {"op": "complete", "board": "alpha", "id": u, "proof": [item]}), "complete")
        replies = r.thread("alpha", u).at("replies")
        reply = next((x for x in replies if x.get("id") == got.get("result")), {})
        r.eq([b.get("data", {}).get("verified") for b in reply.get("blocks") or []], [False],
             "the stored item's verified")
        r.eq((reply.get("labels") or {}).get("waystone.origin"), None, "the reply's waystone.origin")
    r.part("Waystone-Machine", machine)

    def per_session():
        # The key scope is the actor (R-IDEM-3), and each session is its own actor (R-MCP-7).
        two = Mcp(r)
        other = ok(r, two.tool("waystone_post", post), "the same post in a second session")
        r.true(other.get("replayed") is None and (other.get("message") or {}).get("id") !=
               (first.get("message") or {}).get("id"), f"the second session's post replayed the first: {other}")
        shared = {**post, "id": "k2", "as": "claude:same"}
        one = ok(r, s.tool("waystone_post", shared), "a post as claude:same")
        both = ok(r, two.tool("waystone_post", shared), "the same post as claude:same in the second session")
        r.eq([both.get("replayed"), (both.get("message") or {}).get("id")],
             [True, (one.get("message") or {}).get("id")], "the second session's replay as claude:same")
    r.part("keys per session", per_session)

    def rpc_ids():
        # The JSON-RPC id is never a key: two keyless posts with one id make two messages.
        head = len(r.threads("alpha", channel="m12/r").at("threads") or [])
        for n in range(2):
            ok(r, s.tool("waystone_post", {"board": "alpha", "channel": "m12/r", "text": f"keyless {n}"}, rid=77),
               f"keyless post {n}")
        r.eq(len(r.threads("alpha", channel="m12/r").at("threads") or []) - head, 2, "the keyless posts with one id")
        # Nor on a task op: a claim that reuses the first claim's id is a new claim.
        u = mid(r.task(channel="q/m12r"))
        ok(r, s.tool("waystone_tasks", {"op": "claim", "board": "alpha", "id": u}, rid=88), "a claim with id 88")
        ok(r, s.tool("waystone_tasks", {"op": "release", "board": "alpha", "id": u}), "the release")
        again = ok(r, s.tool("waystone_tasks", {"op": "claim", "board": "alpha", "id": u}, rid=88),
                   "the claim again with id 88")
        r.eq([again.get("epoch"), again.get("replayed")], [2, None], "the second claim's epoch and replayed")
    r.part("the JSON-RPC id", rpc_ids)

    def create():
        made = {"op": "create", "board": "alpha", "channel": "q/m12c", "text": "made", "id": "c1"}
        a = ok(r, s.tool("waystone_tasks", made), "create with id c1")
        b = ok(r, s.tool("waystone_tasks", {**made, "text": "made again"}), "create with id c1 again")
        r.eq([b.get("replayed"), (b.get("message") or {}).get("id")], [True, (a.get("message") or {}).get("id")],
             "the second create with id c1")
        x = ok(r, s.tool("waystone_tasks", {**made, "id": "c2", "idempotencyKey": "same"}), "create c2")
        y = ok(r, s.tool("waystone_tasks", {**made, "id": "c3", "idempotencyKey": "same"}), "create c3")
        r.true((x.get("message") or {}).get("id") != (y.get("message") or {}).get("id") and y.get("replayed") is None,
               "two creates with ids c2 and c3 and one idempotencyKey made one task")
    r.part("create keys on id", create)

    def card_key():
        card = {"board": "alpha", "channel": "m12/card", "status": "in-progress", "asked": "a", "did": "d",
                "id": "card1"}
        a = ok(r, s.tool("waystone_card", card), "waystone_card with id card1")
        b = ok(r, s.tool("waystone_card", card), "waystone_card with id card1 again")
        r.eq([b.get("replayed"), (b.get("message") or {}).get("id")], [True, (a.get("message") or {}).get("id")],
             "the second waystone_card's replayed and message ID")
    r.part("waystone_card keys on id", card_key)

    def resolve_key():
        m = mid(ask_card(r, channel="m12/q"))
        args = {"board": "alpha", "id": m, "answer": "A", "as": "user", "idempotencyKey": "r1"}
        ok(r, s.tool("waystone_resolve", args), "waystone_resolve with idempotencyKey r1")
        again = ok(r, s.tool("waystone_resolve", args), "waystone_resolve with idempotencyKey r1 again")
        r.eq(again.get("replayed"), True, "the second waystone_resolve's replayed")
    r.part("waystone_resolve keys on idempotencyKey", resolve_key)

    def link_notice():
        # waystone_resolve closes a link notice, named by its qualified ID, as its sync link route does (R-INBOX-10).
        lid = linked_notice(r, "m12l")
        ok(r, s.tool("waystone_resolve", {"id": qid("alpha", lid), "dismiss": True, "as": "user"}),
           "waystone_resolve of the link notice")
        r.eq([x for x in inbox(r) if x.get("type") == "link"], [], "the link items in alice's inbox")
    r.part("a link notice", link_notice)

    def fail_block():
        # A successful fail and block, so their results meet the sync answers' schemas (Mcp.tool checks them).
        for op_name, extra in (("fail", {"reason": "it broke"}), ("block", {"reason": "waits on a vendor",
                                                                             "kind": "external"})):
            t = mid(r.task(channel=f"q/m12{op_name}"))
            ok(r, s.tool("waystone_tasks", {"op": "claim", "board": "alpha", "id": t}), f"the claim before {op_name}")
            got = ok(r, s.tool("waystone_tasks", {"op": op_name, "board": "alpha", "id": t, **extra}), op_name)
            r.eq((got.get("task") or {}).get("state"), "failed" if op_name == "fail" else "blocked",
                 f"the task's state after {op_name}")
    r.part("fail and block", fail_block)

    def permission():
        # The same rules: carol, who may read alpha but not write to it, may not post there through a tool either.
        r.reset(boards=[board("alpha", {"alice": EVERY, "bob": EVERY, "dave": EVERY, "carol": ["read"]}),
                        board("beta")])
        head = r.head()
        failed(r, Mcp(r, who="carol").tool("waystone_post", {"board": "alpha", "channel": "m12/p", "text": "x"}),
               "forbidden", "carol's waystone_post to alpha")
        r.eq(r.head(), head, "the head after carol's waystone_post")
    r.part("the board's permissions", permission)
