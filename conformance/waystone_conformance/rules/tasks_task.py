"""Tasks rule tests: the task model, its operations and their events (R-TASK-1 to R-TASK-8, R-PREC-2)."""
from .core_prec import BODIES, ERRORS, build, status_of
from .kit import URL_PROOF, mid, rule

AREA = "tasks"
WRONG = {"epoch": 1, "token": "f" * 32}
# The cells of R-TASK-2 that succeed: operation -> {state before: state after}. ERRORS holds the others.
RESULTS = {
    "claim": {"ready": "claimed"},
    "renew": {"claimed": "claimed"}, "release": {"claimed": "ready"}, "complete": {"claimed": "completed"},
    "fail": {"claimed": "failed"}, "block": {"claimed": "blocked"},
    "unblock": {"blocked": "ready"}, "reopen": {"failed": "ready"},
    "cancel": {s: "canceled" for s in ("waiting", "ready", "claimed", "blocked", "failed")},
    "assign": {s: s for s in ("waiting", "ready", "claimed", "blocked")},
    "needs": {"waiting": "ready", "ready": "ready"},
}
STATES = ("waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled")
HOLDER = ("renew", "release", "complete", "fail", "block")


def op(r, board, t, name, body, who="alice", agent=None, check_request=True):
    return r.call("POST", f"/boards/{board}/tasks/{t}/{name}", who=who, agent=agent, body=body,
                  check_request=check_request)


def hold(claim):
    """The credentials of a claim answer."""
    return {"epoch": claim.at("epoch"), "token": claim.at("token")}


def types_after(r, start, board="alpha"):
    return [e.get("type") for e in r.all_events(boards=board, after=start)]


def state(r, t, board="alpha", who="alice"):
    return r.task_view(board, t, who=who).get("state")


@rule("R-TASK-1 a task's state is also its board.task label, after create, claim and complete", area=AREA)
def task_1(r):
    r.reset()
    made = r.task(channel="q/t1")
    t = mid(made)
    steps = [("create", made)]
    c = r.claim("alpha", t)
    steps.append(("claim", c))
    steps.append(("complete", r.need(op(r, "alpha", t, "complete", {"proof": URL_PROOF, **hold(c)}), 200,
                                     what="complete")))
    for what, a in steps:
        r.eq(a.at("message", "labels").get("board.task"), a.at("task", "state"), f"board.task after {what}")
        view = r.thread("alpha", t)
        r.eq(view.at("message", "labels").get("board.task"), view.at("task", "state"),
             f"board.task in the thread read after {what}")


@rule("R-TASK-2 every operation from every state follows the operations table (77 cells)", area=AREA)
def task_2(r):
    """Each cell builds its own task. The holder cells of a claimed task present the claim's credentials; the other
    holder cells present an earlier claim's (epoch 1, a wrong token)."""
    r.reset()
    for name in RESULTS:
        for before in STATES:
            def cell(name=name, before=before):
                body = dict(BODIES[name])
                if name in HOLDER and before == "claimed":
                    t = mid(r.task(channel="q/p6"))
                    body.update(hold(r.claim("alpha", t)))
                else:
                    t = build(r, before)
                if name in HOLDER and before != "claimed":
                    body = {k: v for k, v in body.items() if k not in ("epoch", "token")}
                    body.update(WRONG)
                a = op(r, "alpha", t, name, body, who="bob" if name == "claim" else "alice")
                if before in RESULTS[name]:
                    if r.expect(a, 200, what="the operation"):
                        r.eq(a.at("task", "state"), RESULTS[name][before], f"the state after {name}")
                else:
                    reason = ERRORS[name][before]
                    r.expect(a, status_of(r, reason), reason, "the operation")
            r.part(f"{name} on a {before} task", cell)


@rule("R-TASK-3 a task from a reply gets 422 invalid_needs, from a card 422 invalid_card; from a root, the label first",
      area=AREA)
