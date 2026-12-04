"""Shared-task rule tests, part 1: meta, create, the view, join, claim and the holder operations, the completion
rules, finish, stops, events and idempotency (R-SHARE-1, 2, 4 to 10, 14, 16)."""
import re

from .cross_batch import op as batch_op, send
from .cross_link import qid
from .kit import URL_PROOF, mid
from .mcp_session import Mcp, ok
from .tasks_claim import claimers
from .shared_kit import (RESULT_KEYS, SHARED_KEYS, SINGLE_KEYS, WRONG, act, by_of, create, cred, done, join, label_of,
                         new, refused, shared_rule, state, stop_unless, thread_events, types_of, view)

TOKEN = re.compile(r"^[0-9a-f]{32}$")
NEW_TYPES = {"task.joined", "task.left", "task.result", "task.stopped"}


def reply_of(a):
    """The reply ID of a complete's own result: the last result of the task view in its answer."""
    results = a.at("task", "results") or [{}]
    return results[-1].get("result")


@shared_rule("R-SHARE-1 GET /meta lists shared-tasks, and the join and finish routes are served")
def share_1(r):
    r.reset()
    m = r.need(r.get("/meta", who=None), 200, what="GET /meta").body or {}
    r.true("shared-tasks" in (m.get("capabilities") or []), f"GET /meta capabilities {m.get('capabilities')}")
    t = mid(r.task(channel="q/s1"))
    refused(r, act(r, t, "join", who="bob"), "task_not_shared", "a join on a single task")
    refused(r, act(r, t, "finish", {"outcome": "completed"}), "task_not_shared", "a finish on a single task")


@shared_rule("R-SHARE-2 a create takes participation, max, completion and blind in their grammar; without "
             "participation: shared it ignores them")
def share_2(r):
    r.reset()
    single = r.call("POST", "/boards/alpha/tasks", body={"channel": "q/s2", "text": "x", "max": 2})
    if r.expect(single, 201, what="a create with max: 2 and no participation"):
        r.eq(sorted(single.at("task")), SINGLE_KEYS, "the keys of that single task's view")
    ignored = r.call("POST", "/boards/alpha/tasks", check_request=False,
                     body={"channel": "q/s2", "text": "x", "max": 0, "completion": "bogus", "blind": "x"})
    if r.expect(ignored, 201, what="a create with max 0, completion bogus and blind x, and no participation"):
        r.eq(sorted(ignored.at("task")), SINGLE_KEYS, "the keys of that single task's view")
    base = {"channel": "q/s2", "text": "x", "participation": "shared"}
    bad = [("completion", v) for v in ("quorum:0", "quorum:101", "quorum:01", "quorum:2x", "quorum:1\n", "all\n",
                                       "some", "quorum:", "quorum:１", "")]
    bad += [("max", v) for v in (0, 101, 1.5, "2", True, -1)] + [("blind", v) for v in ("x", 1)]
    for k, v in bad:
        a = r.call("POST", "/boards/alpha/tasks", body={**base, k: v}, check_request=False)
        r.expect(a, 400, "usage", f"a shared create with {k} {v!r}")
    for k, v in (("completion", "quorum:1"), ("completion", "quorum:100"), ("completion", "all"),
                 ("completion", "owner"), ("completion", "any"), ("max", 1), ("max", 100), ("blind", True)):
        a = r.call("POST", "/boards/alpha/tasks", body={**base, k: v})
        if r.expect(a, 201, what=f"a shared create with {k} {v!r}"):
            r.eq(a.at("task").get(k), v, f"the view's {k}")
    nul = r.call("POST", "/boards/alpha/tasks", body={**base, "max": None}, check_request=False)
    if r.expect(nul, 201, what="a shared create with max: null"):
        r.eq(nul.at("task").get("max", "absent"), None, "the view's max after max: null")
    made = create(r, channel="q/s2", max=2, completion="quorum:3")
    v = made.at("task")
    r.eq({k: v.get(k) for k in SHARED_KEYS},
         {"participation": "shared", "max": 2, "completion": "quorum:3", "blind": False, "participants": [],
          "results": []}, "the shared view of max 2, quorum:3")
    r.eq(sorted(v), sorted(SINGLE_KEYS + SHARED_KEYS), "the keys of a shared view")
    r.eq((v.get("claim"), v.get("state")), (None, "ready"), "claim and state of the new shared task")
    plain = create(r, channel="q/s2").at("task")
    r.eq((plain.get("max"), plain.get("completion"), plain.get("blind")), (None, "any", False), "the defaults")
    claimed = create(r, channel="q/s2", claim=True, max=1)
    r.eq(by_of(claimed.at("task", "participants")), ["alice"], "a shared create with claim: true joins alice")
    r.eq(claimed.at("task", "claim"), None, "and its claim stays null")
    # A create from a root that is already a single task returns that task (R-IDEM-8): no shared keys.
    root = mid(r.task(channel="q/s2", text="single first"))
    again = r.call("POST", "/boards/alpha/tasks", body={"root": root, "participation": "shared"})
    if r.true(again.status in (200, 201), f"a shared create from a single task's root: {again.what()}"):
        r.true("participation" not in (again.body or {}).get("task", {}),
               "a shared create from a single task's root returns the single task")


@shared_rule("R-SHARE-4 join adds a participation with its own epoch and token; the precedence of task_not_shared, "
             "task_waiting, task_claimed, task_full and task_assigned")
