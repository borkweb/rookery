"""Core rule tests: identifiers, the message object and I-JSON bodies (R-ID, R-MSG-1, R-MSG-14)."""
import json
import re

from ..checks import MESSAGE_KEYS
from .kit import mid, rule

MESSAGE_ID = re.compile(r"^msg_[0-9a-z]{8,64}$")
MCP_HEADERS = {"Accept": "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18"}
# Spec issue, parked for a contract fix: mcp.yaml gives POST /mcp the body oneOf [initialize, toolCall, request], and
# `request` (mcp.schema.json $defs/request) matches every JSON-RPC request, so no initialize or tools/call body can pass
# that oneOf. Until the contract changes, the suite does not check MCP request bodies against it.
MCP_UNCHECKED = {"check_request": False}
MCP_INIT = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                       "clientInfo": {"name": "suite", "version": "1"}}}


@rule("R-ID-1 message IDs match the grammar and are unique across boards")
def id_1(r):
    r.reset()
    ids = [mid(r.post(board=("alpha", "beta")[i % 2], channel="id1", text=f"m{i}")) for i in range(200)]
    bad = [i for i in ids if not isinstance(i, str) or not MESSAGE_ID.match(i)]
    r.true(not bad, f"IDs that break ^msg_[0-9a-z]{{8,64}}$: {bad[:5]}")
    r.eq(len(set(ids)), 200, "distinct IDs among 200 messages")


@rule("R-ID-2 a proposed ID is used, a taken one gets 409 message_exists, and the same key replays")
def id_2(r):
    r.reset()
    proposed = "msg_000000000aaaaaaaaaa"
    a = r.post(channel="id2", key="id2-k", id=proposed)
    r.eq(mid(a), proposed, "the message ID")
    r.expect(r.post(channel="id2", who="bob", id=proposed, expect=None), 409, "message_exists",
             "bob posts with the same id")
    again = r.post(channel="id2", key="id2-k", id=proposed, expect=None)
    if r.expect(again, 200, what="alice repeats her post with the same key"):
        r.eq(again.body.get("replayed"), True, "replayed")


@rule("R-ID-3 a write result carries ref, the qualified ID <server>:<board>:<id>")
def id_3(r):
    r.reset()
    a = r.post()
    r.eq(a.at("ref"), f"test:alpha:{mid(a)}", "the post's ref")


@rule("R-ID-4 a message reference may be plain, <board>:<id> or <server>:<board>:<id>, and is stored qualified")
def id_4(r):
    r.reset()
    one = mid(r.task(channel="q/i4", text="one"))
    two = mid(r.task(board="beta", channel="q/i4", text="two"))
    three = mid(r.task(board="beta", channel="q/i4", text="three"))
    t = mid(r.task(channel="q/i4", text="waits"))
    a = r.need(r.post_json(f"/boards/alpha/tasks/{t}/needs", {"needs": [one, f"beta:{two}", f"test:beta:{three}"]}),
               200, what="set needs")
    want = [f"test:alpha:{one}", f"test:beta:{two}", f"test:beta:{three}"]
    r.eq(sorted(a.at("task", "needs")), sorted(want), "the stored needs")


@rule("R-ID-5 a reference to another server gets 400 cross_server_reference")
def id_5(r):
    r.reset()
    m = mid(r.post(board="beta", channel="i5"))
    t = mid(r.task(channel="q/i5"))
    r.expect(r.post_json(f"/boards/alpha/tasks/{t}/needs", {"needs": [f"other:beta:{m}"]}), 400,
             "cross_server_reference", "needs naming another server")
    r.expect(r.post_json(f"/boards/alpha/messages/{t}/links", {"to": f"other:alpha:{m}"}), 400,
             "cross_server_reference", "a link to another server")
    r.expect(r.get(f"/refs?ids=other:alpha:{m}"), 400, "cross_server_reference", "GET /refs naming another server")


def keys_ok(r, what, message):
    if not isinstance(message, dict):
        r.fail(f"{what}: the message is {message!r}")
        return
    r.eq(sorted(message), MESSAGE_KEYS, f"{what}: the message's keys")


@rule("R-MSG-1 every message object has exactly the 14 message keys")
def msg_1(r):
    r.reset()
    post = r.post(channel="m1")
    keys_ok(r, "post", post.body.get("message"))
    p = mid(post)
    # Each write runs as its own part, so a write route the server does not serve leaves the other checks running.
    r.part("reply", lambda: keys_ok(r, "reply", r.need(
        r.post_json(f"/boards/alpha/messages/{p}/replies", {"text": "a reply"}), 201,
        what="reply").body.get("message")))
    r.part("card", lambda: keys_ok(r, "card", r.need(
        r.post_json("/boards/alpha/cards", {"status": "done", "asked": "a", "did": "d"}), 201,
        what="card").body.get("message")))
    r.part("task create", lambda: keys_ok(r, "task create", r.task(channel="q/m1").body.get("message")))
    thread = r.thread("alpha", p)
    keys_ok(r, "read thread", thread.body.get("message"))
    for i, x in enumerate(thread.at("replies")):
        keys_ok(r, f"read thread reply {i}", x)
    events = r.all_events()
    r.true(events, "the pull returned no events")
    for e in events:
        if "message" in e:
            keys_ok(r, f"the {e.get('type')} event at {e.get('cursor')}", e["message"])