def task_3(r):
    r.reset()
    root = mid(r.post(channel="t3"))
    reply = r.need(r.post_json(f"/boards/alpha/messages/{root}/replies", {"text": "a reply"}), 201, what="reply")
    r.expect(r.post_json("/boards/alpha/tasks", {"root": mid(reply)}), 422, "invalid_needs", "a task from a reply")
    card = r.need(r.post_json("/boards/alpha/cards", {"status": "in-progress", "asked": "a", "did": "d",
                                                     "channel": "t3"}), 201, what="a card")
    r.expect(r.post_json("/boards/alpha/tasks", {"root": mid(card)}), 422, "invalid_card", "a task from a card")
    start = r.head()
    r.need(r.post_json("/boards/alpha/tasks", {"root": root}), 201, what="a task from a plain root")
    r.eq(types_after(r, start), ["labels.changed", "task.created", "task.ready"], "the events of the create")


@rule("R-TASK-4 a create with claim: true on a waiting task gets 409 task_waiting and creates nothing", area=AREA)
def task_4(r):
    r.reset()
    need = mid(r.task(channel="q/t4-need"))
    a = r.task(channel="q/t4", needs=[need], claim=True, expect=None)
    r.expect(a, 409, "task_waiting", "a create with an open need and claim: true")
    r.eq(r.threads(channel="q/t4").at("threads"), [], "the threads of channel q/t4")


@rule("R-TASK-5 fail, block and cancel need a reason; block's kind is person or external", area=AREA)
def task_5(r):
    r.reset()
    t = mid(r.task(channel="q/t5"))
    c = r.claim("alpha", t)
    r.expect(op(r, "alpha", t, "fail", {"reason": "", **hold(c)}), 400, "usage", "fail with reason \"\"")
    r.expect(op(r, "alpha", t, "block", {"reason": "x", "kind": "other", **hold(c)}, check_request=False), 400,
             "usage", "block with kind other")
    r.eq(state(r, t), "claimed", "the state after the refusals")


@rule("R-TASK-6 complete writes a reply with the result text and one waystone-proof@1 block per item", area=AREA)
def task_6(r):
    r.reset()
    t = mid(r.task(channel="q/t6"))
    c = r.claim("alpha", t)
    r.need(op(r, "alpha", t, "complete", {"result": "done it", "proof": URL_PROOF, **hold(c)}), 200, what="complete")
    view = r.thread("alpha", t)
    result = view.at("task", "result")
    replies = [x for x in view.at("replies") if x.get("id") == result]
    if r.true(len(replies) == 1, f"task.result {result!r} is not one reply of the thread"):
        r.eq(replies[0].get("text"), "done it", "the result reply's text")
        r.eq([(b.get("schema"), b.get("version")) for b in replies[0].get("blocks") or []], [("waystone-proof", 1)],
             "the result reply's blocks")


@rule("R-TASK-7 GET /tasks filters by state as read: a lapsed claim counts as ready", area=AREA)
def task_7(r):
    r.reset()
    ts = [mid(r.task(channel="q/t7", text=f"task {n}")) for n in range(3)]
    r.claim("alpha", ts[0])

    def ready():
        a = r.need(r.get("/boards/alpha/tasks?channel=q/t7&state=ready"), 200, what="list the ready tasks")
        return sorted(x.get("message", {}).get("id") for x in a.at("tasks"))
    r.eq(ready(), sorted(ts[1:]), "the ready tasks with one claimed")
    r.advance(1800001)
    r.eq(ready(), sorted(ts), "the ready tasks after the lease lapsed")


