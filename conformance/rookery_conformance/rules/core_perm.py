"""Core rule tests: permissions (R-PERM)."""
from .kit import EVERY, URL_PROOF, Stop, board, mid, rule


@rule("R-PERM-1 the server holds five permissions per person per board")
def perm_1(r):
    r.reset(boards=[board("alpha", {"*": ["read", "write"], "alice": ["claim", "resolve", "manage"]})])
    a = r.need(r.get("/boards/alpha", who="bob"), 200, what="GET /boards/alpha as bob")
    r.eq(a.at("permissions"), {"read": True, "write": True, "claim": False, "resolve": False, "manage": False},
         "bob's permissions on alpha")


@rule("R-PERM-2 GET /boards lists only the boards the person can read, and another board is 403 forbidden")
def perm_2(r):
    r.reset(boards=[board("alpha"), board("beta", {"carol": EVERY})])
    a = r.need(r.get("/boards", who="bob"), 200, what="bob's GET /boards")
    names = [b.get("name") for b in a.at("boards")] if isinstance(a.body, dict) else []
    r.true("beta" not in names, f"bob's GET /boards lists beta: {names}")
    r.expect(r.get("/boards/beta", who="bob"), 403, "forbidden", "bob's GET /boards/beta")


# R-PERM-3. The persons: one with every permission, and one without each permission.
LACKS = {"read": "noread", "write": "nowrite", "claim": "noclaim", "resolve": "noresolve", "manage": "nomanage"}
PERM3_PERSONS = ("full", "reader", *LACKS.values())


def perm3_boards():
    grants = {"full": EVERY, "reader": ["read"]}
    for perm, person in LACKS.items():
        grants[person] = [p for p in EVERY if p != perm]
    return [board("alpha", grants), board("beta", grants)]


class Fixture:
    """The objects that the operations act on, made by `full` before each operation, so no operation sees another's
    change."""

    def __init__(self, r):
        self.r = r

    def message(self, board="alpha"):
        return mid(self.r.post(board=board, channel="p3", who="full"))

    def task(self, who="full", **fields):
        return mid(self.r.task(channel="p3q/x", who=who, **fields))

    def claimed(self, who):
        """A task that `who` holds. It is claimed before the request, by a person allowed to claim."""
        t = self.task()
        self.r.claim("alpha", t, who=who)
        return t

    def blocked_for_a_person(self, who):
        """A task of `who`'s, blocked with kind person: an inbox item of kind task, for `who` (R-INBOX-2)."""
        t = self.task(who)
        c = self.r.claim("alpha", t, who=who)
        self.r.need(self.r.post_json(f"/boards/alpha/tasks/{t}/block", {
            "reason": "which way?", "kind": "person", "epoch": c.at("epoch"), "token": c.at("token")}, who=who),
            200, what="block for a person")
        return t

    def stuck(self, who):
        """A task of `who`'s that waits on a failed need: an inbox item of kind stuck, for `who` (R-INBOX-2)."""
        need = self.task(who)
        waiter = self.task(who, needs=[need])
        c = self.r.claim("alpha", need, who=who)
        self.r.need(self.r.post_json(f"/boards/alpha/tasks/{need}/fail", {
            "reason": "x", "epoch": c.at("epoch"), "token": c.at("token")}, who=who), 200, what="fail the need")
        return waiter

    def card(self, **fields):
        body = {"channel": "p3c", "status": "needs-decision", "asked": "pick one", "did": "looked",
                "question": "which?", "options": [{"label": "A"}, {"label": "B"}], **fields}
        return mid(self.r.need(self.r.post_json("/boards/alpha/cards", body, who="full"), 201, what="card"))

    def link(self):
        m, other = self.message(), self.message("beta")
        a = self.r.need(self.r.post_json(f"/boards/alpha/messages/{m}/links", {"to": f"beta:{other}"}, who="full"),
                        201, what="link add")
        return m, a.at("link", "id")


