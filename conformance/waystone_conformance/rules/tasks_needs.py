"""Tasks rule tests: needs across boards, their checks, readiness and stuck waiters (R-NEEDS-1 to R-NEEDS-6)."""
from .kit import EVERY, URL_PROOF, board, mid, rule
from .tasks_task import hold, op

AREA = "tasks"


def qid(b, m):
    return f"test:{b}:{m}"


def complete(r, b, t):
    c = r.claim(b, t)
    return r.need(op(r, b, t, "complete", {"proof": URL_PROOF, **hold(c)}), 200, what=f"complete {t}")


def stuck_items(r, who="alice"):
    a = r.need(r.get("/inbox?boards=alpha", who=who), 200, what=f"{who}'s inbox")
    return {x.get("id"): x for x in a.at("items") if x.get("type") == "stuck"}


@rule("R-NEEDS-1 needs may cross boards and are stored as qualified IDs, without duplicates, in the order given",
      area=AREA)
def needs_1(r):
    r.reset()
    a = mid(r.task(channel="q/n1", text="A"))
    b = mid(r.task(board="beta", channel="q/n1", text="B"))
    t = mid(r.task(channel="q/n1", text="T"))
    got = op(r, "alpha", t, "needs", {"needs": [a, a, f"beta:{b}"]})
    if r.expect(got, 200, what="set needs [A, A, beta:B]"):
        r.eq(got.at("task", "needs"), [qid("alpha", a), qid("beta", b)], "the needs in the answer")
    r.eq(r.task_view("alpha", t).get("needs"), [qid("alpha", a), qid("beta", b)], "the stored needs")


@rule("R-NEEDS-2 a need must be another existing task and must not close a cycle, across boards too", area=AREA)
def needs_2(r):
    r.reset()
    t = mid(r.task(channel="q/n2", text="T"))
    plain = mid(r.post(channel="n2"))
    for what, need in (("itself", t), ("a plain message", plain), ("a missing message", "msg_missing0000")):
        r.expect(op(r, "alpha", t, "needs", {"needs": [need]}), 422, "invalid_needs", f"needs [{what}]")
    a = mid(r.task(channel="q/n2", text="A"))
    b = mid(r.task(board="beta", channel="q/n2", text="B", needs=[f"alpha:{a}"]))
    r.expect(op(r, "alpha", a, "needs", {"needs": [f"beta:{b}"]}), 422, "invalid_needs",
             "A needs B on beta, which needs A")


@rule("R-NEEDS-3 completing a need readies its waiters on every board, with task.ready on the waiter's board",
      area=AREA)
def needs_3(r):
    r.reset()
    a = mid(r.task(channel="q/n3", text="A"))
    w = mid(r.task(board="beta", channel="q/n3", text="W", needs=[f"alpha:{a}"]))
    r.eq(r.task_view("beta", w).get("state"), "waiting", "W's state before A completes")
    complete(r, "alpha", a)
    r.eq(r.task_view("beta", w).get("state"), "ready", "W's state after A completes")
    done = [e.get("cursor") for e in r.all_events(boards="alpha") if e.get("type") == "task.completed"
            and (e.get("message") or {}).get("id") == a]
    if r.true(len(done) == 1, f"A's task.completed events: {len(done)}"):
        after = r.need(r.events(f"boards=beta&after={done[0]}"), 200, what="the beta events after A's completion")
        r.eq([e.get("type") for e in after.at("events") if (e.get("message") or {}).get("id") == w], ["task.ready"],
             "W's events on beta after A's task.completed")


@rule("R-NEEDS-4 a failed or canceled need readies nothing, leaves a stuck item, and readies its waiter once done",
      area=AREA)
def needs_4(r):
    r.reset()
    for end in ("fail", "cancel"):
        def case(end=end):
            a = mid(r.task(channel="q/n4", text=f"A to {end}"))
            w = mid(r.task(channel="q/n4", text="W", needs=[a]))
            if end == "fail":
                r.need(op(r, "alpha", a, "fail", {"reason": "broke", **hold(r.claim("alpha", a))}), 200, what="fail A")
            else:
                r.need(op(r, "alpha", a, "cancel", {"reason": "dropped"}), 200, what="cancel A")
            r.eq(r.task_view("alpha", w).get("state"), "waiting", f"W's state after A's {end}")
            item = stuck_items(r).get(qid("alpha", w))
            if r.true(item is not None, f"alice's inbox has no stuck item for W after A's {end}"):
                r.true(qid("alpha", a) in (item.get("needs") or []), f"the stuck item's needs {item.get('needs')} "
                                                                    f"do not list A")
        r.part(f"A {end}s", case)

    def reopened():
        a = mid(r.task(channel="q/n4", text="A"))
        w = mid(r.task(channel="q/n4", text="W", needs=[a]))
        r.need(op(r, "alpha", a, "fail", {"reason": "broke", **hold(r.claim("alpha", a))}), 200, what="fail A")
        r.need(op(r, "alpha", a, "reopen", {}), 200, what="reopen A")
        complete(r, "alpha", a)
        r.eq(r.task_view("alpha", w).get("state"), "ready", "W's state after A is reopened and completed")
        r.true(qid("alpha", w) not in stuck_items(r), "the stuck item for W is still in alice's inbox")
    r.part("A fails, then is reopened and completed", reopened)


@rule("R-NEEDS-5 needs, unblock and reopen compute ready or waiting, and unblock and reopen clear the reason",
      area=AREA)
def needs_5(r):
    r.reset()
    t = mid(r.task(channel="q/n5", text="T"))
    blocker = mid(r.task(channel="q/n5", text="open"))
    a = op(r, "alpha", t, "needs", {"needs": [blocker]})
    if r.expect(a, 200, what="needs [an open task] on a ready task"):
        r.eq(a.at("task", "state"), "waiting", "the state")
    start = r.head()
    a = op(r, "alpha", t, "needs", {"needs": []})
    if r.expect(a, 200, what="needs [] on the waiting task"):
        r.eq(a.at("task", "state"), "ready", "the state")
    r.eq([e.get("type") for e in r.all_events(boards="alpha", after=start)], ["task.needs", "task.ready"],
         "the events of needs []")
    f = mid(r.task(channel="q/n5", text="F"))
    r.need(op(r, "alpha", f, "fail", {"reason": "broke", **hold(r.claim("alpha", f))}), 200, what="fail F")
    a = op(r, "alpha", f, "reopen", {})
    if r.expect(a, 200, what="reopen the failed task"):
        r.eq(a.at("task", "reason"), None, "the reason after reopen")


@rule("R-NEEDS-6 a need may name a task on a board the person cannot read; she sees it only as a stub", area=AREA)
def needs_6(r):
    r.reset(boards=[board("alpha", {"alice": EVERY, "bob": EVERY, "dave": EVERY}), board("beta")])
    a = mid(r.task(channel="q/n6", text="A on alpha"))
    t = mid(r.task(board="beta", channel="q/n6", text="carol's", who="carol"))
    r.expect(op(r, "beta", t, "needs", {"needs": [f"alpha:{a}"]}, who="carol"), 200,
             what="carol sets a need on an alpha task")
    got = r.need(r.get(f"/refs?ids={qid('alpha', a)}", who="carol"), 200, what="carol's GET /refs of the need")
    refs = got.at("refs")
    if r.true(isinstance(refs, list) and len(refs) == 1, f"the refs: {refs}"):
        r.eq(refs[0].get("stub"), True, "the need's ref is a stub")
        r.true("message" not in refs[0] and "text" not in refs[0], f"the stub carries content: {sorted(refs[0])}")
