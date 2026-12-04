"""Shared-task rule tests, part 2: lazy reads, lapses, races, the state table, blind results, and the shared parts of
R-NEEDS-5, R-SNAP-4, R-SEARCH-3 and R-TEST-9; and what a 0.2.0 client sees (R-SHARE-3, 11, 12, 13, 15; D-73)."""
import urllib.parse

import json

from .cross_batch import op as batch_op, send
from .cross_link import link, qid
from .cross_search import search
from .kit import EVERY, URL_PROOF, board, mid, sha256
from .mcp_session import Mcp, ok
from .shared_kit import (BODIES, HIDDEN_KEYS, RESULT_KEYS, WRONG, act, by_of, create, cred, done, join, label_of, new,
                         refused, shared_rule, state, thread_events, types_of, view)
from .tasks_claim import claimers, outcome

REPLY_STUB = ["board", "id", "ref", "status", "stub"]


def ids_in(items, key="message"):
    return [((x.get(key) or {}).get("id")) for x in items or []]


def snapshot(r, b="alpha", who="alice"):
    """Every page of the board's snapshot, joined: (messages, tasks, links)."""
    msgs, tasks, links, after = [], [], [], None
    for _ in range(100):
        q = {"after": after} if after else {}
        a = r.need(r.get(f"/boards/{b}/snapshot" + (f"?{urllib.parse.urlencode(q)}" if q else ""), who=who), 200,
                   what=f"{who}'s snapshot of {b}")
        page = a.body or {}
        msgs += page.get("messages") or []
        tasks += page.get("tasks") or []
        links += page.get("links") or []
        if not page.get("more"):
            break
        after = page.get("next")
    return msgs, tasks, links


def snapshot_task(r, t, b="alpha", who="alice"):
    return next((x.get("task") for x in snapshot(r, b, who)[1] if x.get("ref") == qid(b, t)), None)


def has_snapshot(r):
    m = r.need(r.get("/meta", who=None), 200, what="GET /meta").body or {}
    return "board-snapshot" in (m.get("capabilities") or [])


@shared_rule("R-SHARE-3 a read shows a lapsed participation as ended and the state that recording it gives, on every "
             "surface, with no write; need checks use the stored state")
def share_3(r):
    r.reset()
    proof = {"proof": URL_PROOF}
    t = new(r, channel="q/s3", max=2)
    join(r, t, "bob", leaseMs=60000)
    # dave names his lease: a join without leaseMs takes the task's stored lease, which bob's set (R-LEASE-4).
    join(r, t, "dave", leaseMs=600000)
    v = view(r, t)
    r.eq((by_of(v.get("participants")), v.get("claim")), (["bob", "dave"], None), "the participants in join order")
    for p in v.get("participants") or []:
        r.true(set(p) <= {"by", "epoch", "until", "checkout"} and {"by", "epoch", "until"} <= set(p),
               f"a participant's keys: {sorted(p)}")
    single = r.thread("alpha", mid(r.task(channel="q/s3"))).at("task")
    r.true(not {"participation", "max", "completion", "blind", "participants", "results"} & set(single),
           f"a single task's view has shared keys: {sorted(single)}")
    lazy = {}
    for key, completion, blind, last in (("done", "all", False, "complete"), ("fail", "all", False, "fail"),
                                         ("blind", "all", True, "fail"), ("none", "all", False, None)):
        x = new(r, channel="q/s3", completion=completion, blind=blind)
        join(r, x, "bob", leaseMs=60000)
        if last:
            d = join(r, x, "dave")
            body = proof if last == "complete" else {"reason": f"dave's reason {key}"}
            lazy[key + "_answer"] = done(r, x, last, {**body, **cred(d)}, who="dave")
        lazy[key] = x
    reply = (lazy["done_answer"].at("task", "results") or [{}])[-1].get("result")
    s = mid(r.post(channel="q/s3-links"))
    for target in (t, lazy["done"]):
        link(r, "alpha", s, qid("alpha", target))
    r.advance(61000)
    head = r.head()
    want = {t: "ready", lazy["done"]: "completed", lazy["fail"]: "failed", lazy["blind"]: "failed",
            lazy["none"]: "ready"}

    def unmoved(surface):
        r.eq(r.head(), head, f"the head after {surface}")

    v = view(r, t)
    r.eq((by_of(v.get("participants")), v.get("state")), (["dave"], "ready"), "the view after bob's lapse")
    for x, s_ in want.items():
        th = r.thread("alpha", x).body or {}
        r.eq((th.get("task", {}).get("state"), (th.get("message", {}).get("labels") or {}).get("board.task")),
             (s_, s_), f"the state and label of {x}")
    r.eq(view(r, lazy["done"]).get("result"), reply, "the lazily completed task's result")
    r.eq(view(r, lazy["fail"]).get("reason"), "dave's reason fail", "the lazily failed task's reason")
    r.eq(view(r, lazy["blind"]).get("reason"), "every result failed", "the lazily failed blind task's reason")
    r.eq(view(r, lazy["none"]).get("result"), None, "the all task with no result in the round")
    unmoved("the thread reads")
    for s_ in ("ready", "claimed", "completed", "failed"):
        listed = ids_in(r.need(r.get(f"/boards/alpha/tasks?state={s_}"), 200, what=f"state={s_}").at("tasks"))
        r.eq(sorted(x for x in want if x in listed), sorted(x for x, w in want.items() if w == s_),
             f"the tasks of this test in state={s_}")
    unmoved("the task lists")
    counts = r.need(r.get("/boards/alpha/counts"), 200, what="the counts").at("tasks")
    states = {}
    for m in r.need(r.get("/boards/alpha/tasks?limit=500"), 200, what="every task").at("tasks"):
        states[m.get("task", {}).get("state")] = states.get(m.get("task", {}).get("state"), 0) + 1
    r.eq({k: v_ for k, v_ in counts.items() if v_}, states, "the counts against the task list")
    unmoved("the counts")
    refs = r.need(r.get(f"/refs?ids={qid('alpha', t)},{qid('alpha', lazy['done'])}"), 200, what="GET /refs").at("refs")
    r.eq([x.get("status") for x in refs or []], ["ready", "completed"], "the statuses of GET /refs")
    unmoved("GET /refs")
    targets = [x.get("target") or {} for x in (r.thread("alpha", s).body or {}).get("links") or []]
    r.eq([(x.get("status"), (x.get("task") or {}).get("state")) for x in targets],
         [("ready", "ready"), ("completed", "completed")], "the full link targets")
    r.eq(by_of((targets[0].get("task") or {}).get("participants")) if targets else None, ["dave"],
         "the participants in a full link target")
    unmoved("the link targets")
    if has_snapshot(r):
        msgs, tasks, links = snapshot(r)
        rec = next((x.get("task") for x in tasks if x.get("ref") == qid("alpha", t)), {}) or {}
        r.eq((rec.get("state"), by_of(rec.get("participants"))), ("ready", ["dave"]), "the snapshot task record")
        slim = [x.get("target", {}).get("status") for x in links if x.get("from", "").endswith(s)]
        r.eq(sorted(slim), ["completed", "ready"], "the slim snapshot targets")
        unmoved("the snapshot")
    mcp = Mcp(r)
    listed = ok(r, mcp.tool("waystone_tasks", {"op": "list", "board": "alpha", "channel": "q/s3"}), "waystone_tasks list")
    got = {(x.get("message") or {}).get("id"): (x.get("task") or {}).get("state") for x in listed.get("tasks") or []}
    r.eq({x: got.get(x) for x in want}, want, "the states in waystone_tasks list")
    unmoved("waystone_tasks list")
    brief = ok(r, mcp.tool("waystone_brief", {"board": "alpha"}), "waystone_brief")
    open_ids = [x.get("id") for x in brief.get("tasks") or []]
    for x in (lazy["done"], lazy["fail"], lazy["blind"]):
        r.true(qid("alpha", x) not in open_ids, f"waystone_brief lists the lazily finished task {x} as open")
    unmoved("waystone_brief")
    # Need checks use the stored state: a waiter on another board is created waiting, and readied by the record.
    w = mid(r.task(board="beta", channel="q/s3", needs=[qid("alpha", lazy["done"])]))
    r.eq(state(r, w, board="beta"), "waiting", "a task that needs the lazily completed task, before the record")
    start = r.head()
    r.post(channel="q/s3-write", who="carol")
    r.eq(state(r, w, board="beta"), "ready", "the waiter after a write records the lapse")
    ready = [e for e in r.all_events(boards="beta", after=start) if e.get("type") == "task.ready"
             and (e.get("message") or {}).get("id") == w]
    r.eq(len(ready), 1, "the waiter's task.ready in the recording step")

    def reason_surfaces():
        # A result's reason is in the thread read's task view and the snapshot's task record only; the task's own
        # reason is in every view.
        t = new(r, channel="q/s3-reason", completion="owner")
        f = done(r, t, "fail", {"reason": "no luck", **cred(join(r, t, "bob"))}, who="bob")

        def entries(v):
            return [(x.get("by"), x.get("outcome"), x.get("result"), x.get("reason", "(no key)"))
                    for x in (v or {}).get("results") or []]

        def by_id(items):
            return next((x.get("task") for x in items or [] if (x.get("message") or {}).get("id") == t), None)

        with_reason, without = [("bob", "failed", None, "no luck")], [("bob", "failed", None, "(no key)")]
        r.eq(entries(view(r, t)), with_reason, "the thread read's entry for bob")
        if has_snapshot(r):
            r.eq(entries(snapshot_task(r, t)), with_reason, "the snapshot task record's entry for bob")
        r.eq(entries(f.at("task")), without, "bob's fail result's entry")
        listed = r.need(r.get("/boards/alpha/tasks?channel=q/s3-reason"), 200, what="the task list").at("tasks")
        r.eq(entries(by_id(listed)), without, "the task list's entry for bob")
        refs = r.need(r.get(f"/refs?ids={qid('alpha', t)}"), 200, what="GET /refs").at("refs") or [{}]
        r.eq(entries(refs[0].get("task")), without, "GET /refs's entry for bob")
        fin = done(r, t, "finish", {"outcome": "failed", "reason": "done"})
        views = [("the finish result", fin.at("task")), ("the thread read", view(r, t)),
                 ("the task list", by_id(r.need(r.get("/boards/alpha/tasks?channel=q/s3-reason"), 200,
                                                what="the task list").at("tasks"))),
                 ("GET /refs", (r.need(r.get(f"/refs?ids={qid('alpha', t)}"), 200, what="GET /refs").at("refs")
                                or [{}])[0].get("task"))]
        if has_snapshot(r):
            views.append(("the snapshot task record", snapshot_task(r, t)))
        for what, v in views:
            r.eq(((v or {}).get("state"), (v or {}).get("reason")), ("failed", "done"), f"{what}: the task's reason")

    r.part("where a result's reason shows", reason_surfaces)