def operations(f):
    """(row, name, setup) where setup(person) -> (method, path, body). The row names the permission the operation
    needs."""
    reads = [
        ("threads", lambda p: ("GET", "/boards/alpha/threads?channel=p3", None)),
        ("read thread", lambda p: ("GET", f"/boards/alpha/messages/{f.message()}", None)),
        ("tasks list", lambda p: ("GET", "/boards/alpha/tasks", None)),
        ("channels", lambda p: ("GET", "/boards/alpha/channels", None)),
        ("schemas", lambda p: ("GET", "/boards/alpha/schemas", None)),
        ("links of a message", lambda p: ("GET", f"/boards/alpha/messages/{f.message()}/links", None)),
        ("board counts", lambda p: ("GET", "/boards/alpha/counts", None)),
        ("task history", lambda p: ("GET", f"/boards/alpha/tasks/{f.task()}/history", None)),
        ("backlinks", lambda p: ("GET", f"/boards/alpha/messages/{f.message()}/backlinks", None)),
        ("search", lambda p: ("GET", "/search?q=hello&boards=alpha", None)),
    ]
    writes = [
        ("post", lambda p: ("POST", "/boards/alpha/messages", {"channel": "p3", "text": "x"})),
        ("reply", lambda p: ("POST", f"/boards/alpha/messages/{f.message()}/replies", {"text": "x"})),
        ("card", lambda p: ("POST", "/boards/alpha/cards", {"status": "done", "asked": "a", "did": "d"})),
        ("card close", lambda p: ("POST", "/boards/alpha/cards/close", {"source": "tracker", "sourceRef": "T-1"})),
        ("edit", lambda p: ("PATCH", f"/boards/alpha/messages/{f.message()}", {"text": "edited"})),
        ("delete", lambda p: ("DELETE", f"/boards/alpha/messages/{f.message()}", None)),
        ("react", lambda p: ("POST", f"/boards/alpha/messages/{f.message()}/reactions", {"emoji": "+1"})),
        ("label", lambda p: ("POST", f"/boards/alpha/messages/{f.message()}/labels", {"set": {"team": "x"}})),
        ("link add", lambda p: ("POST", f"/boards/alpha/messages/{f.message()}/links",
                                {"to": f"beta:{f.message('beta')}"})),
        ("link remove", lambda p: ("DELETE", "/boards/alpha/messages/{0}/links/{1}".format(*f.link()), None)),
        ("schema create", lambda p: ("POST", "/boards/alpha/schemas", {"schema": "p3s@1", "definition": {}})),
        ("task create", lambda p: ("POST", "/boards/alpha/tasks", {"channel": "p3q/x", "text": "x"})),
        ("unblock", lambda p: ("POST", f"/boards/alpha/tasks/{f.task()}/unblock", {})),
        ("reopen", lambda p: ("POST", f"/boards/alpha/tasks/{f.task()}/reopen", {})),
        ("cancel", lambda p: ("POST", f"/boards/alpha/tasks/{f.task()}/cancel", {"reason": "x"})),
        ("assign", lambda p: ("POST", f"/boards/alpha/tasks/{f.task()}/assign", {"for": "full"})),
        ("needs", lambda p: ("POST", f"/boards/alpha/tasks/{f.task()}/needs", {"needs": []})),
    ]
    claims = [
        ("claim", lambda p: ("POST", f"/boards/alpha/tasks/{f.task()}/claim", {})),
        ("claim-ready", lambda p: ("POST", "/boards/alpha/tasks/claim-ready", {"channel": "p3q/"})),
        ("task create with claim", lambda p: ("POST", "/boards/alpha/tasks",
                                              {"channel": "p3q/x", "text": "x", "claim": True})),
        ("renew", lambda p: ("POST", f"/boards/alpha/tasks/{f.task()}/renew", {})),
        ("release", lambda p: ("POST", f"/boards/alpha/tasks/{f.task()}/release", {})),
        ("complete", lambda p: ("POST", f"/boards/alpha/tasks/{f.task()}/complete", {"proof": URL_PROOF})),
        ("fail", lambda p: ("POST", f"/boards/alpha/tasks/{f.task()}/fail", {"reason": "x"})),
        ("block", lambda p: ("POST", f"/boards/alpha/tasks/{f.task()}/block", {"reason": "x"})),
    ]
    rows = [("read", n, s) for n, s in reads] + [("write", n, s) for n, s in writes]
    rows += [("claim", n, s) for n, s in claims]
    rows += [("read", "resolve a card", lambda p: ("POST", f"/boards/alpha/messages/{f.card(**{'for': p})}/resolve",
                                                   {"answer": "A"})),
             ("read", "resolve a task",
              lambda p: ("POST", f"/boards/alpha/messages/{f.blocked_for_a_person(p)}/resolve", {"answer": "go"})),
             ("read", "resolve a stuck item", lambda p: ("POST", f"/boards/alpha/messages/{f.stuck(p)}/resolve",
                                                         {"answer": "go"})),
             ("read", "resolve a link notice", lambda p: ("POST", "/boards/alpha/links/{1}/resolve".format(*f.link()),
                                                          {})),
             ("manage", "break a lease", lambda p: ("POST", f"/boards/alpha/tasks/{f.claimed('full')}/break",
                                                    {"reason": "x"})),
             ("write", "move", lambda p: ("POST", f"/boards/alpha/messages/{f.message()}/move", {"to": "beta"}))]
    return rows


