"""The checks that apply to every response body, in fixtures and in rule tests alike:

- R-VER-12: each closed record (the message, the claim, the task view and the blocks) validates against its closed schema;
- R-MSG-1: each message has exactly the 14 message keys;
- R-EVT-11: each event validates against event.schema.json and has a known type;
- R-TIME-1: each timestamp field is an RFC 3339 UTC string with a Z suffix;
- R-TIME-3: each cursor is a string.

A record is found by the key that holds it, as the schemas name it: `message` and `replies` hold messages, `claim` and
`participants` hold claims, `task` holds a task view, `blocks` holds blocks and `events` holds events. Only objects are
checked under these keys, because an error body's `message` is a string.

The walk does not enter the person's own JSON, found by its place: the `data` of a block (an item of `blocks`), the
`definition` of a user schema (the body of a schema read, `schema` of a create result, an item of `schemas`) and the
`data` of a JSON-RPC `error`, which is an error body. A property named `task` or `cursor` there is not a record. A key
named `data` or `definition` anywhere else is walked.
"""
import re
from collections import Counter

from .spec import BASE

MESSAGE_KEYS = sorted(["id", "channel", "text", "re", "replyTo", "by", "labels", "reactions", "attachments", "blocks",
                       "from", "noSync", "revision", "createdAt"])
RECORDS = {
    "message": "message.schema.json",
    "replies": "message.schema.json",
    "claim": "claim.schema.json",
    "participants": "claim.schema.json",
    "task": "task.schema.json",
    "blocks": "block.schema.json",
    "events": "event.schema.json",
}
TIMESTAMP_REF = "ids.schema.json#/$defs/timestamp"
# Where JSON that holds no records sits: the person's own JSON, and the input schemas of an MCP tools/list, whose
# properties are named after the arguments, such as task or blocks. (key, a pattern of the path of the object that
# holds it).
USER_DATA = [("data", re.compile(r"/blocks/\d+$")), ("data", re.compile(r"(^|/)error$")),
             ("definition", re.compile(r"^$|(^|/)schema$|/schemas/\d+$")),
             ("inputSchema", re.compile(r"^/result/tools/\d+$"))]


def user_data(path, key):
    return any(key == k and rx.search(path) for k, rx in USER_DATA)


def _refs(node):
    out = []
    if isinstance(node, dict):
        if "$ref" in node:
            out.append(node["$ref"])
        for k in ("anyOf", "oneOf"):
            for x in node.get(k, []):
                out += _refs(x)
    return out


def timestamp_keys(spec):
    """Every property name that a schema types as a timestamp."""
    keys = set()

    def walk(node):
        if isinstance(node, dict):
            props = node.get("properties")
            if isinstance(props, dict):
                for k, v in props.items():
                    if any(r.endswith(TIMESTAMP_REF) or r == "#/$defs/timestamp" for r in _refs(v)):
                        keys.add(k)
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    for doc in spec.schemas.values():
        walk(doc)
    return keys


class ResponseChecker:
    def __init__(self, spec):
        self.spec = spec
        self.ts_keys = timestamp_keys(spec)
        self.event_types = set(spec.schemas[BASE + "event.schema.json"]["$defs"]["type"]["enum"])
        # What this run checked, for the run-wide tests: response bodies, records by key, timestamps and cursors, and
        # the problems found, by rule.
        self.seen = Counter()
        self.found = Counter()

    def check(self, body):
        """Problems in one parsed response body, each as a line that names its rule."""
        problems = self._check(body)
        self.seen["body"] += 1
        for p in problems:
            self.found[p.split(":", 1)[0]] += 1
        return problems

    def _check(self, body):
        problems = []

        def walk(node, path):
            if isinstance(node, dict):
                for k, v in node.items():
                    if user_data(path, k):
                        continue
                    p = f"{path}/{k}"
                    if k == "cursor":
                        self.seen["cursor"] += 1
                    if k in self.ts_keys and isinstance(v, str):
                        self.seen["timestamp"] += 1
                    if k == "cursor" and not isinstance(v, str):
                        problems.append(f"R-TIME-3: {p} is {type(v).__name__}, not a string")
                    if k in self.ts_keys and isinstance(v, str):
                        for e in self.spec.errors(TIMESTAMP_REF, v):
                            problems.append(f"R-TIME-1: {p}: {e.split(': ', 1)[-1]}")
                    if k in RECORDS:
                        items = list(enumerate(v)) if isinstance(v, list) and k in ("replies", "participants", "blocks",
                                                                                    "events") else [(None, v)]
                        for i, item in items:
                            if not isinstance(item, dict):
                                continue
                            ip = p if i is None else f"{p}/{i}"
                            self._record(k, ip, item, problems)
                    walk(v, p)
            elif isinstance(node, list):
                for i, v in enumerate(node):
                    walk(v, f"{path}/{i}")

        walk(body, "")
        return problems

    def _record(self, key, path, item, problems):
        schema = RECORDS[key]
        self.seen[schema] += 1
        if schema == "message.schema.json":
            keys = sorted(item)
            if keys != MESSAGE_KEYS:
                extra = sorted(set(keys) - set(MESSAGE_KEYS))
                missing = sorted(set(MESSAGE_KEYS) - set(keys))
                problems.append(f"R-MSG-1: {path} has extra keys {extra} and lacks {missing}")
        rule = "R-EVT-11" if schema == "event.schema.json" else "R-VER-12"
        if schema == "event.schema.json" and item.get("type") not in self.event_types:
            problems.append(f"R-EVT-11: {path}/type {item.get('type')!r} is not a known event type")
        for e in self.spec.errors(schema, item):
            where, msg = e.split(": ", 1)
            problems.append(f"{rule}: {path}{'' if where == '/' else where}: {msg} ({schema})")