def literals(raw):
    """The JSON body with every number kept as its literal text."""
    return json.loads(raw, parse_int=lambda s: ("number", s), parse_float=lambda s: ("number", s))


def block_data(r, what, a):
    """The first block's data in a write result, with number literals, or None."""
    try:
        return literals(a.resp.body.decode("utf-8"))["message"]["blocks"][0]["data"]
    except (ValueError, KeyError, IndexError, TypeError):
        r.fail(f"{what}: the result has no /message/blocks/0/data")
        return None


@rule("R-MSG-14 request bodies are read as I-JSON: lone surrogates and non-finite numbers get 400 usage, numbers are "
      "read as doubles, and a duplicate key takes its last value")
def msg_14(r):
    r.reset()
    r.expect(r.call("POST", "/boards/alpha/messages", raw='{"channel":"j","text":"\\ud800"}'), 400, "usage",
             "a post with \\ud800 in its text")
    a = r.call("POST", "/boards/alpha/messages", raw='{"channel":"j","channel":"k","text":"dup"}')
    if r.expect(a, 201, what="a post with channel twice"):
        r.eq(a.at("message", "channel"), "k", "the channel of a post with channel j then k")
    r.need(r.post_json("/boards/alpha/schemas", {"schema": "nums@1", "definition": {"type": "object"}}), 201,
           what="schema nums@1")
    a = r.call("POST", "/boards/alpha/messages",
               raw='{"channel":"j","blocks":[{"schema":"nums@1","data":{"big":12345678901234567890}}]}')
    if r.expect(a, 201, what="a block with 12345678901234567890"):
        data = block_data(r, "that block", a)
        if data is not None:
            r.eq(data.get("big"), ("number", "12345678901234567000"), "the block's big, as written back")
    r.expect(r.call("POST", "/boards/alpha/messages",
                    raw='{"channel":"j","blocks":[{"schema":"nums@1","data":{"huge":1e400}}]}'), 400, "usage",
             "a block with 1e400")
    a = r.call("POST", "/boards/alpha/messages",
               raw='{"channel":"j","blocks":[{"schema":"nums@1","data":{"z":-0.0,"f":1.0,"e":1e20,"u":"a\\u2028b"}}]}')
    if r.expect(a, 201, what="a block with -0.0, 1.0, 1e20 and U+2028"):
        stored = r.thread("alpha", mid(a))
        for what, ans in (("the post's result", a), ("the thread read", stored)):
            data = block_data(r, what, ans)
            if data is not None:
                r.eq(data, {"z": ("number", "0"), "f": ("number", "1"), "e": ("number", "100000000000000000000"),
                            "u": "a b"}, f"{what}: the block's data, as written back")
    first = r.call("POST", "/boards/alpha/schemas", raw='{"schema":"n@1","definition":{"maximum":1}}')
    r.expect(first, 201, what="schema n@1 with maximum 1")
    again = r.call("POST", "/boards/alpha/schemas", raw='{"schema":"n@1","definition":{"maximum":1.0}}')
    if r.expect(again, 200, what="schema n@1 again with maximum 1.0"):
        r.eq(again.body.get("created"), False, "created for the same definition written as 1.0")
    mcp_parse_errors(r)


def mcp_parse_errors(r):
    a = r.need(r.call("POST", "/mcp", body=MCP_INIT, version=None, headers=MCP_HEADERS, **MCP_UNCHECKED), 200,
               what="MCP initialize")
    session = a.header("Mcp-Session-Id")
    if not session:
        r.fail("MCP initialize: no Mcp-Session-Id")
        return
    h = {**MCP_HEADERS, "Mcp-Session-Id": session}
    r.need(r.call("POST", "/mcp", body={"jsonrpc": "2.0", "method": "notifications/initialized"}, version=None,
                  headers=h, **MCP_UNCHECKED), 202, what="MCP notifications/initialized")
    for what, raw in (("a ping with a lone surrogate in an unknown member",
                       '{"jsonrpc":"2.0","id":4,"method":"ping","x":"\\ud800"}'),
                      ("a tools/call whose arguments hold a lone surrogate",
                       '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"rookery_post","arguments":'
                       '{"board":"alpha","channel":"j","text":"\\ud800"}}}')):
        a = r.call("POST", "/mcp", raw=raw, version=None, headers=h)
        if r.expect(a, 400, what=f"MCP {what}"):
            body = a.body if isinstance(a.body, dict) else {}
            r.eq((body.get("error") or {}).get("code"), -32700, f"MCP {what}: error.code")
            r.true("id" in body and body["id"] is None, f"MCP {what}: id is {body.get('id', 'absent')!r}, not null")