def share_4(r):
    r.reset()
    t = new(r, channel="q/s4", max=2)
    b = join(r, t, "bob")
    d = join(r, t, "dave")
    r.eq((b.at("epoch"), d.at("epoch")), (1, 2), "the epochs of bob's and dave's joins")
    r.true(all(TOKEN.match(str(x.at("token"))) for x in (b, d)) and b.at("token") != d.at("token"),
           "two distinct 32-hex tokens")
    r.eq(by_of(d.at("task", "participants")), ["bob", "dave"], "the participants after two joins")
    refused(r, join(r, t, "bob", expect=None), "task_claimed", "bob joins again")
    refused(r, join(r, t, "alice", expect=None), "task_full", "alice joins a full task")
    refused(r, act(r, t, "claim", who="alice"), "task_claimed", "alice claims a full task")
    single = mid(r.task(channel="q/s4"))
    refused(r, join(r, single, "bob", expect=None), "task_not_shared", "a join on a single task")
    finished = mid(r.task(channel="q/s4"))
    c = r.claim("alpha", finished)
    done(r, finished, "complete", {"proof": URL_PROOF, **cred(c)})
    refused(r, join(r, finished, "bob", expect=None), "task_not_shared", "a join on a completed single task")
    refused(r, join(r, "msg_nosuchmessage0", "bob", expect=None), "message_not_found", "a join on no message")
    open_need = mid(r.task(channel="q/s4", text="open"))
    waiting = new(r, channel="q/s4", needs=[open_need])
    refused(r, join(r, waiting, "bob", expect=None), "task_waiting", "a join on a waiting shared task")
    # task_waiting before task_claimed: bob has a result in the round, then the task waits on a need.
    w2 = new(r, channel="q/s4", completion="owner")
    done(r, w2, "complete", {"proof": URL_PROOF, **cred(join(r, w2, "bob"))}, who="bob")
    done(r, w2, "needs", {"needs": [open_need]})
    refused(r, join(r, w2, "bob", expect=None), "task_waiting", "bob, with a result, joins the waiting task")
    # task_claimed for an actor with a result in the round, before task_full.
    full = new(r, channel="q/s4", completion="owner", max=1)
    done(r, full, "complete", {"proof": URL_PROOF, **cred(join(r, full, "bob"))}, who="bob")
    join(r, full, "dave")
    refused(r, join(r, full, "bob", expect=None), "task_claimed", "bob, with a result, joins the full task")
    # task_full before task_assigned: a stranger whom `for` excludes joins a full task.
    mine = new(r, channel="q/s4", max=1, **{"for": "carol"})
    refused(r, join(r, mine, "bob", expect=None), "task_assigned", "bob joins a task for carol")
    join(r, mine, "carol")
    refused(r, join(r, mine, "bob", expect=None), "task_full", "bob joins the full task for carol")
    refused(r, act(r, mine, "claim", who="bob"), "task_claimed", "bob claims the full task for carol")
    # A claim on a shared task joins it (a 0.2.0 client).
    roomy = new(r, channel="q/s4")
    c = r.claim("alpha", roomy, who="bob")
    r.eq((c.at("epoch"), by_of(c.at("task", "participants")), c.at("task", "claim")), (1, ["bob"], None),
         "a claim on a shared task: epoch, participants and claim")
    r.true(TOKEN.match(str(c.at("token"))) is not None, "the claim on a shared task has a token")
    # The cap (DEFAULT D-112): with no max, 100 actors join; the 101st gets task_full, and task_claimed for a claim.
    cap = new(r, channel="q/s4cap")
    who = claimers(101)
    got = [join(r, cap, p, agent=a, expect=None) for p, a in who[:100]]
    r.eq([x.status for x in got], [200] * 100, "the 100 joins of a task with no max")
    refused(r, join(r, cap, who[100][0], agent=who[100][1], expect=None), "task_full", "the 101st actor's join")
    refused(r, act(r, cap, "claim", who=who[100][0], agent=who[100][1]), "task_claimed", "the 101st actor's claim")


@shared_rule("R-SHARE-5 a shared task is ready while it takes joins and claimed when it takes none; claim-ready "
             "never selects it")
def share_5(r):
    r.reset()
    t = new(r, channel="s5/q", max=2)

    def listed(s):
        a = r.need(r.get(f"/boards/alpha/tasks?state={s}"), 200, what=f"GET tasks?state={s}")
        return {m.get("message", {}).get("id"): m.get("task", {}).get("state") for m in a.at("tasks")}

    r.eq(listed("ready").get(t), "ready", "state=ready with no participant")
    join(r, t, "bob")
    r.eq(listed("ready").get(t), "ready", "state=ready after one join of two")
    join(r, t, "dave")
    r.true(t not in listed("ready"), "state=ready after the second join lists the full task")
    r.eq(listed("claimed").get(t), "claimed", "state=claimed after the second join")
    a = r.call("POST", "/boards/alpha/tasks/claim-ready", who="carol", body={"channel": "s5/"})
    refused(r, a, "nothing_ready", "claim-ready in s5/ with one ready shared task")
    t2 = new(r, channel="s6/q")
    refused(r, r.call("POST", "/boards/alpha/tasks/claim-ready", who="carol", body={"channel": "s6/"}),
            "nothing_ready", "claim-ready in s6/ with a shared task that takes joins")
    single = mid(r.task(channel="s6/q", text="single"))
    a = r.call("POST", "/boards/alpha/tasks/claim-ready", who="carol", body={"channel": "s6/"})
    if r.expect(a, 200, what="claim-ready in s6/ with a shared task first and a single task after it"):
        r.eq(a.at("message", "id"), single, "claim-ready takes the single task")
    # Under all, the round's first result closes joins: claimed while a participant is active.
    al = new(r, channel="s7/q", completion="all")
    b = join(r, al, "bob")
    join(r, al, "dave")
    done(r, al, "complete", {"proof": URL_PROOF, **cred(b)}, who="bob")
    r.eq(state(r, al), "claimed", "an all task after its first result, with dave active")
    refused(r, join(r, al, "carol", expect=None), "task_full", "carol joins it")
    r.true(al not in listed("ready"), "state=ready lists it")
    r.eq(state(r, t2), "ready", "a shared task with no participant")
    # The cap counts results too: 100 results and no active participation is claimed, at the owner's finish.
    cap = new(r, channel="s8/q", completion="owner")
    for p, a in claimers(100):
        j = join(r, cap, p, agent=a)
        done(r, cap, "fail", {"reason": f"no from {a}", **cred(j)}, who=p, agent=a)
    v = view(r, cap)
    r.eq((v.get("state"), v.get("participants"), len(v.get("results") or [])), ("claimed", [], 100),
         "a task with 100 failed results")
    r.true(cap not in listed("ready"), "state=ready lists the task at the cap")
    r.eq(listed("claimed").get(cap), "claimed", "state=claimed lists the task at the cap")
    refused(r, join(r, cap, "carol", expect=None), "task_full", "carol joins the task at the cap")