EARLIER = {426, 401}


@rule("R-PERM-3 each operation needs its permission: 403 forbidden and no change without it, past step 6 with it")
def perm_3(r):
    r.reset(boards=perm3_boards(), persons=PERM3_PERSONS)
    f = Fixture(r)
    for perm, name, setup in operations(f):
        def one(perm=perm, name=name, setup=setup):
            lacking = LACKS[perm]
            method, path, body = setup(lacking)
            kw = {} if body is None else {"body": body}
            head = r.head(who="full")
            a = r.call(method, path, who=lacking, **kw)
            r.expect(a, 403, "forbidden", f"as {lacking}")
            if a.status == 404 and a.reason == "route_not_found":
                raise Stop()
            r.eq(r.head(who="full"), head, f"head after the refusal to {lacking}")
            method, path, body = setup("full")
            kw = {} if body is None else {"body": body}
            a = r.call(method, path, who="full", **kw)
            passed = not (a.status in EARLIER or (a.status == 403 and a.reason == "forbidden")
                          or (a.status == 404 and a.reason in ("route_not_found", "board_not_found")))
            r.true(passed, f"{'route not served: ' if a.reason == 'route_not_found' else ''}as full: {a.label} "
                           f"answered {a.what()}, which does not pass step 6")
        r.part(f"{name} needs {perm}", one)

    def reader_resolves():
        card = f.card(**{"for": "reader"})
        r.need(r.post_json(f"/boards/alpha/messages/{card}/resolve", {"answer": "B"}, who="reader"), 200,
               what="reader resolves the card asked of them")
        replies = r.thread("alpha", card, who="reader").at("replies")
        r.true(any(x.get("text") == "B" and x.get("by") == "reader" for x in replies),
               f"no answer reply 'B' by reader in the card's thread: {[(x.get('by'), x.get('text')) for x in replies]}")
    r.part("a person with only read resolves their own needs-decision card", reader_resolves)


@rule("R-PERM-5 events, inbox and refs never show a message the person cannot read; they show a stub")
def perm_5(r):
    r.reset(boards=[board("alpha", {"alice": EVERY, "bob": EVERY}), board("beta", {"*": ["read", "write"]})])
    target = mid(r.post(board="alpha", channel="p5"))
    source = mid(r.post(board="beta", channel="p5"))
    lid = r.need(r.post_json(f"/boards/beta/messages/{source}/links", {"to": f"alpha:{target}"}), 201,
                 what="link add").at("link", "id")
    r.expect(r.get("/events?boards=alpha", who="carol"), 403, "forbidden", "carol pulls boards=alpha")
    a = r.need(r.get(f"/events?ids=test:alpha:{target}", who="carol"), 200, what="carol pulls ids=<alpha message>")
    events = a.at("events")
    r.true(events, "carol's pull by ID returned no events")
    for e in events:
        r.true("message" not in e and e.get("stub") is not None,
               f"carol's pull by ID: a {e.get('type')} event that is not a stub (keys {sorted(e)})")

    def link_events():
        # Every reader of beta reads its link events, so their target is the stub, though alice may read alpha.
        r.need(r.call("DELETE", f"/boards/beta/messages/{source}/links/{lid}"), 200, what="link remove")
        got = [(e.get("type"), ((e.get("payload") or {}).get("link") or {}).get("target"))
               for e in r.all_events("beta", who="carol") if e.get("type", "").startswith("link.")]
        stub = {"ref": f"test:alpha:{target}", "board": "alpha", "id": target, "stub": True}
        r.eq([(kind, {k: v for k, v in (t or {}).items() if k != "status"}) for kind, t in got],
             [("link.added", stub), ("link.removed", stub)], "the targets of carol's link events on beta, status aside")
    r.part("link events on beta", link_events)