@shared_rule("R-SHARE-11 the next write records each participation's lapse once, as the participant, before its own "
             "events; a lapse that finishes an all task does all a result would")
def share_11(r):
    r.reset(boards=[board("alpha", {"alice": EVERY, "bob": EVERY, "dave": EVERY, "carol": ["read"]}),
                    board("beta", {"alice": EVERY, "bob": EVERY, "dave": EVERY})])
    t = new(r, channel="q/s11", max=2)
    b = join(r, t, "bob", leaseMs=60000)
    d = join(r, t, "dave", leaseMs=600000)
    r.advance(61000)
    start = r.head()
    r.post(channel="other", who="alice")
    evs = r.all_events(after=start)
    types = types_of(evs)
    exp = next((e for e in evs if e.get("type") == "task.expired"), {})
    r.eq((exp.get("actor"), (exp.get("payload") or {}).get("by"), (exp.get("payload") or {}).get("epoch")),
         ("bob", "bob", 1), "task.expired's actor, by and epoch")
    r.eq(types, ["task.expired", "task.ready", "message.posted"], "the events of the post")
    refused(r, act(r, t, "renew", cred(b), who="bob"), "claim_lost", "bob renews after his lapse")
    done(r, t, "renew", cred(d), who="dave")

    def ready_task():
        x = new(r, channel="q/s11", max=3)
        join(r, x, "bob", leaseMs=60000)
        r.advance(61000)
        start = r.head()
        r.post(channel="other", who="alice")
        r.eq(types_of(r.all_events(after=start)), ["task.expired", "message.posted"],
             "a lapse on a ready task, recorded by the next write")
    r.part("a lapse on a ready shared task", ready_task)

    def two_lapses():
        x = new(r, channel="q/s11", completion="all")
        join(r, x, "bob", leaseMs=60000)
        join(r, x, "dave", leaseMs=61000)
        e = join(r, x, "alice", leaseMs=3600000)
        done(r, x, "complete", {"proof": URL_PROOF, **cred(e)})
        r.advance(62000)
        start = r.head()
        r.post(channel="other", who="alice")
        evs = [e for e in r.all_events(after=start) if (e.get("message") or {}).get("id") == x]
        r.eq([(e.get("type"), e.get("actor")) for e in evs],
             [("task.expired", "bob"), ("task.expired", "dave"), ("task.completed", "dave")],
             "two lapses in one step under all, in until order")
    r.part("two lapses under all", two_lapses)

    def finishing_lapse():
        r.call("PUT", "/test/clock", who="control", body={"now": None})
        x = new(r, channel="q/s11", completion="all")
        w = mid(r.task(board="beta", channel="q/s11", needs=[qid("alpha", x)]))
        bb = join(r, x, "bob", leaseMs=1000)
        dd = join(r, x, "dave", leaseMs=3600000)
        done(r, x, "complete", {"proof": URL_PROOF, **cred(dd)}, who="dave")
        start = r.head()
        a = r.events(f"boards=alpha&after={start}&wait=5000", who="carol", timeout=15)
        seen = types_of(a.at("events"))
        r.true("task.expired" in seen, f"carol's waiting pull on alpha: {seen}")
        evs = r.all_events(boards="alpha,beta", after=start)
        mine = [(e.get("type"), e.get("actor") if e.get("type") != "task.ready" else None) for e in evs
                if (e.get("message") or {}).get("id") in (x, w)]
        r.eq(mine, [("task.expired", "bob"), ("task.completed", "bob"), ("task.ready", None)],
             "the lapse that finishes the all task: expired, completed, and the waiter's ready on beta")
        r.true(all(e.get("board") == "alpha" for e in a.at("events")), "carol's pull shows only alpha's events")
        r.eq(state(r, w, board="beta"), "ready", "the waiter on beta")
        del bb
    r.part("a lapse that finishes an all task, recorded by carol's waiting pull", finishing_lapse)


