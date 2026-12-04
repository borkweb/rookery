"""Tasks rule tests: leases, their lapse, checkouts and break (R-LEASE-1 to R-LEASE-8)."""
import time

from .kit import CLOCK, EVERY, URL_PROOF, board, instant, mid, rule
from .tasks_claim import claimers, outcome
from .tasks_task import hold, op

AREA = "tasks"
HOUR_MS = 3600 * 1000


def after_clock(ms):
    """The instant ms after the reset's clock, as instant() gives it."""
    seconds, millis = instant(CLOCK)
    total = seconds * 1000 + millis + ms
    return total // 1000, total % 1000


def task_events(r, t, start=None):
    return [e for e in r.all_events(after=start) if (e.get("message") or {}).get("id") == t
            and str(e.get("type", "")).startswith("task.")]


def timed(fn):
    t0 = time.monotonic()
    out = fn()
    return out, time.monotonic() - t0


@rule("R-LEASE-1 a read shows a lapsed claim as ready with claim null, and writes nothing", area=AREA)
def lease_1(r):
    r.reset()
    t = mid(r.task(channel="q/l1"))
    r.claim("alpha", t, leaseMs=1800000)
    r.advance(HOUR_MS)
    head = r.head()
    view = r.thread("alpha", t)
    r.eq((view.at("task", "state"), view.at("task", "claim")), ("ready", None), "the thread's task state and claim")
    r.eq(view.at("message", "labels").get("board.task"), "ready", "the thread's board.task")
    listed = r.need(r.get("/boards/alpha/tasks?channel=q/l1"), 200, what="the task list").at("tasks")
    r.eq([(x.get("task", {}).get("state"), x.get("task", {}).get("claim")) for x in listed], [("ready", None)],
         "the task list's state and claim")
    r.eq(r.head(), head, "the head after the reads")


@rule("R-LEASE-2 the next write records a lapse first, as the holder, and each lapse once", area=AREA, race=True)
def lease_2(r):
    r.reset()
    t = mid(r.task(channel="q/l2"))
    r.claim("alpha", t, agent="claude:a", leaseMs=1800000)
    r.advance(HOUR_MS)
    start = r.head()
    r.post(channel="other", who="bob")
    after = r.all_events(after=start)
    types = [e.get("type") for e in after]
    r.eq([e.get("type") for e in task_events(r, t)],
         ["task.created", "task.ready", "task.claimed", "task.expired", "task.ready"], "the task's events")
    if r.true("task.expired" in types and "message.posted" in types,
              f"the events after the post: {types}"):
        r.true(types.index("task.expired") < types.index("message.posted"),
               f"task.expired does not come before the post's message.posted: {types}")
    r.eq([e.get("actor") for e in after if e.get("type") in ("task.expired", "task.ready")],
         ["alice/claude:a", "alice/claude:a"], "the actors of task.expired and task.ready")

    def concurrent():
        t2 = mid(r.task(channel="q/l2"))
        r.claim("alpha", t2, leaseMs=1000)
        r.advance(2000)
        start = r.head()
        who = claimers(16)
        got = r.at_once(16, lambda k: r.claim("alpha", t2, who=who[k][0], agent=who[k][1], expect=None))
        won = [a for a in got if getattr(a, "status", None) == 200]
        lost = [a for a in got if getattr(a, "status", None) == 409 and a.reason == "task_claimed"]
        r.true(len(won) == 1 and len(lost) == 15, f"{len(won)} answered 200 and {len(lost)} 409 task_claimed: "
                                                  f"{[outcome(a) for a in got]}")
        if len(won) == 1:
            r.eq(won[0].at("epoch"), 2, "the winner's epoch")
        r.eq(sum(e.get("type") == "task.expired" for e in task_events(r, t2, start)), 1, "task.expired events")
    r.part("16 claims after a lapse", concurrent)


@rule("R-LEASE-3 a holder operation after the lease lapsed gets 409 claim_lost, even with the right credentials",
      area=AREA)
