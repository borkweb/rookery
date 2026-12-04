"""A small live double for the suite's own tests of the start-up checks, the probes and the production-start fence.

It keeps messages and events in memory and serves only what those checks send: `GET /meta`, `POST /test/reset`,
`POST /test/hold`, `GET /events/head`, `GET /events` (with a long-poll wait) and `POST /boards/alpha/messages`. Without
test mode, every `/test/*` path answers as an unknown path. `serialized=True` serves one request at a time, as a server
that cannot hold 16 requests at once would; the probes must fail against it.
"""
import json
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer

from waystone_conformance.spec import contract_version

# The doubles claim the contract of spec/VERSION. From 0.4.0 on, a server lists board-snapshot (R-SNAP-5).
VERSION = contract_version()
SUPPORTED = f"min=0.2.0, current={VERSION}"
CAPABILITIES = ["batch"] + (["board-snapshot"] if tuple(int(x) for x in VERSION.split(".")) >= (0, 4, 0) else []) + [
    "checkout", "events.wait", "files", "links", "mcp", "move", "shared-tasks", "test-mode"]


def meta(test_mode, capabilities):
    return {
        "contract": {"minimum": "0.2.0", "current": VERSION},
        "server": {"name": "test", "software": "live-double", "softwareVersion": "0.0.0"},
        "capabilities": capabilities,
        "limits": {"maxTextChars": 10000, "maxAttachments": 10, "maxFileBytes": 26214400, "maxInlineFileBytes": 1048576,
                   "maxLabelValueBytes": 256, "defaultLeaseMs": 1800000, "minLeaseMs": 1000, "maxLeaseMs": 86400000,
                   "maxCheckoutLeaseMs": 259200000, "maxWaitMs": 20000, "maxBatchOps": 100, "maxPageSize": 500,
                   "idempotencyRetentionMs": 604800000, "eventRetentionMs": 2592000000, "mcpSessionIdleMs": 86400000},
        "proofPolicy": {"origins": ["server"]},
        "auth": {"scheme": "bearer"},
        "mcp": {"path": "/mcp", "protocolVersions": ["2025-11-25", "2025-06-18", "2025-03-26"]},
        "testMode": test_mode,
        "now": "2030-01-01T00:00:00.000Z",
    }


def error(reason, message):
    return {"reason": reason, "message": message, "hint": None, "next": []}