@shared_rule("R-SHARE-11 16 writes at once after a participation's lapse record one task.expired", race=True)
def share_11_race(r):
    r.reset()
    for n in range(10):
        def once():
            t = new(r, channel="q/s11r", text=f"lapse race {n}")
            join(r, t, "bob", leaseMs=1000)
            join(r, t, "dave", leaseMs=600000)
            r.advance(2000)
            start = r.head()
            got = r.at_once(16, lambda k: r.post(channel=f"race{k}", who="alice", expect=None))
            r.true(all(getattr(a, "status", None) == 201 for a in got), f"the 16 posts: {[outcome(a) for a in got]}")
            r.eq(sum(e.get("type") == "task.expired" for e in thread_events(r, start, t)), 1, "task.expired events")
        r.part(f"round {n + 1}", once)


@shared_rule("R-SHARE-12 R-TEST-9 concurrent joins never pass max, and exactly one result completes the task "
             "(after the probes)", race=True)
def share_12(r):
    r.reset()
    who = claimers(16)
    for n in range(10):
        def joins():
            t = new(r, channel="q/s12", text=f"join race {n}", max=3)
            start = r.head()
            got = r.at_once(16, lambda k: join(r, t, who[k][0], agent=who[k][1], expect=None))
            won = [a for a in got if getattr(a, "status", None) == 200]
            full = [a for a in got if getattr(a, "status", None) == 409 and a.reason == "task_full"]
            r.true(len(won) == 3 and len(full) == 13, f"{len(won)} 200 and {len(full)} task_full: "
                                                      f"{[outcome(a) for a in got]}")
            r.eq(len({a.at("epoch") for a in won}), len(won), "distinct epochs of the winners")
            changed = [e for e in thread_events(r, start, t) if e.get("type") == "labels.changed"]
            r.eq([(e.get("payload") or {}).get("set") for e in changed], [{"board.task": "claimed"}],
                 "the labels.changed events")
        r.part(f"joins, round {n + 1}", joins)

        def results(completion, winners):
            t = new(r, channel="q/s12", text=f"result race {n}", completion=completion)
            creds = [(p, a, cred(join(r, t, p, agent=a))) for p, a in who]
            start = r.head()
            got = r.at_once(16, lambda k: act(r, t, "complete", {"proof": URL_PROOF, **creds[k][2]},
                                               who=creds[k][0], agent=creds[k][1]))
            won = [a for a in got if getattr(a, "status", None) == 200]
            late = [a for a in got if getattr(a, "status", None) == 409 and a.reason == "task_finished"]
            r.true(len(won) == winners and len(late) == 16 - winners,
                   f"{completion}: {len(won)} 200 and {len(late)} task_finished: {[outcome(a) for a in got]}")
            r.eq(sum(a.at("task", "state") == "completed" for a in won), 1, f"{completion}: answers whose task is "
                                                                            "completed")
            evs = thread_events(r, start, t)
            r.eq(sum(e.get("type") == "task.completed" for e in evs), 1, f"{completion}: task.completed events")
            r.eq(sum(e.get("type") == "message.posted" for e in evs), winners, f"{completion}: replies")
        r.part(f"any, round {n + 1}", lambda: results("any", 1))
        r.part(f"quorum:3, round {n + 1}", lambda: results("quorum:3", 3))
    r.part("no max: 16 joins", lambda: r.eq(
        sum(getattr(a, "status", None) == 200 for a in r.at_once(
            16, lambda k, t=new(r, channel="q/s12"): join(r, t, who[k][0], agent=who[k][1], expect=None))),
        16, "joins of a task with no max"))


# The R-SHARE-13 table. Cells that succeed: operation -> {state before: state after}, under owner. ERRORS has the rest.
F = "task_finished"
STATES = ("waiting", "ready", "claimed", "completed", "failed", "canceled")
RESULTS = {
    "join": {"ready": "claimed"}, "claim": {"ready": "claimed"},
    "renew": {"ready": "ready", "claimed": "claimed"}, "release": {"ready": "ready", "claimed": "ready"},
    "complete": {"ready": "ready", "claimed": "ready"}, "fail": {"ready": "ready", "claimed": "ready"},
    "reopen": {"failed": "ready"},
    "cancel": {"waiting": "canceled", "ready": "canceled", "claimed": "canceled", "failed": "canceled"},
    "assign": {"waiting": "waiting", "ready": "ready", "claimed": "claimed"},
    "needs": {"waiting": "ready", "ready": "ready"},
    "break": {"ready": "ready", "claimed": "ready"},
    "finish": {"waiting": "failed", "ready": "failed", "claimed": "failed"},
}
ERRORS = {
    "join": {"waiting": "task_waiting", "claimed": "task_full", "completed": F, "failed": F, "canceled": F},
    "claim": {"waiting": "task_waiting", "claimed": "task_claimed", "completed": F, "failed": F, "canceled": F},
    **{o: {"waiting": "claim_lost", "completed": F, "failed": F, "canceled": F}
       for o in ("renew", "release", "complete", "fail")},
    "block": {"waiting": "claim_lost", "ready": "task_state", "claimed": "task_state", "completed": F, "failed": F,
              "canceled": F},
    "unblock": {"waiting": "task_state", "ready": "task_state", "claimed": "task_state", "completed": F, "failed": F,
                "canceled": F},
    "reopen": {"waiting": "task_state", "ready": "task_state", "claimed": "task_state", "completed": F, "canceled": F},
    "cancel": {"completed": F, "canceled": F},
    "assign": {"completed": F, "failed": F, "canceled": F},
    "needs": {"claimed": "task_state", "completed": F, "failed": F, "canceled": F},
    "break": {"waiting": "task_state", "completed": F, "failed": F, "canceled": F},
    "finish": {"completed": F, "failed": F, "canceled": F},
}
# † cells again under any and all: (operation, state) -> {completion: state after}.
DAGGER = {
    ("release", "ready"): {"any": "ready", "all": "ready"},
    ("release", "claimed"): {"any": "ready", "all": "ready"},
    ("complete", "ready"): {"any": "completed", "all": "completed"},
    ("complete", "claimed"): {"any": "completed", "all": "claimed"},
    ("fail", "ready"): {"any": "ready", "all": "failed"},
    ("fail", "claimed"): {"any": "ready", "all": "claimed"},
    ("break", "ready"): {"any": "ready", "all": "ready"},
    ("break", "claimed"): {"any": "ready", "all": "ready"},
}