def lease_3(r):
    r.reset()
    t = mid(r.task(channel="q/l3"))
    c = r.claim("alpha", t, leaseMs=60000)
    r.advance(61000)
    r.expect(op(r, "alpha", t, "complete", {"proof": URL_PROOF, **hold(c)}), 409, "claim_lost",
             "complete after the lapse")
    r.eq(r.task_view("alpha", t).get("state"), "ready", "the task's state")


@rule("R-LEASE-4 a lease is clamped to [1 s, 24 h] and stored as the task's lease, a checkout's never", area=AREA)
def lease_4(r):
    r.reset()
    for asked, got in ((10, 1000), (999999999, 86400000)):
        c = r.claim("alpha", mid(r.task(channel="q/l4")), leaseMs=asked)
        r.eq(c.at("leaseMs"), got, f"the lease of a claim with leaseMs {asked}")
    t = mid(r.task(channel="q/l4"))

    def step(what, who, fn, check=None):
        a = r.need(fn(who), 200, what=what)
        if check:
            check(a)
        return a

    def claim(**fields):
        return lambda who: r.claim("alpha", t, who=who, expect=None, **fields)

    def renew(c, **fields):
        return lambda who: op(r, "alpha", t, "renew", {**hold(c), **fields}, who=who)

    def release(c):
        return lambda who: op(r, "alpha", t, "release", hold(c), who=who)

    def lease_is(ms):
        return lambda a: r.eq(a.at("leaseMs"), ms, f"{a.label}: leaseMs")

    def until_is(ms):
        return lambda a: r.eq(instant(a.at("until")), after_clock(ms), f"{a.label}: until, now + {ms}")

    c = step("alice claims with 600000", "alice", claim(leaseMs=600000))
    step("alice renews with no lease", "alice", renew(c), until_is(600000))
    step("alice releases", "alice", release(c))
    c = step("bob claims with no lease", "bob", claim(), lease_is(600000))
    step("bob releases", "bob", release(c))
    c = step("alice checks out with 172800000", "alice", claim(checkout=True, leaseMs=172800000))
    step("alice renews the checkout with no lease", "alice", renew(c), until_is(172800000))
    step("alice releases the checkout", "alice", release(c))
    c = step("bob claims with no lease after the checkout", "bob", claim(), lease_is(600000))
    step("bob renews with 120000", "bob", renew(c, leaseMs=120000))
    step("bob releases", "bob", release(c))
    c = step("alice claims with no lease", "alice", claim(), lease_is(120000))
    step("alice releases", "alice", release(c))
    limit = r.need(r.get("/meta"), 200, what="meta").at("limits", "maxCheckoutLeaseMs")
    step("alice checks out with no lease", "alice", claim(checkout=True), lease_is(limit))
    r.eq(r.task_view("alpha", t).get("leaseMs"), 120000, "the task's leaseMs during the checkout")


@rule("R-LEASE-5 a long-poll records lapses on its boards and wakes at a lapse; a plain pull writes nothing",
      area=AREA)
