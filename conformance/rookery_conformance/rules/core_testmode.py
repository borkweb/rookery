"""Core rule tests: test mode (R-TEST)."""
from .core_ids import MCP_HEADERS, MCP_INIT, MCP_UNCHECKED
from .kit import instant, rule

T = "2030-01-01T00:00:00.000Z"
T61 = "2030-01-01T00:01:01.000Z"


@rule("R-TEST-3 test-mode endpoints need the control token and still check the version")
def test_3(r):
    r.reset()
    r.expect(r.call("POST", "/test/reset", who="alice", body={"persons": [], "boards": []}, check_request=False), 401,
             "unauthenticated", "POST /test/reset with alice's token")
    r.expect(r.call("POST", "/test/reset", who="control", version=None, body={"persons": [], "boards": []},
                    check_request=False), 426, "upgrade_required", "POST /test/reset with no Rookery-Contract")


@rule("R-TEST-4 a reset deletes all data and leaves the event log empty")
def test_4(r):
    r.reset()
    r.post(channel="x")
    start = r.reset().at("cursor")
    page = r.need(r.get("/boards/alpha/threads?channel=x"), 200, what="read channel x after the reset")
    r.eq(page.at("threads"), [], "channel x after the reset")
    r.eq(r.head(), start, "head after the reset (the reset's cursor)")
    r.eq(r.events("boards=alpha").at("events"), [], "GET /events with no after, after the reset")


@rule("R-TEST-5 the test clock freezes, advances and decides createdAt")
def test_5(r):
    r.reset()
    r.set_clock(T)
    r.advance(61000)
    a = r.need(r.get("/test/clock", who="control"), 200, what="GET /test/clock")
    r.eq(instant(a.at("now")), instant(T61), "GET /test/clock now, T + 61 s")
    r.eq(instant(r.post(channel="t5").at("message", "createdAt")), instant(T61), "a post's createdAt, T + 61 s")


@rule("R-TEST-11 the control token gets 401 outside /test/, except at GET /meta")
def test_11(r):
    r.reset()
    r.expect(r.get("/boards", who="control"), 401, "unauthenticated", "GET /boards with the control token")
    r.expect(r.call("POST", "/boards/alpha/messages", who="control", body={"channel": "t11", "text": "x"}), 401,
             "unauthenticated", "POST /boards/alpha/messages with the control token")
    a = r.call("POST", "/mcp", who="control", version=None, body=MCP_INIT, headers=MCP_HEADERS, **MCP_UNCHECKED)
    r.expect(a, 401, "unauthenticated", "MCP initialize with the control token")
    r.expect(r.get("/meta", who="control"), 200, what="GET /meta with the control token")