def build(r, before, completion="owner", parts=1):
    """A max:2 shared task of alice's in `before`, and the credentials of bob's participation when it has one. ready
    has `parts` participants (bob); claimed has bob and carol; completed and failed went through bob's result."""
    if before == "waiting":
        need = mid(r.task(channel="q/g", text="an open need"))
        return new(r, channel="q/g", max=2, completion=completion, needs=[need]), None
    if before in ("completed", "failed"):
        t = new(r, channel="q/g", max=2, completion="any" if before == "completed" else "all")
        c = join(r, t, "bob")
        body = {"proof": URL_PROOF} if before == "completed" else {"reason": "x"}
        done(r, t, "complete" if before == "completed" else "fail", {**body, **cred(c)}, who="bob")
        return t, cred(c)
    t = new(r, channel="q/g", max=2, completion=completion)
    if before == "canceled":
        done(r, t, "cancel", {"reason": "x"})
        return t, None
    c = join(r, t, "bob") if parts or before == "claimed" else None
    if before == "claimed":
        join(r, t, "carol")
    return t, cred(c) if c else None


def cell(r, name, before, completion="owner"):
    """One cell: (the answer, the expected state or reason)."""
    t, c = build(r, before, completion, parts=0 if name in ("join", "claim", "needs") else 1)
    body = dict(BODIES[name])
    who = "alice"
    if name in ("renew", "release", "complete", "fail", "block"):
        body.update(c or WRONG)
        who = "bob"
    elif name == "break":
        body["epoch"] = c["epoch"] if c else 1
        who = "dave"
    elif name in ("join", "claim"):
        who = "dave"
        if before == "ready":
            join(r, t, "bob")
    a = act(r, t, name, body, who=who)
    return a


def judge(r, a, name, before, expected):
    if expected in STATES or expected in ("ready", "claimed"):
        if r.expect(a, 200, what="the operation"):
            r.eq(a.at("task", "state"), expected, f"the state after {name}")
    else:
        refused(r, a, expected, "the operation")


@shared_rule("R-SHARE-13 every operation from every state of a shared task follows its table (84 cells)")
def share_13(r):
    r.reset()
    n = 0
    for name in RESULTS.keys() | ERRORS.keys():
        for before in STATES:
            expected = RESULTS.get(name, {}).get(before) or ERRORS.get(name, {}).get(before)
            if expected is None:
                r.fail(f"suite bug: no cell for {name} on {before}")
                continue
            n += 1

            def one(name=name, before=before, expected=expected):
                judge(r, cell(r, name, before), name, before, expected)
            r.part(f"{name} on a {before} task", one)
    for (name, before), by in DAGGER.items():
        for completion, expected in by.items():
            def again(name=name, before=before, completion=completion, expected=expected):
                judge(r, cell(r, name, before, completion), name, before, expected)
            r.part(f"{name} on a {before} task under {completion}", again)
    r.detail = f"{n} cells, {sum(len(v) for v in DAGGER.values())} again under any and all"
    r.true(n == 84, f"{n} cells, not 84")

    def extras():
        t = new(r, channel="q/g", completion="all")
        b = join(r, t, "bob")
        refused(r, act(r, t, "needs", {"needs": [mid(r.task(channel="q/g"))]}), "task_state",
                "needs on a ready task with an active participation")
        refused(r, act(r, t, "break", {"reason": "x"}, who="dave"), "task_state", "break without epoch")
        refused(r, act(r, t, "break", {"reason": "x", "epoch": 9}, who="dave"), "task_state",
                "break with an epoch that names no participation")
        start = r.head()
        done(r, t, "break", {"reason": "x", "epoch": b.at("epoch")}, who="dave")
        brk = [e for e in r.all_events(after=start) if e.get("type") == "task.broken"]
        r.eq([e.get("payload") for e in brk], [{"by": "bob", "epoch": 1, "reason": "x"}], "task.broken's payload")
        refused(r, act(r, t, "renew", cred(b), who="bob"), "claim_lost", "bob renews after the break")
        refused(r, act(r, t, "renew", {}, who="bob"), "claim_lost", "bob renews with his record after the break")
        x, y = join(r, t, "bob"), join(r, t, "dave")
        done(r, t, "fail", {"reason": "a", **cred(x)}, who="bob")
        done(r, t, "fail", {"reason": "b", **cred(y)}, who="dave")
        a = done(r, t, "reopen")
        r.eq((a.at("task", "state"), a.at("task", "participants"), a.at("task", "results"), a.at("task", "result"),
              a.at("task", "reason")), ("ready", [], [], None, None), "after the reopen")
        kept = new(r, channel="q/g", completion="owner")
        done(r, kept, "complete", {"proof": URL_PROOF, **cred(join(r, kept, "bob"))}, who="bob")
        done(r, kept, "finish", {"outcome": "failed", "reason": "x"})
        replies = [m.get("id") for m in (r.thread("alpha", kept).body or {}).get("replies") or []]
        done(r, kept, "reopen")
        r.eq([m.get("id") for m in (r.thread("alpha", kept).body or {}).get("replies") or []], replies,
             "the result replies after a reopen")
        r.eq(len(replies), 1, "the result replies before the reopen")
        join(r, t, "bob")
        o = new(r, channel="q/g", completion="owner")
        oc = join(r, o, "bob")
        done(r, o, "assign", {"for": "carol"})
        r.eq(by_of(view(r, o).get("participants")), ["bob"], "assign ends no participation")
        refused(r, r.call("POST", f"/boards/alpha/messages/{o}/move", body={"to": "beta"}), "task_claimed",
                "a move of a ready shared task with a participant")
        done(r, o, "release", cred(oc), who="bob")
        r.need(r.call("POST", f"/boards/alpha/messages/{o}/move", body={"to": "beta"}), 200,
               what="a move with no participant")
    r.part("needs, break, reopen, assign and move", extras)

    def hard():
        need = mid(r.task(channel="q/g", text="open"))
        t = new(r, channel="q/g", completion="owner")
        done(r, t, "needs", {"needs": [need]})
        done(r, t, "finish", {"outcome": "failed", "reason": "x"})
        r.eq(done(r, t, "reopen").at("task", "state"), "waiting", "reopen with an open need")
        u = new(r, channel="q/g", completion="owner")
        done(r, u, "complete", {"proof": URL_PROOF, **cred(join(r, u, "bob"))}, who="bob")
        done(r, u, "needs", {"needs": [need]})
        r.eq(state(r, u), "waiting", "the task with a result, after needs")
        r.eq(done(r, u, "finish", {"outcome": "completed"}).at("task", "state"), "completed",
             "finish completed from waiting")
    r.part("reopen to waiting, and finish completed from waiting", hard)
    # D-73: no 0.2.0 endpoint answers a shared task with task_full or task_not_shared.
    leaked = [label for label, raw in r.log if not label.endswith(("/join", "/finish"))
              and (b"task_full" in raw or b"task_not_shared" in raw)]
    r.eq(leaked, [], "0.2.0 endpoints that answered task_full or task_not_shared")


