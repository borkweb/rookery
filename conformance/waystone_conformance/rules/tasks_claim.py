"""Tasks rule tests: claims, their tokens, held-claim records and claim-ready (R-CLAIM-1 to R-CLAIM-8)."""
import re

from .core_ids import MCP_HEADERS, MCP_INIT
from .kit import PERSONS, URL_PROOF, instant, mid, rule
from .tasks_task import hold, op

AREA = "tasks"
TOKEN = re.compile(r"^[0-9a-f]{32}$")
LEASE_MS = 1800000


def claimers(n):
    """n distinct actors, spread over the four persons."""
    return [(PERSONS[k % len(PERSONS)], f"claude:{k:08x}") for k in range(n)]


def outcome(a):
    """What one concurrent request got: its status and reason, or the exception it raised."""
    return a.what() if hasattr(a, "what") else repr(a)


def claimed_events(r, t, start):
    return [e for e in r.all_events(after=start) if e.get("type") == "task.claimed"
            and (e.get("message") or {}).get("id") == t]


def mcp_brief(r, board="alpha"):
    """The MCP waystone_brief for alice, as raw bytes: initialize, initialized, then the tool call."""
    a = r.need(r.call("POST", "/mcp", body=MCP_INIT, version=None, headers=MCP_HEADERS), 200, what="MCP initialize")
    session = a.header("Mcp-Session-Id")
    if not r.true(bool(session), "MCP initialize: no Mcp-Session-Id"):
        return b""
    h = {**MCP_HEADERS, "Mcp-Session-Id": session}
    r.need(r.call("POST", "/mcp", body={"jsonrpc": "2.0", "method": "notifications/initialized"}, version=None,
                  headers=h), 202, what="MCP notifications/initialized")
    call = {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": {"name": "waystone_brief", "arguments": {"board": board}}}
    return r.need(r.call("POST", "/mcp", body=call, version=None, headers=h), 200, what="MCP waystone_brief").resp.body


@rule("R-CLAIM-1 a claim gives epoch 1, a 32-hex token and until = now + the lease", area=AREA)
def claim_1(r):
    r.reset()
    c = r.claim("alpha", mid(r.task(channel="q/c1")))
    r.eq(c.at("epoch"), 1, "the epoch")
    r.true(isinstance(c.at("token"), str) and bool(TOKEN.match(c.at("token"))),
           f"the token {c.at('token')!r} does not match ^[0-9a-f]{{32}}$")
    seconds, ms = instant("2030-01-01T00:00:00.000Z")
    r.eq(instant(c.at("until")), (seconds + LEASE_MS // 1000, ms), "until, 30 minutes after the clock")


@rule("R-CLAIM-2 16 concurrent claims on one ready task give one winner and fifteen 409 task_claimed", area=AREA,
      race=True)
def claim_2(r):
    r.reset()
    for n in range(10):
        def once():
            t = mid(r.task(channel="q/c2", text=f"race {n}"))
            start = r.head()
            who = claimers(16)
            got = r.at_once(16, lambda k: r.claim("alpha", t, who=who[k][0], agent=who[k][1], expect=None))
            won = [a for a in got if getattr(a, "status", None) == 200]
            lost = [a for a in got if getattr(a, "status", None) == 409 and a.reason == "task_claimed"]
            r.true(len(won) == 1 and len(lost) == 15,
                   f"{len(won)} answered 200 and {len(lost)} 409 task_claimed: "
                   f"{[outcome(a) for a in got]}")
            if len(won) == 1:
                r.eq(won[0].at("epoch"), 1, "the winner's epoch")
            r.eq(len(claimed_events(r, t, start)), 1, "task.claimed events")
        r.part(f"round {n + 1}", once)


@rule("R-CLAIM-3 a holder operation checks the epoch and the token, never the actor", area=AREA)
def claim_3(r):
    r.reset()
    t = mid(r.task(channel="q/c3"))
    c = r.claim("alpha", t)
    r.expect(op(r, "alpha", t, "renew", {"epoch": c.at("epoch"), "token": "f" * 32}, who="bob"), 409, "claim_lost",
             "bob renews with alice's epoch and a wrong token")
    r.expect(op(r, "alpha", t, "renew", hold(c), who="bob"), 200, what="bob renews with alice's epoch and token")


@rule("R-CLAIM-4 the claim token appears in no read, list, event, inbox or brief", area=AREA)
def claim_4(r):
    r.reset()
    t = mid(r.task(channel="q/c4", **{"for": "alice"}))
    token = r.claim("alpha", t).at("token")
    if not r.true(isinstance(token, str) and token != "", f"the claim gave no token: {token!r}"):
        return
    reads = [("the thread", f"/boards/alpha/messages/{t}"), ("the channel page", "/boards/alpha/threads?channel=q/c4"),
             ("the task list", "/boards/alpha/tasks?channel=q/c4"), ("the events", "/events?boards=alpha"),
             ("the inbox", "/inbox?boards=alpha")]
    for what, path in reads:
        a = r.need(r.get(path), 200, what=what)
        r.true(token.encode() not in a.resp.body, f"{what} contains the token")

    def blocked():
        # A claimed task makes no inbox item, so the inbox read above shows nothing of it. A task blocked for a person
        # does: its item must not carry the token of the claim that blocked it.
        b = mid(r.task(channel="q/c4"))
        c = r.claim("alpha", b)
        r.need(op(r, "alpha", b, "block", {"reason": "need a decision", "kind": "person", **hold(c)}), 200,
               what="block with kind person")
        a = r.need(r.get("/inbox?boards=alpha"), 200, what="the inbox with the blocked task")
        r.true(c.at("token").encode() not in a.resp.body, "the inbox with the blocked task contains its token")
    r.part("a task blocked for a person", blocked)
    r.part("MCP waystone_brief", lambda: r.true(token.encode() not in mcp_brief(r), "the brief contains the token"))


@rule("R-CLAIM-5 a task for a person is claimed only by that person's actors, for an actor only by that actor",
      area=AREA)
def claim_5(r):
    r.reset()
    t = mid(r.task(channel="q/c5", **{"for": "bob"}))
    r.expect(r.claim("alpha", t, expect=None), 403, "task_assigned", "alice claims a task for bob")
    r.expect(r.claim("alpha", t, who="bob", agent="claude:x", expect=None), 200,
             what="bob/claude:x claims a task for bob")
    t = mid(r.task(channel="q/c5", **{"for": "bob/claude:x"}))
    r.expect(r.claim("alpha", t, who="bob", agent="claude:y", expect=None), 403, "task_assigned",
             "bob/claude:y claims a task for bob/claude:x")


@rule("R-CLAIM-6 a holder operation with no credentials uses the actor's held-claim record", area=AREA)
def claim_6(r):
    r.reset()
    t = mid(r.task(channel="q/c6"))
    r.claim("alpha", t, agent="claude:a")
    body = {"proof": URL_PROOF}
    r.expect(op(r, "alpha", t, "complete", body, agent="claude:b"), 409, "claim_not_held",
             "alice/claude:b completes with no credentials")
    r.expect(op(r, "alpha", t, "complete", body, agent="claude:a"), 200,
             what="alice/claude:a completes with no credentials")
    t = mid(r.task(channel="q/c6"))
    r.claim("alpha", t, agent="claude:a", leaseMs=1000)
    r.advance(2000)
    r.expect(op(r, "alpha", t, "renew", {}, agent="claude:a"), 409, "claim_lost",
             "alice/claude:a renews with no credentials after a lapse")


@rule("R-CLAIM-7 claim-ready claims the oldest matching ready task the actor may claim, or 409 nothing_ready",
      area=AREA, race=True)
def claim_7(r):
    r.reset()
    r.task(channel="q/c7", text="t1", **{"for": "carol"})
    t2 = mid(r.task(channel="q/c7", text="t2"))
    ready = "/boards/alpha/tasks/claim-ready"
    a = r.call("POST", ready, who="bob", body={"channel": "q/"})
    if r.expect(a, 200, what="bob claims ready in q/"):
        r.eq(a.at("message", "id"), t2, "the task bob got")
    r.expect(r.call("POST", ready, who="bob", body={"channel": "q/"}), 409, "nothing_ready",
             "bob claims ready in q/ again")

    def oldest():
        first = mid(r.task(channel="o/c7", text="older"))
        r.task(channel="o/c7", text="newer")
        a = r.call("POST", ready, who="bob", body={"channel": "o/"})
        if r.expect(a, 200, what="bob claims ready in o/"):
            r.eq(a.at("message", "id"), first, "the task bob got, of two ready in o/")
    r.part("the oldest of two", oldest)

    ts = {mid(r.task(channel="r/c7", text=f"r{n}")) for n in range(3)}
    who = claimers(8)
    got = r.at_once(8, lambda k: r.call("POST", ready, who=who[k][0], agent=who[k][1], body={"channel": "r/"}))
    won = [a.at("message", "id") for a in got if getattr(a, "status", None) == 200]
    none = [a for a in got if getattr(a, "status", None) == 409 and a.reason == "nothing_ready"]
    r.true(sorted(won) == sorted(ts) and len(none) == 5,
           f"8 claim-ready requests on 3 ready tasks: {[outcome(a) for a in got]}")


@rule("R-CLAIM-8 a task whose lease lapsed is claimable at once, with the next epoch", area=AREA)
def claim_8(r):
    r.reset()
    t = mid(r.task(channel="q/c8"))
    r.claim("alpha", t, leaseMs=1000)
    r.advance(2000)
    a = r.claim("alpha", t, who="bob", expect=None)
    if r.expect(a, 200, what="bob claims after the lapse"):
        r.eq(a.at("epoch"), 2, "the epoch")