@shared_rule("R-SHARE-6 renew, release, complete and fail act on one participation, named by epoch or by the record; "
             "block gets task_state")
def share_6(r):
    r.reset()
    t = new(r, channel="q/s6", completion="owner")
    b = join(r, t, "bob")
    d = join(r, t, "dave")
    refused(r, act(r, t, "renew", {"epoch": d.at("epoch"), "token": "f" * 32}, who="bob"), "claim_lost",
            "bob renews with dave's epoch and a wrong token")
    done(r, t, "renew", cred(b), who="bob")
    # The actor is never checked: bob renews dave's participation with dave's epoch and token.
    other = done(r, t, "renew", cred(d), who="bob")
    r.eq(by_of(other.at("task", "participants")), ["bob", "dave"], "the participants after bob renews dave's")
    a = done(r, t, "complete", {"proof": URL_PROOF, "result": "bob's result"}, who="bob")
    results = a.at("task", "results")
    r.eq([(x.get("by"), x.get("outcome")) for x in results], [("bob", "completed")], "the results after bob's")
    # A result entry carries reason only in the thread read's task view and the snapshot record (0.4.0 amendment).
    r.eq(sorted(results[0]) if results else [], [k for k in RESULT_KEYS if k != "reason"],
         "the keys of a result in the complete result, without reason (R-SHARE-3)")
    r.eq([sorted(x) for x in view(r, t).get("results") or []], [RESULT_KEYS], "the keys of a result in the thread read")
    reply = results[0].get("result") if results else None
    th = r.thread("alpha", t).body or {}
    r.true(reply in [m.get("id") for m in th.get("replies") or []], "bob's result reply is in the thread")
    r.eq(by_of(a.at("task", "participants")), ["dave"], "the participants after bob's result")
    refused(r, act(r, t, "renew", cred(b), who="bob"), "claim_lost", "bob renews with his credentials")
    refused(r, act(r, t, "renew", {}, who="bob"), "claim_not_held", "bob renews with no credentials")
    refused(r, act(r, t, "block", {"reason": "x", **cred(d)}, who="dave"), "task_state", "dave blocks")
    refused(r, act(r, t, "block", {"reason": "x", **WRONG}, who="dave"), "claim_lost",
            "dave blocks with no participation's credentials")
    long = "\U0001F600" * 1001
    r.expect(act(r, t, "fail", {"reason": long, **cred(d)}, who="dave", check_request=False), 400, "usage",
             "dave fails with a reason of 1,001 code points")
    r.eq(by_of(view(r, t).get("participants")), ["dave"], "dave's participation after the refused fail")
    one = mid(r.task(channel="q/s6"))
    c = r.claim("alpha", one)
    done(r, one, "fail", {"reason": "x" * 10000, **cred(c)})
    left = done(r, t, "release", {}, who="dave")
    r.eq((left.at("task", "participants"), left.at("task", "state")), ([], "ready"), "after dave releases")
    f = new(r, channel="q/s6", completion="owner")
    fb = join(r, f, "bob")
    a = done(r, f, "fail", {"reason": "\U0001F600" * 1000, **cred(fb)}, who="bob")
    r.eq([(x.get("by"), x.get("outcome"), x.get("result"), "reason" in x) for x in a.at("task", "results")],
         [("bob", "failed", None, False)], "a failed result in the fail result, without reason (R-SHARE-3)")
    r.eq([(x.get("by"), x.get("outcome"), x.get("reason"), x.get("result")) for x in view(r, f).get("results") or []],
         [("bob", "failed", "\U0001F600" * 1000, None)], "a failed result with a reason of 1,000 code points, in the "
                                                          "thread read")
    r.eq(len((r.thread("alpha", f).body or {}).get("replies") or []), 0, "fail writes no reply")
    refused(r, act(r, f, "fail", {"reason": "again"}, who="bob"), "claim_not_held", "bob fails again")