@rule("R-TASK-8 each task operation emits exactly its events, in order", area=AREA)
def task_8(r):
    """Each case runs on tasks made before the head is read, so only the operation's own events follow the head."""
    r.reset()
    pre = {}

    def prepare():
        pre["root"] = mid(r.post(channel="q/t8"))
        pre["ready"] = mid(r.task(channel="q/t8"))
        pre["held"] = mid(r.task(channel="q/t8"))
        pre["hold"] = hold(r.claim("alpha", pre["held"]))
        pre["open"] = mid(r.task(channel="q/t8"))
        pre["need"] = mid(r.task(channel="q/t8"))
        pre["need_hold"] = hold(r.claim("alpha", pre["need"]))
        r.task(channel="q/t8", needs=[pre["need"]])
        for key, end in (("blocked", "block"), ("failed", "fail")):
            t = mid(r.task(channel="q/t8"))
            r.need(op(r, "alpha", t, end, {"reason": "x", **hold(r.claim("alpha", t))}), 200, what=end)
            pre[key] = t
        pre["waiting"] = mid(r.task(channel="q/t8", needs=[pre["open"]]))

    def task_op(key, name, body=None, creds=None, who="alice"):
        def go():
            r.need(op(r, "alpha", pre[key], name, {**(body or {}), **(pre[creds] if creds else {})}, who=who), 200,
                   what=name)
        return go

    cases = [
        ("create", ["task.created", "task.ready"], lambda: r.task(channel="q/t8")),
        ("create with an open need", ["task.created"], lambda: r.task(channel="q/t8", needs=[pre["open"]])),
        ("create from a root", ["labels.changed", "task.created", "task.ready"],
         lambda: r.need(r.post_json("/boards/alpha/tasks", {"root": pre["root"]}), 201, what="create from a root")),
        ("create with claim: true", ["task.created", "task.ready", "task.claimed"],
         lambda: r.task(channel="q/t8", claim=True)),
        ("claim", ["task.claimed"], lambda: r.claim("alpha", pre["ready"])),
        ("renew", ["task.renewed"], task_op("held", "renew", creds="hold")),
        ("release", ["task.released", "task.ready"], task_op("held", "release", creds="hold")),
        ("complete", ["message.posted", "task.completed"], task_op("held", "complete", {"proof": URL_PROOF}, "hold")),
        ("complete that readies a waiter", ["message.posted", "task.completed", "task.ready"],
         task_op("need", "complete", {"proof": URL_PROOF}, "need_hold")),
        ("fail", ["task.failed"], task_op("held", "fail", {"reason": "x"}, "hold")),
        ("block", ["task.blocked"], task_op("held", "block", {"reason": "x"}, "hold")),
        ("unblock", ["task.unblocked", "task.ready"], task_op("blocked", "unblock")),
        ("reopen", ["task.reopened", "task.ready"], task_op("failed", "reopen")),
        ("cancel", ["task.canceled"], task_op("ready", "cancel", {"reason": "x"})),
        ("assign", ["task.assigned"], task_op("ready", "assign", {"for": "bob"})),
        ("needs that readies", ["task.needs", "task.ready"], task_op("waiting", "needs", {"needs": []})),
        ("needs that leaves waiting", ["task.needs"],
         lambda: r.need(op(r, "alpha", pre["ready"], "needs", {"needs": [pre["open"]]}), 200, what="needs")),
        ("break", ["task.broken", "task.ready"], task_op("held", "break", {"reason": "x"}, who="dave")),
    ]
    for what, expected, fn in cases:
        def one(expected=expected, fn=fn):
            prepare()
            start = r.head()
            fn()
            r.eq(types_after(r, start), expected, "the event types after the operation")
        r.part(what, one)


@rule("R-PREC-2 a task operation checks its state errors before assignment, ownership and the proof", area=AREA)
def prec_2(r):
    r.reset()
    need = mid(r.task(channel="q/p2"))
    t = mid(r.task(channel="q/p2", needs=[need], **{"for": "carol"}))
    r.expect(r.claim("alpha", t, who="bob", expect=None), 409, "task_waiting",
             "bob claims a waiting task that is for carol")
    done = mid(r.task(channel="q/p2"))
    c = r.claim("alpha", done)
    r.need(op(r, "alpha", done, "complete", {"proof": URL_PROOF, **hold(c)}), 200, what="complete")
    r.expect(op(r, "alpha", done, "cancel", {"reason": "x"}, who="bob"), 409, "task_finished",
             "bob, a stranger, cancels a completed task")
    held = mid(r.task(channel="q/p2"))
    c = r.claim("alpha", held)
    r.expect(op(r, "alpha", held, "complete", {"proof": [], "epoch": c.at("epoch"), "token": "f" * 32}), 409,
             "claim_lost", "complete a held task with a wrong token and no proof")
