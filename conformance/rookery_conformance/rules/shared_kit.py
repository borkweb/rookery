"""What the shared-task rule tests share (R-SHARE): a shared create, join, the task operations, the event lists, and the
token scan that runs after each shared test (R-CLAIM-4 for participations, criterion T6 of the wave-4 review)."""
import json
import re

from .core_prec import status_of
from .kit import CURRENT, URL_PROOF, Stop, mid, rule

AREA = "shared-tasks"
CAP = "shared-tasks"
WRONG = {"epoch": 1, "token": "f" * 32}
HEX32 = re.compile(rb"[0-9a-f]{32}")
SHARED_KEYS = ["blind", "completion", "max", "participants", "participation", "results"]
SINGLE_KEYS = ["blockKind", "claim", "for", "leaseMs", "needs", "owner", "reason", "requireVerified", "result", "state"]
RESULT_KEYS = ["at", "by", "epoch", "outcome", "reason", "result"]
HIDDEN_KEYS = ["at", "by", "epoch", "hidden"]
BODIES = {
    "renew": {}, "release": {}, "complete": {"proof": URL_PROOF}, "fail": {"reason": "x"}, "block": {"reason": "x"},
    "unblock": {}, "reopen": {}, "cancel": {"reason": "x"}, "assign": {"for": "bob"}, "needs": {"needs": []},
    "break": {"reason": "x"}, "finish": {"outcome": "failed", "reason": "x"}, "join": {}, "claim": {},
}
HOLDER = ("renew", "release", "complete", "fail", "block")


def shared_rule(name, area=AREA, race=False):
    """A shared-task rule test: capability shared-tasks, and after it the token scan over every answer it got."""
    def deco(fn):
        def run(r):
            try:
                fn(r)
            finally:
                scan_tokens(r)
        run.__doc__ = fn.__doc__
        rule(name, area=area, race=race, capability=CAP)(run)
        return fn
    return deco


def create(r, board="alpha", channel="q/s", text="a shared task", who="alice", agent=None, key=None, expect=201,
           **fields):
    """A task create with participation: shared, unless `participation=None` leaves the field out."""
    p = fields.pop("participation", "shared")
    if p is not None:
        fields["participation"] = p
    return r.task(board=board, channel=channel, text=text, who=who, agent=agent, key=key, expect=expect, **fields)


def new(r, **kw):
    return mid(create(r, **kw))


def act(r, t, name, body=None, who="alice", agent=None, board="alpha", key=None, version=CURRENT,
        check_request=True):
    return r.call("POST", f"/boards/{board}/tasks/{t}/{name}", who=who, agent=agent, key=key,
                  body={} if body is None else body, version=version, check_request=check_request)


def done(r, t, name, body=None, who="alice", **kw):
    """An operation that must answer 200."""
    return r.need(act(r, t, name, body, who=who, **kw), 200, what=f"{who} {name} {t}")


def join(r, t, who="bob", agent=None, board="alpha", key=None, expect=200, **body):
    a = act(r, t, "join", body, who=who, agent=agent, board=board, key=key)
    if expect is not None:
        r.need(a, expect, what=f"{who}{'/' + agent if agent else ''} joins {t}")
    return a


def cred(a):
    return {"epoch": a.at("epoch"), "token": a.at("token")}


def refused(r, a, reason, what):
    return r.expect(a, status_of(r, reason), reason, what)


def view(r, t, board="alpha", who="alice", agent=None):
    a = r.need(r.get(f"/boards/{board}/messages/{t}", who=who, agent=agent), 200, what=f"{who} reads {t}")
    return a.at("task")


def state(r, t, board="alpha", who="alice"):
    return view(r, t, board, who).get("state")


def by_of(entries):
    return [x.get("by") for x in entries or []]


def thread_events(r, start, t, board="alpha", who="alice"):
    """The events after `start` on the board that concern thread t: its root, its replies, and stubs of either."""
    def concerns(e):
        m = e.get("message") or {}
        s = e.get("stub") or {}
        return t in (m.get("id"), m.get("re"), s.get("id")) or (e.get("payload") or {}).get("task") == t
    return [e for e in r.all_events(boards=board, after=start, who=who) if concerns(e)]


def types_of(events):
    return [e.get("type") for e in events]


def label_of(e):
    return ((e.get("message") or {}).get("labels") or {}).get("board.task")


def scan_tokens(r):
    """T6: a token that a join or claim issued appears only as the token of its own claim result (or that result's
    replay): never in a view, an event, a list, a snapshot, an error or another actor's result. A result is a JSON
    object with epoch, token and task; MCP text and batch results are searched as JSON too."""
    allowed = {}
    seen = []
    for label, raw in getattr(r, "log", []):
        if not raw:
            continue
        try:
            doc = json.loads(raw)
        except ValueError:
            doc = None
        ok = []
        walk_results(doc, ok)
        for tok in ok:
            allowed.setdefault(tok, 0)
        seen.append((label, raw, ok))
    leaks = []
    for tok in allowed:
        b = tok.encode()
        for label, raw, ok in seen:
            n = raw.count(b)
            if n > ok.count(tok):
                leaks.append(f"{label} has the token {tok[:6]}... outside a claim result")
    if leaks:
        r.fail(f"the token scan: {len(leaks)} answers leak a token; first: {leaks[0]}")


def walk_results(node, out):
    if isinstance(node, dict):
        if isinstance(node.get("token"), str) and "epoch" in node and "task" in node:
            out.append(node["token"])
        for v in node.values():
            walk_results(v, out)
    elif isinstance(node, list):
        for v in node:
            walk_results(v, out)
    elif isinstance(node, str) and node[:1] in "{[":
        try:
            walk_results(json.loads(node), out)
        except ValueError:
            pass


def need_keys(r, obj, keys, what):
    r.eq(sorted(obj or {}), sorted(keys), f"the keys of {what}")


def stop_unless(r, cond, text):
    if not r.true(cond, text):
        raise Stop()