@shared_rule("R-SHARE-7 the completion rules any, quorum, all and owner")
def share_7(r):
    r.reset()
    proof = {"proof": URL_PROOF}

    def any_rule():
        t = new(r, channel="q/s7", completion="any")
        b, d = join(r, t, "bob"), join(r, t, "dave")
        r.eq(done(r, t, "fail", {"reason": "no", **cred(b)}, who="bob").at("task", "state"), "ready",
             "any: after a failed result")
        a = done(r, t, "complete", {**proof, **cred(d)}, who="dave")
        r.eq(a.at("task", "state"), "completed", "any: after a completed result")
        r.eq(a.at("task", "result"), (a.at("task", "results") or [{}])[-1].get("result"), "any: the task's result")

    def quorum():
        t = new(r, channel="q/s7", completion="quorum:2")
        b, c, d = join(r, t, "bob"), join(r, t, "carol"), join(r, t, "dave")
        done(r, t, "fail", {"reason": "no", **cred(b)}, who="bob")
        r.true(done(r, t, "complete", {**proof, **cred(c)}, who="carol").at("task", "state") in ("ready", "claimed"),
               "quorum:2 after one failed and one completed result")
        r.eq(done(r, t, "complete", {**proof, **cred(d)}, who="dave").at("task", "state"), "completed",
             "quorum:2 after the second completed result")
        q = new(r, channel="q/s7", completion="quorum:2")
        done(r, q, "complete", {**proof, **cred(join(r, q, "bob"))}, who="bob")
        done(r, q, "finish", {"outcome": "failed", "reason": "again"})
        done(r, q, "reopen")
        r.true(done(r, q, "complete", {**proof, **cred(join(r, q, "carol"))}, who="carol").at("task", "state")
               != "completed", "quorum:2 counts only this round: one completed result after a reopen")
        one = new(r, channel="q/s7", completion="quorum:2", **{"for": "bob"})
        done(r, one, "complete", {**proof, **cred(join(r, one, "bob"))}, who="bob")
        r.eq(state(r, one), "ready", "quorum:2 for bob alone, after bob's result: open")

    def all_rule():
        t = new(r, channel="q/s7", completion="all", max=2)
        b, d = join(r, t, "bob"), join(r, t, "dave")
        first = done(r, t, "complete", {**proof, **cred(b)}, who="bob")
        r.eq(first.at("task", "state"), "claimed", "all: after the first result, with dave active")
        a = done(r, t, "fail", {"reason": "no", **cred(d)}, who="dave")
        r.eq((a.at("task", "state"), a.at("task", "result")), ("completed", reply_of(first)),
             "all: after the last result, the state and bob's reply as the result")
        f = new(r, channel="q/s7", completion="all")
        fb, fd = join(r, f, "bob"), join(r, f, "dave")
        done(r, f, "fail", {"reason": "first", **cred(fb)}, who="bob")
        a = done(r, f, "fail", {"reason": "last", **cred(fd)}, who="dave")
        r.eq((a.at("task", "state"), a.at("task", "reason")), ("failed", "last"), "all: every result failed")
        lv = new(r, channel="q/s7", completion="all")
        lb, ld = join(r, lv, "bob"), join(r, lv, "dave")
        done(r, lv, "release", cred(lb), who="bob")
        r.eq(done(r, lv, "complete", {**proof, **cred(ld)}, who="dave").at("task", "state"), "completed",
             "all: bob left before the first result, dave completes")
        late = new(r, channel="q/s7", completion="all")
        xb, xd = join(r, late, "bob"), join(r, late, "dave")
        done(r, late, "complete", {**proof, **cred(xb)}, who="bob")
        r.eq(done(r, late, "release", cred(xd), who="dave").at("task", "state"), "completed",
             "all: dave leaves after bob's result")

    def blind_all():
        t = new(r, channel="q/s7", completion="all", blind=True)
        b, d = join(r, t, "bob"), join(r, t, "dave")
        done(r, t, "fail", {"reason": "bob's secret", **cred(b)}, who="bob")
        done(r, t, "fail", {"reason": "dave's secret", **cred(d)}, who="dave")
        for who in ("alice", "bob", "dave", "carol"):
            v = view(r, t, who=who)
            r.eq((v.get("state"), v.get("reason")), ("failed", "every result failed"), f"{who} reads the blind task")

    def owner():
        t = new(r, channel="q/s7", completion="owner")
        r.eq(done(r, t, "complete", {**proof, **cred(join(r, t, "bob"))}, who="bob").at("task", "state"), "ready",
             "owner: after a completed result")

    for name, fn in (("any", any_rule), ("quorum", quorum), ("all", all_rule), ("blind all", blind_all),
                     ("owner", owner)):
        r.part(name, fn)


@shared_rule("R-SHARE-8 finish is the owner's: completed takes the latest completed result, failed sets the reason; "
             "its precedence")
