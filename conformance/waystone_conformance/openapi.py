"""What the OpenAPI documents say about one response: spec/openapi/sync.yaml and mcp.yaml.

The replayer asks this module about a response that the recording does not describe: a response in a `parallel` step
whose status differs from the recorded one, and a step whose recording has no body. For an operation (method and path
template) and a status, `response()` says whether the contract gives that response a JSON body, and with which schema,
or says that it has no body.
"""
import os
import re

import yaml

from .spec import BASE

SCHEMA_REF = re.compile(r"^\.\./schemas/")
NO_BODY = re.compile(r"\bno body\b", re.I)


class Declared:
    """One declared response.

    - `kind` is `schema` (a JSON body with `schema`), `empty` (the contract says there is no body) or `open` (the
      contract declares no content and says nothing more, so the suite checks no body).
    - `where` names the operation and status, for messages.
    """

    def __init__(self, kind, where, schema=None, error_body=False):
        self.kind = kind
        self.where = where
        self.schema = schema
        self.error_body = error_body


def _absolute(node):
    """The schema with every `../schemas/` reference made absolute under BASE."""
    if isinstance(node, dict):
        out = {}
        for k, v in node.items():
            if k == "$ref" and isinstance(v, str) and SCHEMA_REF.match(v):
                out[k] = BASE + SCHEMA_REF.sub("", v)
            else:
                out[k] = _absolute(v)
        return out
    if isinstance(node, list):
        return [_absolute(v) for v in node]
    return node


class OpenApi:
    def __init__(self, spec_dir):
        self.docs = []
        for name in ("sync.yaml", "mcp.yaml"):
            with open(os.path.join(spec_dir, "openapi", name)) as f:
                self.docs.append((name, yaml.safe_load(f)))
        self.routes = []  # (literal segment count, regex, doc name, doc, template)
        for name, doc in self.docs:
            for template in doc.get("paths", {}):
                rx = "^" + re.sub(r"\\\{[^}]+\\\}", "[^/]+", re.escape(template)) + "$"
                literal = len([s for s in template.split("/") if s and not s.startswith("{")])
                self.routes.append((literal, re.compile(rx), name, doc, template))
        self.routes.sort(key=lambda r: -r[0])

    def operation(self, method, path):
        """(doc name, doc, template, operation) for a request path relative to the base URL, or None."""
        bare = path.split("?", 1)[0]
        for _, rx, name, doc, template in self.routes:
            if rx.match(bare):
                op = doc["paths"][template].get(method.lower())
                if op is not None:
                    return name, doc, template, op
        return None

    def response(self, method, path, status):
        """The Declared response for a request and a status, or None when the contract has no such response."""
        found = self.operation(method, path)
        if found is None:
            # An unknown path: every sync error answers with the error body (the Error response).
            name, doc = self.docs[0]
            if status < 400:
                return None
            resp, where = doc["components"]["responses"]["Error"], f"{method} {path.split('?')[0]} (no operation)"
        else:
            name, doc, template, op = found
            responses = op.get("responses", {})
            key = str(status)
            if key not in responses:
                key = f"{str(status)[0]}XX" if f"{str(status)[0]}XX" in responses else "default"
            if key not in responses:
                return None
            resp = self._ref(doc, responses[key])
            where = f"{name} {method} {template} {key}"
        if method == "HEAD" or status in (204, 304):
            return Declared("empty", where)
        content = (resp.get("content") or {}).get("application/json")
        if content is None:
            if NO_BODY.search(resp.get("description") or ""):
                return Declared("empty", where)
            return Declared("open", where)
        schema = _absolute(content.get("schema") or {})
        return Declared("schema", where, schema, schema.get("$ref") == BASE + "error.schema.json")

    def request_schema(self, method, path):
        """The JSON request body schema of the operation, with absolute references, or None when it declares none."""
        found = self.operation(method, path)
        if found is None:
            return None
        _, doc, _, op = found
        body = self._ref(doc, op.get("requestBody") or {})
        content = (body.get("content") or {}).get("application/json")
        return _absolute(content["schema"]) if content and content.get("schema") else None

    @staticmethod
    def _ref(doc, node):
        while isinstance(node, dict) and isinstance(node.get("$ref"), str) and node["$ref"].startswith("#/"):
            target = doc
            for part in node["$ref"][2:].split("/"):
                target = target[part]
            node = target
        return node


def error_codes(spec_dir):
    """{status: [codes]} from the table of spec/rules/errors.md."""
    out = {}
    with open(os.path.join(spec_dir, "rules", "errors.md")) as f:
        for line in f:
            m = re.match(r"^\| `([a-z0-9_]+)` \| (\d{3}) \|", line)
            if m:
                out.setdefault(int(m.group(2)), []).append(m.group(1))
    return out