def lease_5(r):
    r.reset(boards=[board("alpha", {"alice": EVERY, "bob": EVERY, "dave": EVERY}), board("beta")])
    t = mid(r.task(channel="q/l5"))
    r.claim("alpha", t, leaseMs=60000)
    r.advance(61000)
    start = r.head()
    a, took = timed(lambda: r.events(f"boards=alpha&after={start}&types=task.expired&wait=5000"))
    r.eq([e.get("type") for e in a.at("events")], ["task.expired"], "the long-poll's events")
    r.true(took < 2.5, f"the long-poll with a lapse to record took {took:.1f} s, not at once")

    def plain():
        t2 = mid(r.task(channel="q/l5"))
        r.claim("alpha", t2, leaseMs=60000)
        r.advance(61000)
        head = r.head()
        r.events("boards=alpha")
        r.eq(r.head(), head, "the head after a plain pull over a lapse")
    r.part("a plain pull", plain)

    def real_clock():
        r.call("PUT", "/test/clock", who="control", body={"now": None})
        t3 = mid(r.task(channel="q/l5"))
        r.claim("alpha", t3, leaseMs=2000)
        start = r.head()
        a, took = timed(lambda: r.events(f"boards=alpha&after={start}&types=message.posted&wait=5000", timeout=15))
        r.eq(a.at("events"), [], "the long-poll's events")
        r.true(4.5 <= took < 9, f"the long-poll took {took:.1f} s, not about 5 s")
        r.true(any(e.get("type") == "task.expired" for e in task_events(r, t3, start)),
               "the head did not move past a recorded task.expired")
    r.part("a lapse during the wait", real_clock)

    def not_readable():
        r.call("PUT", "/test/clock", who="control", body={"now": None})
        t4 = mid(r.task(channel="q/l5"))
        r.claim("alpha", t4, leaseMs=1000)
        # From the head, so she waits while the lease lapses: the task's earlier events would end the wait at once.
        _, took = timed(lambda: r.events(f"ids=test:alpha:{t4}&after={r.head()}&wait=3000", who="carol", timeout=15))
        r.true(took >= 0.9, f"carol's pull took {took:.1f} s, so it ended before the lease lapsed")
        r.true(not any(e.get("type") == "task.expired" for e in task_events(r, t4)),
               "carol's pull recorded the lapse of a task on a board she cannot read")
        r.eq(r.task_view("alpha", t4).get("state"), "ready", "the task's state after its lease lapsed")
    r.part("carol, who cannot read alpha", not_readable)

    def already_lapsed():
        r.call("PUT", "/test/clock", who="control", body={"now": None})
        t5 = mid(r.task(channel="q/l5"))
        r.claim("alpha", t5, leaseMs=60000)
        r.advance(61000)
        r.events(f"ids=test:alpha:{t5}&after={r.head()}&wait=500", who="carol", timeout=15)
        r.true(not any(e.get("type") == "task.expired" for e in task_events(r, t5)),
               "carol's pull recorded a lapse that was already there when it started")
    r.part("carol, with the lapse already there", already_lapsed)


@rule("R-LEASE-6 a checkout takes a lease up to maxCheckoutLeaseMs and shows claim.checkout", area=AREA)
def lease_6(r):
    r.reset()
    c = r.claim("alpha", mid(r.task(channel="q/l6")), checkout=True, leaseMs=172800000)
    r.eq((c.at("leaseMs"), c.at("task", "claim").get("checkout")), (172800000, True),
         "a checkout of 2 days: leaseMs and claim.checkout")
    c = r.claim("alpha", mid(r.task(channel="q/l6")), leaseMs=172800000)
    r.eq(c.at("leaseMs"), 86400000, "a plain claim of 2 days: leaseMs")


@rule("R-LEASE-7 break needs manage; it clears the claim and leaves the task ready", area=AREA)
def lease_7(r):
    r.reset()
    t = mid(r.task(channel="q/l7"))
    c = r.claim("alpha", t, checkout=True)
    r.expect(op(r, "alpha", t, "break", {"reason": "stuck"}, who="bob"), 403, "forbidden", "bob breaks")
    a = op(r, "alpha", t, "break", {"reason": "stuck"}, who="dave")
    if r.expect(a, 200, what="dave breaks"):
        r.eq(a.at("task", "state"), "ready", "the state after the break")
    r.expect(op(r, "alpha", t, "complete", {"proof": URL_PROOF, **hold(c)}), 409, "claim_lost",
             "alice completes after the break")


@rule("R-LEASE-8 a long-poll waits in real time on a frozen test clock", area=AREA)
def lease_8(r):
    r.reset()
    start = r.head()
    a, took = timed(lambda: r.events(f"boards=alpha&after={start}&wait=1000", timeout=15))
    r.eq(a.at("events"), [], "the long-poll's events")
    r.true(0.8 <= took < 3, f"the long-poll took {took:.1f} s of real time, not about 1 s")