def share_8(r):
    r.reset()
    proof = {"proof": URL_PROOF}
    t = new(r, channel="q/s8", completion="owner")
    refused(r, act(r, t, "finish", {"outcome": "completed"}), "task_state", "finish completed with no result")
    done(r, t, "complete", {**proof, **cred(join(r, t, "bob"))}, who="bob")
    last = done(r, t, "complete", {**proof, **cred(join(r, t, "dave"))}, who="dave")
    a = done(r, t, "finish", {"outcome": "completed", "reason": "ignored"})
    r.eq((a.at("task", "state"), a.at("task", "result")), ("completed", reply_of(last)),
         "finish completed: the state and the latest result's reply")
    r.eq(a.at("task", "reason"), None, "a reason on finish completed is ignored")
    other = new(r, channel="q/s8")
    refused(r, act(r, other, "finish", {"outcome": "failed", "reason": "no"}, who="bob"), "task_not_owned",
            "bob, a stranger, finishes alice's task")
    single = mid(r.task(channel="q/s8"))
    refused(r, act(r, single, "finish", {"outcome": "failed", "reason": "no"}), "task_not_shared",
            "finish on a single task")
    r.expect(act(r, single, "finish", {"outcome": "done"}, check_request=False), 400, "usage",
             "finish with outcome done, on a single task")
    r.expect(act(r, single, "finish", {"outcome": "failed"}, check_request=False), 400, "usage",
             "finish failed without a reason, on a single task")
    r.expect(act(r, single, "finish", {}, check_request=False), 400, "usage", "finish with no outcome")
    long = "\U0001F600" * 1001
    for x, what in ((single, "a single task"), (other, "a shared task")):
        r.expect(act(r, x, "finish", {"outcome": "failed", "reason": long}, check_request=False), 400, "usage",
                 f"finish failed with a reason of 1,001 code points, on {what}")
    refused(r, act(r, "msg_nosuchmessage0", "finish", {"outcome": "completed"}), "message_not_found",
            "finish on no message")
    c = r.claim("alpha", single)
    done(r, single, "complete", {**proof, **cred(c)})
    refused(r, act(r, single, "finish", {"outcome": "completed"}), "task_not_shared", "finish on a completed "
            "single task")
    refused(r, act(r, t, "finish", {"outcome": "failed", "reason": "x"}, who="bob"), "task_finished",
            "bob, a stranger, finishes the completed shared task")
    refused(r, act(r, other, "finish", {"outcome": "completed"}, who="bob"), "task_state",
            "bob, a stranger, finishes completed a task with no result")
    for completion in ("any", "all", "quorum:3"):
        x = new(r, channel="q/s8", completion=completion)
        join(r, x, "dave")
        done(r, x, "fail", {"reason": "theirs", **cred(join(r, x, "bob"))}, who="bob")
        f = done(r, x, "finish", {"outcome": "failed", "reason": "\U0001F600" * 1000})
        r.eq((f.at("task", "state"), f.at("task", "reason")), ("failed", "\U0001F600" * 1000),
             f"finish failed under {completion}, with a reason of 1,000 code points")
    # Finish readies waiters on another board, after the lapses there are recorded (R-LEASE-2).
    need = new(r, channel="q/s8", completion="owner")
    w = mid(r.task(board="beta", channel="q/s8", needs=[qid("alpha", need)]))
    done(r, need, "complete", {**proof, **cred(join(r, need, "bob"))}, who="bob")
    lapsing = mid(r.task(board="beta", channel="q/s8"))
    r.claim("beta", lapsing, who="carol", leaseMs=1000)
    r.advance(2000)
    start = r.head()
    done(r, need, "finish", {"outcome": "completed"})
    r.eq(state(r, w, board="beta"), "ready", "the waiter on beta after the finish")
    r.eq([(e.get("type"), (e.get("message") or {}).get("id")) for e in r.all_events(boards="beta", after=start)],
         [("task.expired", lapsing), ("task.ready", lapsing), ("task.ready", w)],
         "beta's events: the lapse there is recorded before the waiter's task.ready")


@shared_rule("R-SHARE-9 completion, failure, cancel, finish and delete stop every active participation, oldest first, "
             "after the finishing event and before the waiters' task.ready")
def share_9(r):
    r.reset()
    proof = {"proof": URL_PROOF}
    t = new(r, channel="q/s9", completion="owner")
    done(r, t, "complete", {**proof, **cred(join(r, t, "bob"))}, who="bob")
    d = join(r, t, "dave")
    start = r.head()
    done(r, t, "finish", {"outcome": "completed"})
    ev = [e for e in thread_events(r, start, t) if e.get("type", "").startswith("task.")]
    r.eq([(e.get("type"), e.get("payload") if e.get("type") == "task.stopped" else None) for e in ev],
         [("task.completed", None), ("task.stopped", {"by": "dave", "epoch": 2})], "the events after the finish")
    refused(r, act(r, t, "complete", {**proof, **cred(d)}, who="dave"), "task_finished", "dave completes")
    refused(r, act(r, t, "renew", {}, who="dave"), "task_finished", "dave renews with no credentials")

    def case(name, completion, readies, prep, end):
        def go():
            x = new(r, channel="q/s9", completion=completion)
            w = mid(r.task(board="beta", channel="q/s9", needs=[qid("alpha", x)]))
            parts = {who: join(r, x, who) for who in ("bob", "carol", "dave")}
            gone = prep(x, parts)
            start = r.head()
            end(x, parts)
            evs = [e for e in r.all_events(boards="alpha,beta", after=start)
                   if (e.get("message") or {}).get("id") in (x, w)]
            types = types_of(evs)
            stops = [e.get("payload") for e in evs if e.get("type") == "task.stopped"]
            want = [{"by": who, "epoch": p.at("epoch")} for who, p in parts.items() if who not in gone]
            r.eq(stops, want, f"{name}: the task.stopped payloads, oldest first")
            at = [i for i, e in enumerate(evs) if e.get("type") == "task.stopped"]
            finishing = [i for i, e in enumerate(evs) if e.get("type") in ("task.completed", "task.failed",
                                                                           "task.canceled")]
            r.true(bool(at) and bool(finishing) and finishing[0] < at[0],
                   f"{name}: the finishing event before the first task.stopped: {types}")
            ready = [i for i, e in enumerate(evs) if e.get("type") == "task.ready"
                     and (e.get("message") or {}).get("id") == w]
            if readies:
                r.true(bool(ready) and bool(at) and ready[0] > at[-1],
                       f"{name}: the waiter's task.ready after every task.stopped: {types}")
            else:
                r.eq(ready, [], f"{name}: the waiter's task.ready")
            for who, p in parts.items():
                if who not in gone:
                    refused(r, act(r, x, "renew", cred(p), who=who), "task_finished", f"{name}: {who} renews")
            items = r.need(r.get("/inbox", who="carol"), 200, what="carol's inbox").at("items") or []
            r.eq([i.get("id") for i in items if x in str(i.get("id"))], [], f"{name}: carol's inbox items for it")
        r.part(name, go)

    def bob_completes(x, parts):
        done(r, x, "complete", {**proof, **cred(parts["bob"])}, who="bob")
        return {"bob"}

    nothing = (lambda x, parts: set())
    case("completion", "any", True, nothing,
         lambda x, parts: done(r, x, "complete", {**proof, **cred(parts["bob"])}, who="bob") and
         parts.pop("bob"))
    case("finish completed", "owner", True, bob_completes, lambda x, parts: done(r, x, "finish", {"outcome": "completed"}))
    case("finish failed", "owner", False, nothing,
         lambda x, parts: done(r, x, "finish", {"outcome": "failed", "reason": "x"}))
    case("cancel", "owner", False, nothing, lambda x, parts: done(r, x, "cancel", {"reason": "x"}))
    case("delete of the root", "owner", False, nothing,
         lambda x, parts: r.need(r.call("DELETE", f"/boards/alpha/messages/{x}"), 200, what="delete the root"))