@shared_rule("R-NEEDS-5 shared: reopen of a shared task computes waiting from its needs, and needs readies a waiting "
             "shared task")
def needs_5_shared(r):
    r.reset()
    need = mid(r.task(channel="q/n5", text="open"))
    t = new(r, channel="q/n5", completion="owner")
    r.eq(done(r, t, "needs", {"needs": [need]}).at("task", "state"), "waiting", "needs [open] on a ready shared task")
    r.eq(done(r, t, "needs", {"needs": []}).at("task", "state"), "ready", "needs [] on the waiting shared task")
    done(r, t, "needs", {"needs": [need]})
    a = done(r, t, "finish", {"outcome": "failed", "reason": "broke"})
    r.eq(a.at("task", "reason"), "broke", "the reason after finish failed")
    b = done(r, t, "reopen")
    r.eq((b.at("task", "state"), b.at("task", "reason")), ("waiting", None), "the reopened shared task")


def blind_setup(r):
    """alice's blind task, bob's completed result with a file proof, dave (manage, hidden) joined. The reply carries a
    word nobody else wrote."""
    r.reset(boards=[board("alpha", {"alice": EVERY, "bob": EVERY, "dave": EVERY, "carol": ["read", "write", "claim"]}),
                    board("beta")])
    data = b"bob's blind proof, nobody else's"
    sha = sha256(data)
    file_id = r.upload(data, who="bob").at("id")
    t = new(r, channel="q/s15", completion="owner", blind=True)
    b = join(r, t, "bob", agent="claude")
    a = done(r, t, "complete", {"proof": [{"kind": "file", "fileId": file_id}], "result": "quokka-blind-word",
                                **cred(b)}, who="bob", agent="claude")
    reply = (a.at("task", "results") or [{}])[-1].get("result")
    return t, reply, sha, file_id


@shared_rule("R-SHARE-15 a blind result is shown only to the owner's and the author's persons; to others it is hidden "
             "on every surface, for as long as the reply exists")
