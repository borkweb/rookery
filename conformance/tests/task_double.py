"""A transport double for single rule tests: a small server of posts, task creates and events, with bodies built from
the fixtures' recorded answers, so every answer still passes through the kit's schema and record checks.

It stands in for `Client` under `kit.Run`: `send(method, path, headers, body, timeout)` returns a `Response`.
"""
import copy
import json
import urllib.parse

from support import SPEC
from rookery_conformance.http import Response


def recorded(fixture, step):
    with open(f"{SPEC.dir}/fixtures/{fixture}.json") as f:
        return json.load(f)["steps"][step]["response"]["body"]


TASK_RESULT = recorded("task-history", 1)
TASK_EVENTS = {e["type"]: e for e in recorded("task-history", 6)["events"]}
POST_RESULT = recorded("post", 1)
THREAD = recorded("post", 2)


def error(status, reason):
    return status, {"reason": reason, "message": "x", "hint": None, "next": []}


class TaskDouble:
    """Posts, task creates (from a channel or a root), thread reads, the head and pulls on alpha.

    - `replay_stored`: a replayed task create answers with the stored answer's cursor (the task.ready event), which
      R-IDEM-2 forbids; a correct double answers with the task.created cursor.
    Every other route, every task operation among them, answers 404 route_not_found.
    """

    def __init__(self, replay_stored=False):
        self.replay_stored = replay_stored
        self.base_url = "http://double.invalid"
        self.reset()

    def reset(self):
        self.events = []
        self.messages = {}
        self.tasks = {}

    def cursor(self, n=None):
        return f"c{len(self.events) if n is None else n:010d}"

    def emit(self, kind, mid, template):
        e = copy.deepcopy(template)
        e.update(cursor=self.cursor(len(self.events) + 1), type=kind, message=copy.deepcopy(self.messages[mid]))
        self.events.append(e)
        return e["cursor"]

    def send(self, method, path, headers=None, body=None, timeout=None):
        url = urllib.parse.urlsplit(path)
        status, out = self.route(method, url.path, dict(urllib.parse.parse_qsl(url.query)),
                                 json.loads(body) if body else None)
        hs = [("Content-Type", "application/json"), ("Rookery-Contract-Supported", "min=0.2.0, current=0.3.0")]
        return Response(status, hs, json.dumps(out).encode(), 0.0, 0.0)

    def route(self, method, path, query, body):
        if path == "/test/reset":
            self.reset()
            return 200, {"reset": True, "cursor": self.cursor()}
        if path == "/events/head":
            return 200, {"cursor": self.cursor()}
        if method == "GET" and path == "/events":
            after = int(query.get("after", "c0")[1:])
            return 200, {"events": self.events[after:], "cursor": self.cursor(), "more": False}
        if method == "POST" and path == "/boards/alpha/messages":
            mid = f"msg_{len(self.messages) + 1:020d}"
            self.messages[mid] = dict(copy.deepcopy(POST_RESULT["message"]), id=mid, channel=body["channel"],
                                      text=body.get("text", ""), labels={})
            out = dict(copy.deepcopy(POST_RESULT), ref=f"test:alpha:{mid}", message=copy.deepcopy(self.messages[mid]))
            out["cursor"] = self.emit("message.posted", mid, TASK_EVENTS["task.ready"] | {"payload": {}})
            return 201, out
        if method == "POST" and path == "/boards/alpha/tasks":
            return self.create(body)
        if method == "GET" and path.startswith("/boards/alpha/messages/") and path.count("/") == 4:
            mid = path.rsplit("/", 1)[1]
            if mid not in self.messages:
                return error(404, "message_not_found")
            out = dict(copy.deepcopy(THREAD), ref=f"test:alpha:{mid}", message=copy.deepcopy(self.messages[mid]),
                       cursor=self.cursor())
            if mid in self.tasks:
                out["task"] = copy.deepcopy(self.tasks[mid]["answer"]["task"])
            return 200, out
        return error(404, "route_not_found")

    def create(self, body):
        if "root" in body:
            mid = body["root"]
            if mid in self.tasks:
                stored = self.tasks[mid]
                out = dict(copy.deepcopy(stored["answer"]), replayed=True)
                if not self.replay_stored:
                    out["cursor"] = stored["created"]
                return 200, out
        else:
            mid = f"msg_{len(self.messages) + 1:020d}"
            self.messages[mid] = dict(copy.deepcopy(POST_RESULT["message"]), id=mid, channel=body["channel"],
                                      text=body.get("text", ""))
        waiting = bool(body.get("needs"))
        self.messages[mid]["labels"] = {"board.task": "waiting" if waiting else "ready"}
        out = copy.deepcopy(TASK_RESULT)
        out.update(ref=f"test:alpha:{mid}", message=copy.deepcopy(self.messages[mid]))
        out["task"].update(state="waiting" if waiting else "ready",
                           needs=[f"test:alpha:{n}" for n in body.get("needs", [])])
        created = self.emit("task.created", mid, dict(TASK_EVENTS["task.created"], payload={
            "state": out["task"]["state"], "needs": out["task"]["needs"]}))
        out["cursor"] = created if waiting else self.emit("task.ready", mid, TASK_EVENTS["task.ready"])
        self.tasks[mid] = {"answer": out, "created": created}
        return 201, out