@shared_rule("R-SHARE-10 each operation on a shared task emits exactly its events, in order, each with the message "
             "as stored right after its own change")
def share_10(r):
    r.reset()
    proof = {"proof": URL_PROOF}
    pre = {}

    def prepare():
        pre["open"] = new(r, channel="q/s10")
        pre["two"] = new(r, channel="q/s10", max=2)
        pre["one"] = join(r, pre["two"], "bob")
        pre["full"] = new(r, channel="q/s10", max=2, completion="owner")
        pre["fb"], pre["fd"] = join(r, pre["full"], "bob"), join(r, pre["full"], "dave")
        pre["solo"] = new(r, channel="q/s10", completion="owner")
        pre["sb"] = join(r, pre["solo"], "bob")
        pre["anyt"] = new(r, channel="q/s10", completion="any")
        pre["ab"] = join(r, pre["anyt"], "bob")
        pre["all"] = new(r, channel="q/s10", completion="all")
        pre["lb"], pre["ld"] = join(r, pre["all"], "bob"), join(r, pre["all"], "dave")
        pre["alllast"] = new(r, channel="q/s10", completion="all")
        pre["xb"], pre["xd"] = join(r, pre["alllast"], "bob"), join(r, pre["alllast"], "dave")
        done(r, pre["alllast"], "complete", {**proof, **cred(pre["xb"])}, who="bob")
        pre["allthree"] = new(r, channel="q/s10", completion="all")
        pre["tb"], pre["td"] = join(r, pre["allthree"], "bob"), join(r, pre["allthree"], "dave")
        join(r, pre["allthree"], "carol")
        done(r, pre["allthree"], "complete", {**proof, **cred(pre["tb"])}, who="bob")
        pre["allfail"] = new(r, channel="q/s10", completion="all")
        pre["yb"] = join(r, pre["allfail"], "bob")
        pre["failed"] = new(r, channel="q/s10", completion="owner")
        done(r, pre["failed"], "finish", {"outcome": "failed", "reason": "x"})
        pre["need"] = mid(r.task(channel="q/s10", text="open need"))
        pre["waiting"] = new(r, channel="q/s10", needs=[pre["need"]])
        pre["root"] = mid(r.post(channel="q/s10"))

    def on(key, name, body=None, creds=None, who="alice"):
        return lambda: done(r, pre[key], name, {**(body or {}), **(cred(pre[creds]) if creds else {})}, who=who)

    cases = [
        ("create", "open", ["task.created", "task.ready"], lambda: create(r, channel="q/s10")),
        ("create with claim: true", None, ["task.created", "task.ready", "task.joined"],
         lambda: create(r, channel="q/s10", claim=True)),
        ("create with claim: true and max 1", None, ["task.created", "task.ready", "task.joined", "labels.changed"],
         lambda: create(r, channel="q/s10", claim=True, max=1)),
        ("create from a root", "root", ["labels.changed", "task.created", "task.ready"],
         lambda: r.need(r.post_json("/boards/alpha/tasks", {"root": pre["root"], "participation": "shared"}), 201,
                        what="create from a root")),
        ("join", "open", ["task.joined"], lambda: join(r, pre["open"], "bob")),
        ("claim", "open", ["task.joined"], lambda: r.claim("alpha", pre["open"], who="bob")),
        ("a filling join", "two", ["task.joined", "labels.changed"], lambda: join(r, pre["two"], "dave")),
        ("renew", "two", ["task.renewed"], on("two", "renew", creds="one", who="bob")),
        ("release, still ready", "two", ["task.left"], on("two", "release", creds="one", who="bob")),
        ("release of a full task", "full", ["task.left", "task.ready"], on("full", "release", creds="fb", who="bob")),
        ("complete under owner", "solo", ["message.posted", "task.result"],
         on("solo", "complete", proof, "sb", "bob")),
        ("fail under owner", "solo", ["task.result"], on("solo", "fail", {"reason": "x"}, "sb", "bob")),
        ("complete of a full task", "full", ["message.posted", "task.result", "task.ready"],
         on("full", "complete", proof, "fb", "bob")),
        ("complete under any", "anyt", ["message.posted", "task.result", "task.completed"],
         on("anyt", "complete", proof, "ab", "bob")),
        ("the first result under all", "all", ["message.posted", "task.result", "labels.changed"],
         on("all", "complete", proof, "lb", "bob")),
        ("a leave under all after a result, still claimed", "allthree", ["task.left"],
         on("allthree", "release", creds="td", who="dave")),
        ("the last result under all", "alllast", ["message.posted", "task.result", "task.completed"],
         on("alllast", "complete", proof, "xd", "dave")),
        ("the only result under all, failed", "allfail", ["task.result", "task.failed"],
         on("allfail", "fail", {"reason": "x"}, "yb", "bob")),
        ("break, still ready", "two", ["task.broken"], on("two", "break", {"reason": "x", "epoch": 1}, who="dave")),
        ("break of a full task", "full", ["task.broken", "task.ready"],
         on("full", "break", {"reason": "x", "epoch": 2}, who="dave")),
        ("finish", "two", ["task.failed", "task.stopped"], on("two", "finish", {"outcome": "failed", "reason": "x"})),
        ("cancel", "open", ["task.canceled"], on("open", "cancel", {"reason": "x"})),
        ("reopen", "failed", ["task.reopened", "task.ready"], on("failed", "reopen")),
        ("assign", "open", ["task.assigned"], on("open", "assign", {"for": "bob"})),
        ("needs that readies", "waiting", ["task.needs", "task.ready"], on("waiting", "needs", {"needs": []})),
    ]
    for what, key, expected, fn in cases:
        def one(key=key, expected=expected, fn=fn):
            prepare()
            start = r.head()
            got = fn()
            t = pre[key] if key else got.at("message", "id")
            evs = [e for e in r.all_events(after=start)]
            r.eq(types_of(evs), expected, "the event types after the operation")
            return t, evs
        r.part(what, one)

    def labels():
        prepare()
        start = r.head()
        join(r, pre["two"], "dave")
        evs = r.all_events(after=start)
        r.eq([(e.get("type"), label_of(e)) for e in evs], [("task.joined", "ready"), ("labels.changed", "claimed")],
             "a filling join: each event's board.task")
        r.eq((evs[-1].get("payload") or {}).get("set") if evs else None, {"board.task": "claimed"},
             "the labels.changed payload's set")
        start = r.head()
        done(r, pre["alllast"], "complete", {**proof, **cred(pre["xd"])}, who="dave")
        evs = [e for e in r.all_events(after=start) if e.get("type") != "message.posted"]
        r.eq([(e.get("type"), label_of(e)) for e in evs], [("task.result", "claimed"), ("task.completed", "completed")],
             "the last result under all: each event's board.task")
        r.eq([(e.get("type"), sorted(e.get("payload") or {})) for e in evs if e.get("type") == "task.result"],
             [("task.result", ["by", "epoch", "outcome", "result"])], "task.result's payload keys")
    r.part("each event's message", labels)


