"""Core rule tests: authentication and actors (R-AUTH)."""
from .kit import mid, rule

ACTOR = "alice/claude:1a2b3c4d"


def bearer_challenge(a):
    return any(v.strip().lower().startswith("bearer") for v in a.resp.header_values("WWW-Authenticate"))


@rule("R-AUTH-1 a missing or unknown token gets 401 unauthenticated with a Bearer challenge")
def auth_1(r):
    r.reset()
    for what, kw in (("no token", {"who": None}), ("token nope-nope-nope-nope", {"token": "nope-nope-nope-nope"})):
        a = r.get("/boards", **kw)
        if r.expect(a, 401, "unauthenticated", f"GET /boards with {what}"):
            r.true(bearer_challenge(a), f"GET /boards with {what}: WWW-Authenticate is "
                                        f"{a.resp.header_values('WWW-Authenticate')}, with no Bearer challenge")


@rule("R-AUTH-2 the person comes from the token; no header or field names another person")
def auth_2(r):
    r.reset()
    a = r.call("POST", "/boards/alpha/messages", agent="bob", body={"channel": "a2", "text": "x", "by": "bob"},
               check_request=False)
    if r.expect(a, 201, what="alice posts with Waystone-Agent: bob and by: bob"):
        r.eq(a.at("message", "by"), "alice/bob", "the message's by")


@rule("R-AUTH-3 Waystone-Agent names the agent under the person, and a bad one gets 400 invalid_profile")
def auth_3(r):
    r.reset()
    for agent, by in ((None, "alice"), ("user", "alice"), ("claude:1a2b3c4d", "alice/claude:1a2b3c4d"),
                      ("source:tracker", "alice/source:tracker")):
        a = r.post(channel="a3", agent=agent, expect=None)
        if r.expect(a, 201, what=f"a post with Waystone-Agent {agent or 'absent'}"):
            r.eq(a.at("message", "by"), by, f"by with Waystone-Agent {agent or 'absent'}")
    for agent in ("Bad Name", "source:a:b"):
        r.expect(r.post(channel="a3", agent=agent, expect=None), 400, "invalid_profile",
                 f"a post with Waystone-Agent {agent}")


@rule("R-AUTH-4 every field that names who did something records the actor")
def auth_4(r):
    r.reset()
    agent = ACTOR.split("/", 1)[1]
    created = r.task(channel="q/a4", agent=agent)
    t = mid(created)
    r.eq(created.at("task", "owner"), ACTOR, "the task's owner")
    claimed = r.claim("alpha", t, agent=agent)
    r.eq((claimed.at("task").get("claim") or {}).get("by"), ACTOR, "claim.by")
    a = r.call("POST", f"/boards/alpha/messages/{t}/reactions", agent=agent, body={"emoji": "+1"})
    if r.expect(a, 200, what="the reaction"):
        r.eq(a.at("message", "reactions").get("+1"), [ACTOR], "the reaction list of +1")
    events = [e for e in r.all_events() if e.get("type") == "task.claimed"]
    if r.eq(len(events), 1, "task.claimed events"):
        r.eq(events[0].get("actor"), ACTOR, "the task.claimed event's actor")


@rule("R-AUTH-5 GET /me returns the person, the agent, the actor and where the agent came from")
def auth_5(r):
    r.reset()
    a = r.need(r.get("/me", agent="codex:abcd1234"), 200, what="GET /me")
    got = {k: a.body.get(k) for k in ("person", "agent", "actor", "step")}
    r.eq(got, {"person": "alice", "agent": "codex:abcd1234", "actor": "alice/codex:abcd1234",
               "step": "Waystone-Agent header"}, "GET /me")


@rule("R-AUTH-7 a person value matches every actor of that person, and an actor value matches only itself")
def auth_7(r):
    r.reset()
    t = mid(r.task(channel="q/a7", agent="claude:a"))
    a = r.call("POST", "/boards/alpha/tasks/claim-ready", who="bob", body={"channel": "q/", "from": "alice"})
    if r.expect(a, 200, what="claim-ready in q/ with from=alice"):
        r.eq(a.at("message", "id"), t, "the task claimed with from=alice")
    mid(r.task(channel="q/a7", agent="claude:a", text="fresh"))
    a = r.call("POST", "/boards/alpha/tasks/claim-ready", who="bob", body={"channel": "q/", "from": "alice/claude:b"})
    r.expect(a, 409, "nothing_ready", "claim-ready in q/ with from=alice/claude:b")
    f = mid(r.task(channel="w/a7", text="for bob's agent", **{"for": "bob/claude:x"}))
    for value, listed in (("bob", True), ("bob/claude:x", True), ("bob/claude:y", False)):
        page = r.need(r.get(f"/boards/alpha/tasks?for={value}"), 200, what=f"tasks for={value}")
        ids = [x.get("message", {}).get("id") for x in page.at("tasks")]
        r.eq(f in ids, listed, f"the task for bob/claude:x in the list for={value}")
    p = mid(r.post(channel="c7", agent="claude:a"))
    for value, listed in (("alice", True), ("alice/claude:b", False)):
        page = r.need(r.get(f"/boards/alpha/threads?channel=c7&by={value}"), 200, what=f"threads by={value}")
        ids = [x.get("message", {}).get("id") for x in page.at("threads")]
        r.eq(p in ids, listed, f"alice/claude:a's post in the threads by={value}")
