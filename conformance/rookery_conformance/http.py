"""A small HTTP client for the suite. Each request opens its own connection, so parallel requests never share one, and the
client adds no header of its own beyond Host, Content-Length and Accept-Encoding: identity."""
import http.client
import json
import socket
import time
import urllib.parse


class HttpError(Exception):
    """The request could not be sent or its answer could not be read."""


class Response:
    def __init__(self, status, headers, body, sent_at, done_at):
        self.status = status
        self.header_list = headers  # [(name, value)] in the order received
        self.body = body  # bytes
        self.sent_at = sent_at
        self.done_at = done_at

    def header(self, name):
        """The value of a header, case-insensitive; repeated fields are joined with ", "; None when absent."""
        vals = [v for k, v in self.header_list if k.lower() == name.lower()]
        return ", ".join(vals) if vals else None

    def header_values(self, name):
        """Each field line of a header, case-insensitive, in the order received."""
        return [v for k, v in self.header_list if k.lower() == name.lower()]

    def has_header(self, name):
        return any(k.lower() == name.lower() for k, _ in self.header_list)

    def json(self):
        return parse_json(self.body)


class JsonError(ValueError):
    pass


def _no_constant(name):
    raise JsonError(f"{name} is not JSON")


def _no_duplicates(pairs):
    out = {}
    for k, v in pairs:
        if k in out:
            raise JsonError(f"duplicate key {k!r}")
        out[k] = v
    return out


def _check_surrogates(node):
    if isinstance(node, str):
        if any(0xD800 <= ord(c) <= 0xDFFF for c in node):
            raise JsonError("a lone surrogate in a string")
    elif isinstance(node, list):
        for v in node:
            _check_surrogates(v)
    elif isinstance(node, dict):
        for k, v in node.items():
            _check_surrogates(k)
            _check_surrogates(v)


def _finite(text):
    value = float(text)
    if value != value or value in (float("inf"), float("-inf")):
        raise JsonError(f"{text} is not a finite number")
    return value


def parse_json(data):
    """Parse a server's JSON as I-JSON (RFC 7493): UTF-8, no duplicate key, no lone surrogate, no NaN or Infinity,
    and no number so large that it is not finite, such as 1e400."""
    if isinstance(data, bytes):
        try:
            data = data.decode("utf-8")
        except UnicodeDecodeError as e:
            raise JsonError(f"not UTF-8: {e}") from None
    try:
        doc = json.loads(data, object_pairs_hook=_no_duplicates, parse_constant=_no_constant,
                         parse_float=_finite)
    except JsonError:
        raise
    except ValueError as e:
        raise JsonError(str(e)) from None
    _check_surrogates(doc)
    return doc


class Client:
    def __init__(self, base_url, timeout=30.0):
        u = urllib.parse.urlsplit(base_url)
        if u.scheme not in ("http", "https") or not u.hostname:
            raise ValueError(f"not an http or https URL: {base_url!r}")
        self.base_url = base_url
        self.scheme = u.scheme
        self.host = u.hostname
        self.port = u.port
        self.prefix = u.path.rstrip("/")
        self.timeout = timeout

    def connect(self, timeout=None):
        cls = http.client.HTTPSConnection if self.scheme == "https" else http.client.HTTPConnection
        return cls(self.host, self.port, timeout=timeout or self.timeout)

    def send(self, method, path, headers=None, body=None, timeout=None):
        """Send one request and read the whole answer. path is relative to the base URL, query string included."""
        conn = self.connect(timeout)
        try:
            return self.finish(conn, *self.start(conn, method, path, headers, body))
        finally:
            conn.close()

    def start(self, conn, method, path, headers=None, body=None):
        """Send the request on conn and return (method, sent_at). Read the answer with finish()."""
        sent_at = time.monotonic()
        try:
            conn.putrequest(method, self.prefix + path, skip_accept_encoding=True)
            conn.putheader("Accept-Encoding", "identity")
            for k, v in (headers or {}).items():
                conn.putheader(k, v)
            if body is not None or method in ("POST", "PUT", "PATCH"):
                conn.putheader("Content-Length", str(len(body or b"")))
            conn.endheaders(body or None)
        except (OSError, http.client.HTTPException) as e:
            raise HttpError(f"{method} {path}: {e.__class__.__name__}: {e}") from None
        return method, sent_at

    def finish(self, conn, method, sent_at):
        try:
            r = conn.getresponse()
            data = r.read() if method != "HEAD" else b""
            return Response(r.status, r.getheaders(), data, sent_at, time.monotonic())
        except (OSError, http.client.HTTPException, socket.timeout) as e:
            raise HttpError(f"{e.__class__.__name__}: {e}") from None


def json_body(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