def share_15(r):
    t, reply, sha, file_id = blind_setup(r)
    dave_join = join(r, t, "dave")
    s = mid(r.post(channel="q/s15-links"))
    link(r, "alpha", s, qid("alpha", t))
    to_reply = mid(r.post(channel="q/s15-links", text="links to the reply"))
    link(r, "alpha", to_reply, qid("alpha", reply))
    start = r.head()
    # Later events on the reply: an edit by bob, and a reaction and a label by alice.
    r.need(r.call("PATCH", f"/boards/alpha/messages/{reply}", who="bob", agent="claude",
                  body={"text": "quokka-blind-word, edited"}), 200, what="bob edits the reply")
    r.need(r.post_json(f"/boards/alpha/messages/{reply}/reactions", {"emoji": "+1"}), 200, what="alice reacts")
    r.need(r.post_json(f"/boards/alpha/messages/{reply}/labels", {"set": {"k": "v"}}), 200, what="alice labels")
    # A reply cannot be a link source (R-LINK-1), so no link.added comes from it.

    def hidden_entry(v, who):
        res = (v or {}).get("results") or []
        r.eq([sorted(x) for x in res], [sorted(HIDDEN_KEYS)], f"{who}: the keys of bob's result")
        r.eq([x.get("hidden") for x in res], [True], f"{who}: hidden")

    def full_entry(v, who):
        res = (v or {}).get("results") or []
        r.eq([(sorted(x), x.get("result")) for x in res], [(RESULT_KEYS, reply)], f"{who}: bob's result")

    # (1) the task view, everywhere.
    hidden_entry(view(r, t, who="dave"), "dave's thread read")
    hidden_entry(dave_join.at("task"), "dave's join result")
    for who, agent in (("alice", None), ("alice", "claude"), ("bob", "claude"), ("bob", None)):
        full_entry(view(r, t, who=who, agent=agent), f"{who}/{agent}'s thread read")
    dl = r.need(r.get("/boards/alpha/tasks?channel=q/s15", who="dave"), 200, what="dave's task list").at("tasks")
    hidden_entry(next((x.get("task") for x in dl if (x.get("message") or {}).get("id") == t), {}), "dave's task list")
    lk = (r.thread("alpha", s, who="dave").body or {}).get("links") or []
    hidden_entry(((lk[0].get("target") or {}).get("task")) if lk else {}, "a full link target in dave's thread read")
    for who in ("alice", "bob"):
        al = (r.thread("alpha", s, who=who).body or {}).get("links") or []
        res = ((((al[0].get("target") or {}).get("task")) if al else {}) or {}).get("results") or []
        r.eq([(x.get("hidden"), x.get("outcome"), x.get("result")) for x in res], [(None, "completed", reply)],
             f"a full link target in {who}'s thread read: bob's result")
    ll = r.need(r.get(f"/boards/alpha/messages/{s}/links", who="dave"), 200, what="dave's link list").at("links")
    hidden_entry(((ll[0].get("target") or {}).get("task")) if ll else {}, "dave's link list")
    refs = r.need(r.get(f"/refs?ids={qid('alpha', t)}", who="dave"), 200, what="dave's /refs").at("refs") or [{}]
    hidden_entry(refs[0].get("task"), "dave's GET /refs of the task")
    bl = r.need(r.get(f"/boards/alpha/messages/{t}/backlinks", who="dave"), 200,
                what="dave's backlinks").at("backlinks") or [{}]
    hidden_entry((((bl[0].get("link") or {}).get("target") or {}).get("task")), "dave's backlinks of the task")
    again = r.call("POST", "/boards/alpha/tasks", who="dave", body={"root": t, "participation": "shared"})
    if r.true(again.status in (200, 201), f"dave's create from the task's root: {again.what()}"):
        hidden_entry(again.at("task"), "dave's create from the task's root (R-IDEM-8)")
    renewed = send(r, [batch_op("task.renew", "s15:r", {**cred(dave_join)}, target=t)], who="dave")
    res = (renewed.at("results") or [{}])[0]
    hidden_entry(((res.get("result") or {}).get("task")), "dave's /batch renew result")
    mcp = Mcp(r, who="dave")
    listed = ok(r, mcp.tool("waystone_tasks", {"op": "list", "board": "alpha", "channel": "q/s15"}), "dave's list")
    hidden_entry(next((x.get("task") for x in listed.get("tasks") or [] if (x.get("message") or {}).get("id") == t),
                      {}), "dave's waystone_tasks list")
    brief = ok(r, mcp.tool("waystone_brief", {"board": "alpha"}), "dave's waystone_brief")
    r.true(reply not in json.dumps(brief), "dave's waystone_brief names the hidden reply")
    # (2) the thread and the channel.
    th = r.thread("alpha", t, who="dave").body or {}
    r.eq([m.get("id") for m in th.get("replies") or []], [], "dave's thread read: the replies")
    page = r.need(r.get("/boards/alpha/threads?channel=q/s15", who="dave"), 200, what="dave's channel page")
    row = next((x for x in page.at("threads") or [] if (x.get("message") or x).get("id") == t), {})
    r.eq((row.get("replyCount"), row.get("lastReplyAt")), (0, None), "dave's replyCount and lastReplyAt")
    count = {who: {c.get("channel"): c.get("count") for c in r.need(r.get("/boards/alpha/channels", who=who), 200,
                                                                         what=f"{who}'s channels").at("channels")}
             for who in ("alice", "dave")}
    r.eq(count["dave"].get("q/s15"), count["alice"].get("q/s15", 0) - 1, "dave's channel count against alice's")
    # (3) every request that names the reply.
    for what, method, path, body in (
            ("read", "GET", f"/boards/alpha/messages/{reply}", None),
            ("reply", "POST", f"/boards/alpha/messages/{reply}/replies", {"text": "x"}),
            ("react", "POST", f"/boards/alpha/messages/{reply}/reactions", {"emoji": "+1"}),
            ("label", "POST", f"/boards/alpha/messages/{reply}/labels", {"set": {"a": "b"}}),
            ("edit", "PATCH", f"/boards/alpha/messages/{reply}", {"text": "x"}),
            ("delete", "DELETE", f"/boards/alpha/messages/{reply}", None),
            ("move", "POST", f"/boards/alpha/messages/{reply}/move", {"to": "beta"}),
            ("resolve", "POST", f"/boards/alpha/messages/{reply}/resolve", {"answer": "x"}),
            ("links", "GET", f"/boards/alpha/messages/{reply}/links", None),
            ("link add", "POST", f"/boards/alpha/messages/{s}/links", {"to": qid("alpha", reply)})):
        kw = {"body": body} if body is not None else {}
        r.expect(r.call(method, path, who="dave", check_request=False, **kw), 404, "message_not_found",
                 f"dave's {what} of the reply")
    b = send(r, [batch_op("message.react", "s15:b", {"emoji": "+1"}, target=reply)], who="dave")
    r.eq([(x.get("status"), (x.get("error") or {}).get("reason")) for x in b.at("results") or []],
         [(404, "message_not_found")], "dave's /batch react on the reply")
    err, text = mcp.tool("waystone_read", {"id": qid("alpha", reply)})
    r.true(err and str(text).startswith("message_not_found"), f"dave's waystone_read of the reply: {str(text)[:100]!r}")
    # (4) and (6) the events.
    def stubbed(evs, who):
        on_reply = [e for e in evs if (e.get("stub") or {}).get("id") == reply or
                    (e.get("message") or {}).get("id") == reply]
        r.true(len(on_reply) >= 4, f"{who}: {len(on_reply)} events on the reply")
        for e in on_reply:
            st = e.get("stub") or {}
            r.true("message" not in e and e.get("payload") == {} and sorted(st) == REPLY_STUB
                   and st.get("status") == "message" and st.get("stub") is True and st.get("id") == reply,
                   f"{who}: a {e.get('type')} event on the reply is not a message stub: {str(e)[:160]}")
    stubbed(r.all_events(after=None, who="dave"), "dave's boards= pull")
    stubbed(r.need(r.get(f"/events?ids={qid('alpha', t)}", who="dave"), 200,
                   what="dave's ids= pull").at("events"), "dave's ids= pull")
    ev = ok(r, mcp.tool("waystone_events", {"boards": ["alpha"]}), "dave's waystone_events")
    stubbed(ev.get("events") or [], "dave's waystone_events")
    for who in ("alice", "bob", "dave"):
        res_ev = [e for e in r.all_events(after=None, who=who) if e.get("type") == "task.result"]
        r.eq([sorted(e.get("payload") or {}) for e in res_ev], [["by", "epoch"]], f"{who}: task.result's payload")
    # (5) refs and link targets that name the reply.
    rr = r.need(r.get(f"/refs?ids={qid('alpha', reply)}", who="dave"), 200, what="dave's /refs of the reply")
    r.eq([sorted(x) for x in rr.at("refs") or []], [REPLY_STUB], "dave's /refs of the reply")
    tg = [x.get("target") or {} for x in (r.thread("alpha", to_reply, who="dave").body or {}).get("links") or []]
    r.eq([(sorted(x), x.get("status")) for x in tg], [(REPLY_STUB, "message")], "a link target that names the reply")
    # (7) the file.
    r.expect(r.get(f"/files/{sha}", who="dave"), 404, "route_not_found", "dave's GET of the file")
    r.eq(r.call("HEAD", f"/files/{sha}", who="dave").status, 404, "dave's HEAD of the file")
    r.expect(act(r, t, "complete", {"proof": [{"kind": "file", "fileId": file_id}], **cred(dave_join)},
                 who="dave"), 422, "proof_missing_file", "dave completes with the file as proof")
    r.expect(act(r, t, "complete", {"proof": [{"kind": "command", "command": "make test", "exitCode": 0,
                                               "outputFileId": file_id}], **cred(dave_join)}, who="dave"),
             422, "proof_missing_file", "dave completes with the file as a command's outputFileId")
    r.expect(r.post(channel="q/s15-links", who="dave", attachments=[{"id": file_id}], expect=None), 422,
             "proof_missing_file", "dave attaches the file")
    for who in ("alice", "bob"):
        r.expect(r.get(f"/files/{sha}", who=who), 200, what=f"{who}'s GET of the file")
    # (8) search.
    for q in ({"q": "quokka"}, {"q": "quokka", "wide": "true"}):
        hits = search(r, who="dave", **q).body.get("hits") or []
        r.eq([h for h in hits if reply in str(h)], [], f"dave's search {q}")
    r.true(reply in str(search(r, who="alice", q="quokka").body), "alice finds the reply")
    # (9) history.
    hist = r.need(r.get(f"/boards/alpha/tasks/{t}/history", who="dave"), 200, what="dave's history").at("events")
    r.true(not any((e.get("message") or {}).get("id") == reply for e in hist), "dave's history shows the reply")
    # (10) the snapshot.
    if has_snapshot(r):
        msgs, tasks, links = snapshot(r, who="dave")
        r.true(reply not in [m.get("id") for m in msgs], "dave's snapshot lists the reply")
        hidden_entry(next((x.get("task") for x in tasks if x.get("ref") == qid("alpha", t)), {}), "dave's snapshot")
        r.eq([x for x in links if str(x.get("from", "")).endswith(reply)], [], "the reply's own links in dave's "
                                                                              "snapshot")
        st = [x.get("target") for x in links if str(x.get("from", "")).endswith(to_reply)]
        r.eq([sorted(x or {}) for x in st], [REPLY_STUB], "a slim target that names the reply")
    hidden_entry(done(r, t, "release", cred(dave_join), who="dave").at("task"), "dave's release result")
    # Hiding lasts: finish, reopen, a new round, and a move. A reopen empties the results (R-SHARE-13).
    done(r, t, "finish", {"outcome": "failed", "reason": "x"})
    done(r, t, "reopen")
    join(r, t, "carol")
    r.expect(r.get(f"/boards/alpha/messages/{reply}", who="dave"), 404, "message_not_found",
             "dave's read of the reply after a reopen")
    r.eq((r.thread("alpha", t, who="dave").body or {}).get("replies"), [], "dave's thread after a reopen")
    done(r, t, "release", {}, who="carol")
    mine = join(r, t, "dave")
    r.eq(mine.at("task").get("results"), [], "dave's join result in the new round: no result")
    done(r, t, "release", cred(mine), who="dave")
    r.need(r.call("POST", f"/boards/alpha/messages/{t}/move", body={"to": "beta"}), 200, what="move to beta")
    r.expect(r.get(f"/boards/beta/messages/{reply}", who="dave"), 404, "message_not_found",
             "dave's read of the reply after the move")
    r.eq((r.thread("beta", t, who="dave").body or {}).get("replies"), [], "dave's thread after the move")
    for who in ("alice", "bob"):
        r.expect(r.get(f"/boards/beta/messages/{reply}", who=who), 200, what=f"{who}'s read of the reply after it all")
    done(r, t, "cancel", {"reason": "x"}, board="beta")
    r.expect(r.get(f"/boards/beta/messages/{reply}", who="dave"), 404, "message_not_found",
             "dave's read of the reply after the cancel")
    start = r.head(who="dave")
    r.need(r.call("DELETE", f"/boards/beta/messages/{reply}", who="bob", agent="claude"), 200, what="bob deletes it")
    deleted = [e for e in r.all_events(boards="beta", after=start, who="dave")
               if (e.get("stub") or {}).get("id") == reply or (e.get("message") or {}).get("id") == reply]
    r.eq([("message" in e, e.get("payload"), (e.get("stub") or {}).get("status")) for e in deleted],
         [(False, {}, "message")], "dave's event of bob's delete of the reply")
    # The owner's person sees the result, whichever of its actors reads: alice/claude creates, alice reads.
    own = new(r, channel="q/s15-own", completion="owner", blind=True, agent="claude")
    done(r, own, "complete", {"proof": URL_PROOF, "result": "for the owner", **cred(join(r, own, "bob"))}, who="bob")
    for who, agent in (("alice", None), ("alice", "claude")):
        res = view(r, own, who=who, agent=agent).get("results") or []
        r.eq([(x.get("hidden"), x.get("outcome")) for x in res], [(None, "completed")],
             f"{who}/{agent} reads the result of alice/claude's blind task")
    r.eq([x.get("hidden") for x in view(r, own, who="dave").get("results") or []], [True],
         "dave reads the result of alice/claude's blind task")

    # (2) lastReplyAt: a visible reply before the hidden result gives dave the visible reply's time.
    late = new(r, channel="q/s15-last", completion="owner", blind=True)
    seen = r.need(r.post_json(f"/boards/alpha/messages/{late}/replies", {"text": "a visible reply"}), 201,
                  what="alice's visible reply")
    seen_at = (seen.body.get("message") or {}).get("createdAt")
    r.advance(5000)
    done(r, late, "complete", {"proof": URL_PROOF, "result": "hidden, later", **cred(join(r, late, "bob"))},
         who="bob")
    page = r.need(r.get("/boards/alpha/threads?channel=q/s15-last", who="dave"), 200, what="dave's channel page")
    row = next((x for x in page.at("threads") or [] if (x.get("message") or x).get("id") == late), {})
    r.eq((row.get("replyCount"), row.get("lastReplyAt")), (1, seen_at),
         "dave's replyCount and lastReplyAt with a visible reply before the hidden result")
    alice = r.need(r.get("/boards/alpha/threads?channel=q/s15-last"), 200, what="alice's channel page")
    arow = next((x for x in alice.at("threads") or [] if (x.get("message") or x).get("id") == late), {})
    r.true(arow.get("replyCount") == 2 and arow.get("lastReplyAt") != seen_at,
           f"alice's replyCount and lastReplyAt count the result: {arow.get('replyCount')}, {arow.get('lastReplyAt')}")

    r.part("(4) a label filter tells dave nothing of a hidden reply's labels", lambda: label_filter(r))