class LiveDouble:
    def __init__(self, test_mode=True, serialized=False, control_token="test-control-token-0000000000001",
                 probe_token="probe-token-000000000001", capabilities=None, broken_fence=False, meta_test_mode=None,
                 two_challenges=False, fake_hold=False, hold_factor=1.0, wake_delay=0.0, fence_supported=None,
                 fence_no_www=False, meta_override=None):
        self.test_mode = test_mode
        self.meta_test_mode = test_mode if meta_test_mode is None else meta_test_mode
        self.control = control_token
        self.probe = probe_token
        self.capabilities = list(CAPABILITIES if capabilities is None else capabilities)
        self.broken_fence = broken_fence
        self.two_challenges = two_challenges  # each 401 sends a Basic challenge line before the Bearer one
        # Wrong servers for the probes and the fence:
        self.fake_hold = fake_hold  # /test/hold answers at once instead of holding
        self.hold_factor = hold_factor  # /test/hold holds this many times `ms`
        self.wake_delay = wake_delay  # a long-poll answers this many seconds after its event
        self.fence_supported = fence_supported  # a /test/ path sends this Waystone-Contract-Supported instead
        self.fence_no_www = fence_no_www  # a /test/ path's 401 sends no WWW-Authenticate
        self.meta_override = meta_override  # GET /meta answers this body
        self.requests = 0
        self.events = []  # (cursor number, event)
        self.cond = threading.Condition()
        self.stopping = False
        self.persons = {}
        double = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def handle_any(self):
                n = int(self.headers.get("Content-Length") or 0)
                data = self.rfile.read(n) if n else b""
                status, headers, body = double.handle(self.command, self.path, self.headers, data)
                self.send_response(status)
                pairs = list(headers.items()) if isinstance(headers, dict) else list(headers)
                if not any(k.lower() == "waystone-contract-supported" for k, _ in pairs):
                    self.send_header("Waystone-Contract-Supported", SUPPORTED)
                for k, v in pairs:
                    self.send_header(k, v)
                raw = json.dumps(body).encode() if body is not None else b""
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Connection", "close")
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(raw)
                self.close_connection = True

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = handle_any

        base = HTTPServer if serialized else ThreadingHTTPServer

        class Server(base):
            daemon_threads = True
            request_queue_size = 64  # every connection is accepted; a serialized server then answers one at a time

        self.server = Server(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        with self.cond:
            self.stopping = True
            self.cond.notify_all()
        self.server.shutdown()
        self.server.server_close()

    def __call__(self, method, path, headers, data):
        """Answer as a fallback for the replay double: (status, headers, body bytes)."""
        status, extra, body = self.handle(method, path, headers, data)
        return status, {"Waystone-Contract-Supported": SUPPORTED, **extra}, json.dumps(body).encode()

    def handle(self, method, path, headers, data):
        with self.cond:
            self.requests += 1
        url = urllib.parse.urlsplit(path)
        q = dict(urllib.parse.parse_qsl(url.query))
        auth = headers.get("Authorization") or ""
        token = auth[7:] if auth.startswith("Bearer ") else None
        if method == "GET" and url.path == "/meta":
            return 200, {}, self.meta_override if self.meta_override is not None else meta(self.meta_test_mode,
                                                                                          self.capabilities)
        if not self.test_mode:
            return self.production(method, url.path, token)
        try:
            body = json.loads(data) if data else {}
        except ValueError:
            return 400, {}, error("usage", "not JSON")
        if url.path.startswith("/test/"):
            if token != self.control:
                return 401, {"WWW-Authenticate": "Bearer"}, error("unauthenticated", "the control token is required")
            if url.path == "/test/hold" and method == "POST":
                ms = body.get("ms", 0)
                if ms > 10000:
                    return 400, {}, error("usage", "hold for 10000 ms or less")
                if not self.fake_hold:
                    time.sleep(ms * self.hold_factor / 1000)
                return 200, {}, {"held": ms}
            if url.path == "/test/reset" and method == "POST":
                with self.cond:
                    self.events = []
                    self.persons = {p["token"]: p["person"] for p in body.get("persons", [])}
                return 200, {}, {"reset": True, "cursor": self.cursor(0)}
            return 404, {}, error("route_not_found", f"no route {method} {url.path}")
        person = self.persons.get(token)
        if person is None:
            return 401, {"WWW-Authenticate": "Bearer"}, error("unauthenticated", "a bearer token is required")
        if url.path == "/events/head" and method == "GET":
            with self.cond:
                return 200, {}, {"cursor": self.cursor(len(self.events))}
        if url.path == "/events" and method == "GET":
            after = int(q.get("after", "c0")[1:] or 0)
            wait = min(int(q.get("wait", 0)), 20000) / 1000
            deadline = time.monotonic() + wait
            with self.cond:
                while len(self.events) <= after and not self.stopping and time.monotonic() < deadline:
                    self.cond.wait(max(0.0, deadline - time.monotonic()))
                evs = [e for e in self.events[after:]]
                out = {"events": evs, "cursor": self.cursor(len(self.events)), "more": False}
            if evs and self.wake_delay:
                time.sleep(self.wake_delay)
            return 200, {}, out
        if url.path == "/boards/alpha/messages" and method == "POST":
            with self.cond:
                n = len(self.events) + 1
                msg = {"id": f"msg_live{n:08d}", "channel": body.get("channel"), "text": body.get("text"), "re": None,
                       "replyTo": None, "by": person, "labels": {}, "reactions": {}, "attachments": [], "blocks": [],
                       "from": None, "noSync": True, "revision": 1, "createdAt": "2030-01-01T00:00:00.000Z"}
                self.events.append({"cursor": self.cursor(n), "type": "message.posted",
                                    "createdAt": "2030-01-01T00:00:00.000Z", "board": "alpha", "actor": person,
                                    "payload": {}, "message": msg})
                self.cond.notify_all()
                return 201, {}, {"ref": f"test:alpha:{msg['id']}", "message": msg, "cursor": self.cursor(n)}
        return 404, {}, error("route_not_found", f"no route {method} {url.path}")

    def production(self, method, path, token):
        """Without test mode: authentication first (R-PREC-1), then every /test/* path is an unknown path."""
        status, headers, body = self._production(method, path, token)
        if path.startswith("/test/"):
            headers = dict(headers)
            if self.fence_supported:
                headers["Waystone-Contract-Supported"] = self.fence_supported
            if self.fence_no_www and status == 401:
                headers.pop("WWW-Authenticate", None)
        return status, headers, body

    def _production(self, method, path, token):
        if token is None and self.two_challenges:
            return 401, [("WWW-Authenticate", 'Basic realm="x"'), ("WWW-Authenticate", "Bearer")], error(
                "unauthenticated", "a bearer token is required")
        if token is None:
            return 401, {"WWW-Authenticate": "Bearer"}, error("unauthenticated", "a bearer token is required")
        if token != self.probe:
            return 401, {"WWW-Authenticate": 'Bearer error="invalid_token"'}, error("unauthenticated",
                                                                                    "this token is not accepted")
        if self.broken_fence and path == "/test/reset":
            return 403, {}, error("forbidden", "test mode is off")
        return 404, {}, error("route_not_found", f"no route {method} {path}")

    @staticmethod
    def cursor(n):
        return f"c{n:010d}"