@shared_rule("R-SHARE-10 a client that folds only the 0.2.0 event types keeps the thread read's board.task label "
             "(DEFAULT D-80)")
def share_10_mirror(r):
    r.reset()
    proof = {"proof": URL_PROOF}
    start = r.head()
    t = new(r, channel="q/m", completion="all", max=2)
    labels = {}

    def check(step):
        for e in r.all_events(after=labels.get("_cursor", start)):
            if e.get("type") not in NEW_TYPES and e.get("message"):
                labels[e["message"]["id"]] = label_of(e)
        labels["_cursor"] = r.head()
        read = (r.thread("alpha", t).body or {}).get("message", {}).get("labels", {}).get("board.task")
        r.eq(labels.get(t), read, f"after {step}: the folded board.task against the thread read")

    check("create")
    b = join(r, t, "bob", leaseMs=60000)
    check("bob joins")
    d = join(r, t, "dave")
    check("dave joins and fills it")
    done(r, t, "release", cred(b), who="bob")
    check("bob leaves")
    b = join(r, t, "bob", leaseMs=60000)
    check("bob joins again")
    done(r, t, "complete", {**proof, **cred(d)}, who="dave")
    check("dave's result")
    r.advance(61000)
    r.post(channel="q/m-other", who="carol")
    check("bob's lapse, recorded")
    o = new(r, channel="q/m", completion="owner", max=1)
    t = o
    join(r, o, "bob")
    check("a filling join under owner")
    done(r, o, "finish", {"outcome": "failed", "reason": "x"})
    check("finish with an active participant")
    done(r, o, "reopen")
    check("reopen")


@shared_rule("R-SHARE-14 join and finish key on the task; a join replay returns its token while the participation "
             "lasts; the held-claim record names the actor's latest participation")