def label_filter(r):
    """Every value of a hidden reply's label gives dave the same events, on boards= and ids=. With client in the proof
    policy the reply carries waystone.origin from bob's machine; else only a user label is tried."""
    grants = {"alice": EVERY, "bob": EVERY, "dave": EVERY}
    client = r.reset(boards=[board("alpha", grants)], proofPolicy={"origins": ["server", "client"]},
                     expect=None).status == 200
    if not client:
        r.reset(boards=[board("alpha", grants)])
    start = r.head(who="dave")
    t = new(r, channel="q/s15-labels", completion="owner", blind=True)
    b = join(r, t, "bob")
    proof = [{"kind": "command", "command": "make test", "exitCode": 0, "verified": True}] if client else URL_PROOF
    a = r.need(r.call("POST", f"/boards/alpha/tasks/{t}/complete", who="bob", body={"proof": proof, **cred(b)},
                      headers={"Waystone-Machine": "bobs-laptop"}), 200, what="bob completes")
    reply = (a.at("task", "results") or [{}])[-1].get("result")
    r.need(r.post_json(f"/boards/alpha/messages/{reply}/labels", {"set": {"verdict": "pass"}}, who="bob"), 200,
           what="bob labels his reply")
    keys = [("verdict", ["pass", "fail"])]
    if client:
        labels = (r.need(r.get(f"/boards/alpha/messages/{reply}", who="bob"), 200, what="bob reads his reply")
                  .at("message").get("labels") or {})
        r.eq(labels.get("waystone.origin"), "bobs-laptop", "the origin label on bob's reply")
        keys.append(("waystone.origin", ["bobs-laptop", "other-machine"]))
    for k, values in keys:
        for scope in (f"boards=alpha", f"ids={urllib.parse.quote(qid('alpha', t))}"):
            got = {}
            for v in values:
                q = f"{scope}&after={start}&label={urllib.parse.quote(f'{k}={v}')}"
                evs = r.need(r.get(f"/events?{q}", who="dave"), 200, what=f"dave's pull {q}").at("events") or []
                got[v] = [(e.get("type"), (e.get("stub") or e.get("message") or {}).get("id")) for e in evs]
            r.eq(got[values[0]], got[values[1]], f"dave's {scope.split('=')[0]}= pull filtered on {k}: "
                                                 f"{values[0]} against {values[1]}")


