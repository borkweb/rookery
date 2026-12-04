"""Schema validation reads a contract `$` as tools/check-spec.py does, and the response checker runs on every body."""
import ast
import os
import unittest

from support import SPEC
from waystone_conformance.checks import ResponseChecker
from waystone_conformance.spec import end_only
from jsonschema import Draft202012Validator

CHECK_SPEC = os.path.join(os.path.dirname(SPEC.dir), "tools", "check-spec.py")


def check_spec_end_only():
    """tools/check-spec.py's own end_only, read from its source without running the script."""
    with open(CHECK_SPEC) as f:
        tree = ast.parse(f.read())
    fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "end_only")
    scope = {}
    exec(compile(ast.Module(body=[fn], type_ignores=[]), CHECK_SPEC, "exec"), scope)
    return scope["end_only"]


class EndOnlyDollar(unittest.TestCase):
    def test_the_suite_wraps_patterns_as_check_spec_does(self):
        theirs = check_spec_end_only()
        for p in ["^abc$", "^a\\$", "^a\\\\$", "abc", "^[a-z]+(\\.[a-z_]+)+$", "$", "^x\\\\\\$"]:
            self.assertEqual(end_only(p), theirs(p), p)

    def test_a_final_newline_fails_a_contract_pattern(self):
        schema = {"type": "string", "pattern": "^abc$"}
        self.assertTrue(Draft202012Validator(schema).is_valid("abc\n"), "plain Python re lets $ match before a newline")
        self.assertTrue(SPEC.errors("ids.schema.json#/$defs/boardName", "abc") == [])
        self.assertTrue(SPEC.errors("ids.schema.json#/$defs/boardName", "abc\n"), "abc\\n must fail ^...$")
        self.assertTrue(SPEC.errors("ids.schema.json#/$defs/cursor", "c0000000001\n"))


class CrossCuttingChecks(unittest.TestCase):
    def setUp(self):
        self.c = ResponseChecker(SPEC)
        self.msg = {"id": "msg_aaaaaaaa", "channel": "c", "text": "t", "re": None, "replyTo": None, "by": "alice",
                    "labels": {}, "reactions": {}, "attachments": [], "blocks": [], "from": None, "noSync": True,
                    "revision": 1, "createdAt": "2030-01-01T00:00:00.000Z"}

    def rules(self, body):
        return {p.split(":")[0] for p in self.c.check(body)}

    def test_a_clean_body_passes(self):
        self.assertEqual(self.c.check({"message": self.msg, "cursor": "c1"}), [])

    def test_each_rule_is_caught(self):
        self.assertEqual(self.rules({"message": {**self.msg, "extra": 1}}), {"R-MSG-1", "R-VER-12"})
        self.assertEqual(self.rules({"cursor": 7}), {"R-TIME-3"})
        self.assertEqual(self.rules({"message": {**self.msg, "createdAt": "2030-01-01T00:00:00+00:00"}}),
                         {"R-TIME-1", "R-VER-12"})
        self.assertIn("R-EVT-11", self.rules({"events": [{"cursor": "c1", "type": "no.such", "createdAt":
                                                          "2030-01-01T00:00:00Z", "board": "a", "actor": "a",
                                                          "payload": {}}]}))
        self.assertEqual(self.rules({"task": {"state": "ready", "x": 1}}), {"R-VER-12"})

    def test_user_data_is_not_read_as_records(self):
        # A user schema's definition and a block's data are the person's own JSON: a property named task or cursor
        # there is not a task view or a cursor.
        user = {"type": "object", "properties": {"task": {"type": "object"}, "cursor": {"type": "integer"}}}
        block = {"schema": "rec", "version": 1, "data": {"task": {"x": 1}, "cursor": 5, "message": {"y": 2}}}
        self.assertEqual(self.c.check({"schemas": [{"name": "rec", "version": 1, "description": None,
                                                    "definition": user}]}), [])
        self.assertEqual(self.c.check({"message": {**self.msg, "blocks": [block]}}), [])
        tool = {"name": "waystone_card", "description": "x", "inputSchema": {"properties": {"task": {"type": "string"},
                                                                                            "blocks": {"type": "array"}}}}
        self.assertEqual(self.c.check({"jsonrpc": "2.0", "id": 2, "result": {"tools": [tool]}}), [])

    def test_a_data_or_definition_key_elsewhere_is_walked(self):
        # Only the places that hold the person's JSON are skipped, so a record under such a key elsewhere is checked.
        self.assertEqual(self.rules({"data": {"task": {"state": "ready", "x": 1}}}), {"R-VER-12"})
        self.assertEqual(self.rules({"result": {"definition": {"cursor": 7}}}), {"R-TIME-3"})
        self.assertEqual(self.rules({"inputSchema": {"task": {"state": "ready", "x": 1}}}), {"R-VER-12"})
        self.assertEqual(self.c.check({"jsonrpc": "2.0", "id": 1, "error": {"code": -32001, "message": "x",
                                                                          "data": {"cursor": 7}}}), [])

    def test_every_recorded_body_passes(self):
        import copy
        import json
        from waystone_conformance.replay import parse_embedded
        from support import fixtures
        n = 0
        for fx in fixtures():
            for st in fx["steps"]:
                body = copy.deepcopy(st["response"].get("body"))
                if isinstance(body, (dict, list)):
                    body, _ = parse_embedded(body, st.get("embeddedJson", []), [], "")
                    self.assertEqual(self.c.check(body), [], f"{fx['id']} {st['name']}: {json.dumps(body)[:200]}")
                    n += 1
        self.assertGreater(n, 250)


class StrictJson(unittest.TestCase):
    def test_a_number_too_large_to_be_finite_is_not_i_json(self):
        from waystone_conformance.http import JsonError, parse_json

        self.assertEqual(parse_json(b'{"a":1e300}'), {"a": 1e300})
        for text in (b'{"a":1e400}', b'{"a":-1e400}', b'[1e999]'):
            with self.assertRaises(JsonError, msg=text):
                parse_json(text)
