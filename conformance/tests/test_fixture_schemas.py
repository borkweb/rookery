"""Every recorded body passes what the OpenAPI documents declare for its operation: a fixture step's response against
the declared response of its status, and its JSON request body against the declared request body. The replayer
checks a step against the schema that the step names; a rule test checks a live answer against the declared one. A
declared schema that no recorded body can pass, such as a oneOf whose branches overlap, fails every correct server
there, so this test catches it in the contract.

A step that records no response body leaves the body to the contract (the replayer checks the live body against the
declared one), and a raw body is bytes, so neither has a recorded body to check. A request is checked against the
declared request body only when its step succeeds: a step that is refused may send a body that breaks the schema on
purpose (test-hold's 10,001 ms, test-mode-fence's empty reset), and names its own requestSchema for it."""
import json
import unittest

from support import SPEC, fixtures
from waystone_conformance.http import Response
from waystone_conformance.replay import check_declared
from waystone_conformance.spec import RAW_BODY


def recorded_response(rs):
    """The recorded response as the HTTP client gives it: a JSON body as its bytes."""
    return Response(rs["status"], list((rs.get("headers") or {}).items()), json.dumps(rs["body"]).encode(), 0.0, 0.0)


def problems_of(fx):
    """{step number: its problems}."""
    out = {}
    for n, st in enumerate(fx["steps"], 1):
        found = out.setdefault(n, [])
        rq, rs = st["request"], st["response"]
        label = f"{fx['id']} step {n} {rq['method']} {rq['path']}: "
        if "body" in rs and st.get("responseSchema") != RAW_BODY:
            check_declared(SPEC, rq["method"], rq["path"], recorded_response(rs), found, label + "response: ")
        body = rq.get("body")
        # A string body is raw bytes: a file, or JSON that is meant to be bad.
        if isinstance(body, (dict, list)) and rs["status"] < 400:
            schema = SPEC.openapi.request_schema(rq["method"], rq["path"])
            if schema is not None:
                found += [f"{label}request: {e}" for e in SPEC.errors_for(schema, body)]
    return {n: ps for n, ps in out.items() if ps}


class RecordedBodiesPassTheirDeclaredSchemas(unittest.TestCase):
    def test_every_recorded_body_passes_its_declared_schema(self):
        found = [p for fx in fixtures() for ps in problems_of(fx).values() for p in ps]
        self.assertEqual(found, [])
