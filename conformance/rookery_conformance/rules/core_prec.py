"""Core rule tests: error precedence and failed requests that change nothing (R-PREC)."""
from .kit import EVERY, URL_PROOF, Stop, board, mid, rule

STATES = ["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"]
WRONG = {"epoch": 1, "token": "wrong-token-0000000000000000"}
F = "task_finished"
# The error cells of the R-TASK-2 table: operation -> {state: reason}. The other cells succeed.
ERRORS = {
    "claim": {"waiting": "task_waiting", "claimed": "task_claimed", "blocked": "task_blocked",
              "completed": F, "failed": F, "canceled": F},
    **{op: {"waiting": "claim_lost", "ready": "claim_lost", "blocked": "claim_lost",
            "completed": F, "failed": F, "canceled": F} for op in ("renew", "release", "complete", "fail", "block")},
    "unblock": {"waiting": "task_state", "ready": "task_state", "claimed": "task_state",
                "completed": F, "failed": F, "canceled": F},
    "reopen": {"waiting": "task_state", "ready": "task_state", "claimed": "task_state", "blocked": "task_state",
               "completed": F, "canceled": F},
    "cancel": {"completed": F, "canceled": F},
    "assign": {"completed": F, "failed": F, "canceled": F},
    "needs": {"claimed": "task_state", "blocked": "task_state", "completed": F, "failed": F, "canceled": F},
}
BODIES = {
    "claim": {}, "renew": dict(WRONG), "release": dict(WRONG), "complete": {"proof": URL_PROOF, **WRONG},
    "fail": {"reason": "x", **WRONG}, "block": {"reason": "x", **WRONG}, "unblock": {}, "reopen": {},
    "cancel": {"reason": "x"}, "assign": {"for": "bob"}, "needs": {"needs": []},
}


def status_of(r, reason):
    """The HTTP status of a reason code, from rules/errors.md."""
    found = [s for s, reasons in r.spec.error_codes.items() if reason in reasons]
    if len(found) != 1:
        raise Stop(f"suite bug: errors.md gives {reason} the statuses {found}")
    return found[0]


def build(r, state):
    """A task of alice's in `state`: waiting by a need on an open task; claimed, blocked, completed and failed through
    alice as holder; canceled through alice as owner."""
    if state == "waiting":
        need = mid(r.task(channel="q/p6", text="an open need"))
        return mid(r.task(channel="q/p6", text="waits", needs=[need]))
    t = mid(r.task(channel="q/p6"))
    if state == "ready":
        return t
    if state == "canceled":
        r.need(r.post_json(f"/boards/alpha/tasks/{t}/cancel", {"reason": "x"}), 200, what="cancel")
        return t
    c = r.claim("alpha", t)
    hold = {"epoch": c.at("epoch"), "token": c.at("token")}
    ends = {"blocked": ("block", {"reason": "x"}), "completed": ("complete", {"proof": URL_PROOF}),
            "failed": ("fail", {"reason": "x"})}
    if state in ends:
        op, body = ends[state]
        r.need(r.post_json(f"/boards/alpha/tasks/{t}/{op}", {**body, **hold}), 200, what=op)
    return t


@rule("R-PREC-1 the first error in the order of errors.md wins: version, authentication, board, permission, arguments")
def prec_1(r):
    r.reset(boards=[board("alpha", {"alice": EVERY, "carol": ["read"]})])
    for what, kw, status, reason in prec_1_requests():
        r.expect(r.call(**kw), status, reason, what)


def prec_1_requests():
    bad = {"channel": "Bad Channel!", "text": "x"}
    unknown = dict(method="POST", path="/boards/nosuch/messages", body=bad, check_request=False)
    real = dict(method="POST", path="/boards/alpha/messages", body=bad, check_request=False)
    return [
        ("a bad version, no token, an unknown board and a bad channel", dict(unknown, who=None, version="0.0.1"), 426,
         "upgrade_required"),
        ("a good version, no token", dict(unknown, who=None), 401, "unauthenticated"),
        ("with a token, an unknown board", dict(unknown, who="alice"), 404, "board_not_found"),
        ("a real board where the person lacks write", dict(real, who="carol"), 403, "forbidden"),
        ("with write, a bad channel", dict(real, who="alice"), 400, "invalid_channel"),
    ]


def source_card(r):
    body = {"channel": "src", "status": "in-progress", "asked": "mirror T-1", "did": "mirrored",
            "source": "tracker", "sourceRef": "T-1"}
    return mid(r.need(r.post_json("/boards/alpha/cards", body, agent="source:tracker"), 201,
                      what="alice/source:tracker writes a source card"))


@rule("R-PREC-4 a label request checks its condition before the source card guard")
def prec_4(r):
    r.reset()
    card = source_card(r)
    path = f"/boards/alpha/messages/{card}/labels"
    r.expect(r.post_json(path, {"set": {"team": "x"}, "if": {"team": "y"}}, who="bob"), 409, "label_conflict",
             "bob sets team=x with a false condition")
    r.expect(r.post_json(path, {"set": {"team": "x"}, "ifUnset": ["team"]}, who="bob"), 403, "message_not_owned",
             "bob sets team=x with a true condition")


@rule("R-PREC-5 resolve checks as_required with the arguments, before the target")
def prec_5(r):
    r.reset()
    r.expect(r.post_json("/boards/alpha/messages/msg_00000000missing/resolve", {"answer": "x"}, agent="claude:x"), 403,
             "as_required", "an agent resolves a missing ID")
    card = source_card(r)
    r.expect(r.post_json(f"/boards/alpha/messages/{card}/resolve", {"answer": "x"}), 409, "source_card",
             "the person resolves a source card")


@rule("R-PREC-6 a failed request changes nothing: the thread and head are equal before and after")
def prec_6(r):
    r.reset()
    for op, cells in ERRORS.items():
        for state, reason in cells.items():
            def cell(op=op, state=state, reason=reason):
                t = build(r, state)
                before = (r.thread("alpha", t).body, r.head())
                who = "bob" if op == "claim" else "alice"
                a = r.post_json(f"/boards/alpha/tasks/{t}/{op}", BODIES[op], who=who)
                # The request must fail as the cell says: its status, from the cell's reason (R-TASK-2 checks the
                # reason itself). A route the server does not serve is not that failure.
                r.expect(a, status_of(r, reason), None, "the cell's request")
                after = (r.thread("alpha", t).body, r.head())
                r.eq(after[1], before[1], "head")
                r.eq(after[0], before[0], "the thread")
            r.part(f"{op} on a {state} task", cell)
    r.reset(boards=[board("alpha", {"alice": EVERY, "carol": ["read"]})])
    for what, kw, _, _ in prec_1_requests():
        def one(kw=kw):
            head = r.head()
            r.call(**kw)
            r.eq(r.head(), head, "head")
        r.part(what, one)