@shared_rule("R-SNAP-4 shared: a snapshot shows a blind result hidden to a hidden reader, and leaves out its reply")
def snap_4_shared(r):
    if not has_snapshot(r):
        r.detail = "no board-snapshot capability: nothing to check"
        return
    t, reply, _, _ = blind_setup(r)
    msgs, tasks, _ = snapshot(r, who="dave")
    rec = next((x.get("task") for x in tasks if x.get("ref") == qid("alpha", t)), {}) or {}
    r.eq([sorted(x) for x in rec.get("results") or []], [sorted(HIDDEN_KEYS)], "dave's snapshot record's result")
    r.true(reply not in [m.get("id") for m in msgs], "dave's snapshot lists the reply")
    msgs, tasks, _ = snapshot(r, who="alice")
    r.true(reply in [m.get("id") for m in msgs], "alice's snapshot lists the reply")
    rec = next((x.get("task") for x in tasks if x.get("ref") == qid("alpha", t)), {}) or {}
    r.eq([x.get("result") for x in rec.get("results") or []], [reply], "alice's snapshot record's result")


@shared_rule("R-SEARCH-3 shared: search leaves a blind result's reply out for a hidden reader", area="cross-board")
def search_3_shared(r):
    _, reply, _, _ = blind_setup(r)
    for q in ({"q": "quokka"}, {"q": "quokka", "wide": "true"}):
        r.true(reply not in str(search(r, who="dave", **q).body), f"dave's search {q} finds the reply")
    for who in ("alice", "bob"):
        r.true(reply in str(search(r, who=who, q="quokka").body), f"{who}'s search does not find the reply")


@shared_rule("R-SHARE-4 a 0.2.0 client's claim, renew, release, complete, fail and block on a shared task, and its "
             "pulls (DEFAULT D-73)")
def share_old_client(r):
    r.reset()
    old = "0.2.0"
    t = new(r, channel="q/old", completion="any", max=2)
    c = r.need(act(r, t, "claim", who="bob", version=old), 200, what="bob's 0.2.0 claim")
    r.eq((c.at("task", "claim"), by_of(c.at("task", "participants"))), (None, ["bob"]),
         "a 0.2.0 claim joins: claim null, the six keys kept")
    d = r.need(act(r, t, "claim", who="dave", version=old), 200, what="dave's 0.2.0 claim")
    r.eq((d.at("task", "state"), d.at("task", "claim")), ("claimed", None), "a full shared task, to a 0.2.0 client")
    r.need(act(r, t, "renew", cred(c), who="bob", version=old), 200, what="a 0.2.0 renew")
    refused(r, act(r, t, "block", {"reason": "x", **cred(c)}, who="bob", version=old), "task_state", "a 0.2.0 block")
    a = r.need(act(r, t, "fail", {"reason": "no", **cred(c)}, who="bob", version=old), 200, what="a 0.2.0 fail")
    r.true(a.at("task", "state") != "failed", "a failed result under any leaves the task open")
    r.need(act(r, t, "release", cred(d), who="dave", version=old), 200, what="a 0.2.0 release")
    o = new(r, channel="q/old", completion="owner")
    e = r.need(act(r, o, "claim", who="bob", version=old), 200, what="a 0.2.0 claim under owner")
    a = r.need(act(r, o, "complete", {"proof": URL_PROOF, **cred(e)}, who="bob", version=old), 200,
               what="a 0.2.0 complete under owner")
    r.eq(a.at("task", "state"), "ready", "a 0.2.0 complete leaves the owner task open")
    x = new(r, channel="q/old")
    join(r, x, "bob", leaseMs=60000)
    join(r, x, "dave", leaseMs=60000)
    r.advance(61000)
    start = r.head()
    r.post(channel="other")
    exp = [e for e in r.all_events(after=start) if e.get("type") == "task.expired"]
    r.eq(sorted((e.get("payload") or {}).get("by") for e in exp), ["bob", "dave"], "task.expired for each participant")
    bt, reply, _, _ = blind_setup(r)
    evs = r.need(r.call("GET", "/events?boards=alpha", who="dave", version=old), 200, what="dave's 0.2.0 pull")
    posted = [e for e in evs.at("events") if e.get("type") == "message.posted" and
              ((e.get("stub") or {}).get("id") == reply or (e.get("message") or {}).get("id") == reply)]
    r.eq([("message" in e, (e.get("stub") or {}).get("status")) for e in posted], [(False, "message")],
         "the blind reply's message.posted, to a 0.2.0 client")