def share_14(r):
    r.reset()
    proof = {"proof": URL_PROOF}
    t = new(r, channel="q/s14", completion="owner")
    a = join(r, t, "bob", key="j1")
    again = join(r, t, "bob", key="j1")
    r.eq((again.body.get("replayed"), again.at("epoch"), again.at("token")), (True, a.at("epoch"), a.at("token")),
         "bob's join replayed with j1")
    # The scope's kind is the pair (operation, target) (R-IDEM-3): a claim with the join's key is a claim of its own.
    cl = act(r, t, "claim", {}, who="bob", key="j1")
    r.expect(cl, 409, "task_claimed", "bob's claim with the join's key j1")
    r.eq((cl.body or {}).get("replayed"), None, "bob's claim with j1 is not a replay of the join")
    done(r, t, "complete", proof, who="bob", key="c1")
    c = act(r, t, "complete", proof, who="bob", key="c1")
    if r.expect(c, 200, what="bob's complete again with c1, after his record ended"):
        r.eq(c.body.get("replayed"), True, "the complete's replay")
    ended = join(r, t, "bob", key="j1")
    r.eq((ended.body.get("replayed"), ended.at("epoch"), ended.body.get("token")), (True, a.at("epoch"), None),
         "bob's join replayed after his participation ended")

    two = new(r, channel="q/s14", completion="owner")
    jb = join(r, two, "bob", key="jb")
    jd = join(r, two, "dave", key="jd")
    done(r, two, "release", {}, who="bob")
    r.eq(join(r, two, "dave", key="jd").body.get("token"), jd.at("token"), "dave's join replay after bob leaves")
    r.eq(join(r, two, "bob", key="jb").body.get("token"), None, "bob's join replay after he left")
    done(r, two, "renew", {}, who="dave")
    refused(r, act(r, two, "renew", {}, who="bob"), "claim_not_held", "bob renews with no credentials after he left")

    lapse = new(r, channel="q/s14", completion="owner")
    first = join(r, lapse, "bob", leaseMs=1000)
    r.advance(2000)
    refused(r, act(r, lapse, "renew", {}, who="bob"), "claim_lost", "bob renews with no credentials after his lapse")
    rejoin = join(r, lapse, "bob")
    r.true(rejoin.at("epoch") > first.at("epoch"), f"the rejoin's epoch {rejoin.at('epoch')} after {first.at('epoch')}")
    renewed = done(r, lapse, "renew", {}, who="bob")
    r.eq(renewed.body.get("epoch", rejoin.at("epoch")), rejoin.at("epoch"), "the renew with no credentials")
    r.eq(by_of(view(r, lapse).get("participants")), ["bob"], "the participants after the renew")
    done(r, lapse, "finish", {"outcome": "failed", "reason": "x"})
    refused(r, act(r, lapse, "renew", {}, who="bob"), "task_finished", "bob renews after the finish")
    fin = new(r, channel="q/s14", completion="owner")
    done(r, fin, "finish", {"outcome": "failed", "reason": "once"}, key="f1")
    rep = act(r, fin, "finish", {"outcome": "failed", "reason": "once"}, key="f1")
    if r.expect(rep, 200, what="the finish again with f1"):
        r.eq(rep.body.get("replayed"), True, "the finish's replay")
    # /batch serves task.join and task.finish, and each op result is what the single endpoint gives (R-BATCH-5).
    bt = new(r, channel="q/s14", completion="owner")
    single = join(r, new(r, channel="q/s14", completion="owner"), "dave")
    jr = send(r, [batch_op("task.join", "s14:bj", {}, target=bt)], who="bob", what="bob's /batch join")
    res = (jr.at("results") or [{}])[0]
    r.eq((res.get("status"), sorted(res.get("result") or {})), (200, sorted(single.body)),
         "a /batch task.join: its status and keys, as the single join's")
    r.eq(by_of(view(r, bt).get("participants")), ["bob"], "the participants after the /batch join")
    fr = send(r, [batch_op("task.finish", "s14:bf", {"outcome": "failed", "reason": "batched"}, target=bt)],
              what="alice's /batch finish")
    res = (fr.at("results") or [{}])[0]
    r.eq((res.get("status"), ((res.get("result") or {}).get("task") or {}).get("state")), (200, "failed"),
         "a /batch task.finish")


@shared_rule("R-SHARE-16 waystone_tasks takes join, finish and the shared create fields, and names a missing argument")
def share_16(r):
    r.reset()
    s = Mcp(r)
    err, text = s.tool("waystone_tasks", {"op": "finish"})
    r.true(err and str(text).split("\n")[0] == "usage: waystone_tasks op=finish needs: id, outcome",
           f"waystone_tasks op=finish: isError {err}, text {str(text)[:120]!r}")
    err, text = s.tool("waystone_tasks", {"op": "join"})
    r.true(err and str(text).split("\n")[0] == "usage: waystone_tasks op=join needs: id",
           f"waystone_tasks op=join: isError {err}, text {str(text)[:120]!r}")
    made = ok(r, s.tool("waystone_tasks", {"op": "create", "board": "alpha", "id": "k1", "channel": "q/s16",
                                          "text": "shared over MCP", "participation": "shared", "max": 2,
                                          "completion": "owner", "blind": True}), "a shared create")
    t = (made.get("message") or {}).get("id")
    v = made.get("task") or {}
    r.eq({k: v.get(k) for k in ("participation", "max", "completion", "blind")},
         {"participation": "shared", "max": 2, "completion": "owner", "blind": True}, "the MCP create's view")
    err, text = s.tool("waystone_tasks", {"op": "finish", "board": "alpha", "id": t, "outcome": "failed"})
    first = str(text).split("\n")[0]
    r.true(err and first.startswith("usage: waystone_tasks op=finish needs:") and "reason" in first,
           f"finish failed without a reason: {str(text)[:120]!r}")
    err, text = s.tool("waystone_tasks", {"op": "finish", "board": "alpha", "id": t, "outcome": "completed"})
    r.true(err and str(text).startswith("task_state: "), f"finish completed with no result: {str(text)[:120]!r}")
    bob = Mcp(r, who="bob")
    j = ok(r, bob.tool("waystone_tasks", {"op": "join", "board": "alpha", "id": t}), "bob's join over MCP")
    r.true(TOKEN.match(str(j.get("token"))) is not None and isinstance(j.get("epoch"), int),
           f"the MCP join's epoch and token: {j.get('epoch')!r}")
    f = ok(r, s.tool("waystone_tasks", {"op": "finish", "board": "alpha", "id": t, "outcome": "failed",
                                       "reason": "over MCP"}), "alice's finish over MCP")
    r.eq(((f.get("task") or {}).get("state"), (f.get("task") or {}).get("reason")), ("failed", "over MCP"),
         "the task after the MCP finish")
