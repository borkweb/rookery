"""The replayer against the randomizing replay double: every fixture passes, every fixture-schema key is handled and an
unknown key stops the run."""
import copy
import unittest
from unittest import mock

from double import ReplayDouble
from support import SEED, SPEC, fixture, fixtures, replay
from waystone_conformance import replay as R
from waystone_conformance.spec import BASE


class EveryFixturePasses(unittest.TestCase):
    def test_all_fixtures_pass_against_the_randomizing_double(self):
        double = ReplayDouble(SPEC, SEED)
        try:
            lines, failed = [], []
            for fx in fixtures():
                script = double.load(fx)
                status, issues, _ = replay(double, fx)
                changed = sum(1 for k, v in script.lit.map.items() if k != v)
                lines.append(f"{status} {fx['id']} ({changed} fresh server values, "
                             f"{sum(len(c) for c in script.perturb.values())} other variable values changed)")
                if status != "PASS":
                    failed.append((fx["id"], issues, double.mismatches[-3:]))
                double.queue.clear()
            print(f"\n    seed {SEED}: " + "\n    ".join(lines))
            self.assertEqual(failed, [])
            self.assertEqual(len(lines), 37)
        finally:
            double.close()

    def test_the_double_really_changes_server_values(self):
        double = ReplayDouble(SPEC, SEED)
        try:
            fx = fixture("post")
            script = double.load(fx)
            recorded = fx["steps"][1]["response"]["body"]["message"]["id"]
            self.assertIn(recorded, script.lit.map)
            self.assertNotEqual(script.lit.map[recorded], recorded)
            self.assertEqual(replay(double, fx)[0], "PASS")
            fx = fixture("mcp-initialize-and-call")
            script = double.load(fx)
            session = fx["steps"][1]["response"]["headers"]["Mcp-Session-Id"]
            self.assertEqual(script.lit.map[session[:8]], script.lit.map[session][:8], "derive follows the session")
            self.assertEqual(replay(double, fx)[0], "PASS")
        finally:
            double.close()

    def test_a_replayer_that_does_not_carry_captures_into_requests_fails(self):
        double = ReplayDouble(SPEC, SEED)
        try:
            fx = fixture("post")
            double.load(fx)
            real = R.Replayer.request_of
            # Requests go out as recorded; responses are still compared with the captures in place.
            with mock.patch.object(R.Replayer, "request_of",
                                   lambda self, st, subst, issues, label: real(self, st, R.Substitution(), issues, label)):
                status, issues, _ = replay(double, fx)
            self.assertEqual(status, "FAIL")
            self.assertTrue(any("599" in i for i in issues), issues)
            print("\n    " + "\n    ".join(issues))
        finally:
            double.close()


def schema_keys():
    s = SPEC.schemas[BASE + "fixture.schema.json"]
    step = s["$defs"]["step"]["properties"]
    return {
        "root": set(s["properties"]),
        "step": set(step),
        "request": set(step["request"]["properties"]),
        "response": set(step["response"]["properties"]),
        "sameAs": set(step["sameAs"]["properties"]),
        "derive": set(step["derive"]["additionalProperties"]["properties"]),
        "outcomes": set(step["outcomes"]["items"]["properties"]),
    }


class EveryKey(unittest.TestCase):
    def test_the_replayer_knows_exactly_the_schema_keys(self):
        k = schema_keys()
        self.assertEqual(R.ROOT_KEYS, k["root"])
        self.assertEqual(R.STEP_KEYS, k["step"])
        self.assertEqual(R.REQUEST_KEYS, k["request"])
        self.assertEqual(R.RESPONSE_KEYS, k["response"])
        self.assertEqual(R.SAME_AS_KEYS, k["sameAs"])
        self.assertEqual(R.DERIVE_KEYS, k["derive"])
        self.assertEqual(R.OUTCOME_KEYS, k["outcomes"])

    def test_the_fixtures_use_every_step_key(self):
        used = set()
        for fx in fixtures():
            for st in fx["steps"]:
                used |= set(st)
                used |= {"absentHeaders"} & set(st["response"])
        self.assertEqual(used - {"absentHeaders"}, R.STEP_KEYS)
        self.assertIn("absentHeaders", used)

    def test_an_unknown_key_stops_the_run(self):
        fx = copy.deepcopy(fixture("post"))
        fx["steps"][1]["ignoreThis"] = ["/message"]
        fx["steps"][2]["response"]["bodyLoose"] = True
        problems = R.vet(SPEC, fx, "post.json")
        self.assertTrue(any("unknown key 'ignoreThis'" in p for p in problems), problems)
        self.assertTrue(any("unknown key 'bodyLoose'" in p for p in problems), problems)

    def test_a_test_fixture_must_start_with_the_reset_and_frozen_clock(self):
        fx = copy.deepcopy(fixture("post"))
        fx["steps"][0]["request"]["body"]["clock"] = None
        self.assertTrue(any("must start with POST /test/reset" in p for p in R.vet(SPEC, fx, "post.json")))
        self.assertEqual([], R.vet(SPEC, fixture("test-mode-fence"), "test-mode-fence.json"))


class StepKeys(unittest.TestCase):
    def test_a_parallel_step_refuses_the_keys_it_would_ignore(self):
        fx = copy.deepcopy(fixture("claim-and-lose"))
        par = next(i for i, st in enumerate(fx["steps"]) if "parallel" in st)
        fx["steps"][par]["match"] = {"/reason": "^task_"}
        fx["steps"][par]["sameAs"] = {"step": 1, "pointers": ["/reason"]}
        fx["steps"][par]["embeddedJson"] = ["/message"]
        fx["steps"][par]["embeddedSchemas"] = {"/message": "error.schema.json"}
        problems = R.vet(SPEC, fx, "claim-and-lose.json")
        for k in R.PARALLEL_IGNORES:
            self.assertIn(f"claim-and-lose.json step {par}: {k} on a parallel step, which compares no single response",
                          problems)
        self.assertEqual(R.vet(SPEC, fixture("claim-and-lose"), "claim-and-lose.json"), [])


class FieldLines(unittest.TestCase):
    def test_match_headers_accepts_a_match_on_any_one_field_line(self):
        from waystone_conformance.http import Response

        st = fixture("test-mode-fence")["steps"][0]
        rec = st["response"]
        r = R.Replayer(SPEC, None, {})
        lines = [(k, v) for k, v in rec["headers"].items()]
        two = Response(401, lines + [("WWW-Authenticate", "Bearer"), ("WWW-Authenticate", 'Basic realm="x"')], b"", 0, 0)
        issues = []
        r.check_headers(rec, st, two, R.Substitution(), issues, "")
        self.assertEqual(issues, [])
        none = Response(401, lines + [("WWW-Authenticate", 'Basic realm="x"')], b"", 0, 0)
        r.check_headers(rec, st, none, R.Substitution(), issues, "")
        self.assertEqual(len(issues), 1, issues)
        self.assertIn("WWW-Authenticate", issues[0])


class ParallelLive(unittest.TestCase):
    def test_the_kept_response_and_body_come_from_one_answer(self):
        from waystone_conformance.http import HttpError, Response, json_body

        st = copy.deepcopy(fixture("test-hold")["steps"][2])
        st["outcomes"] = [{"count": 1, "status": 200}, {"count": 1, "status": 400}]
        st["parallel"] = 2
        answers = [HttpError("refused"), Response(200, [], json_body({"held": 2000}), 0, 0)]

        class Stub:
            def send(self, *a, **k):
                a = answers.pop(0)
                if isinstance(a, Exception):
                    raise a
                return a

        r = R.Replayer(SPEC, type("C", (), {"check": staticmethod(lambda b: [])})(), {})
        live = r.parallel_step(st, Stub(), ("POST", "/test/hold", {}, b"{}"), R.Substitution(), {}, [], "")
        self.assertEqual(live.resp.status, 200)
        self.assertEqual(live.body, {"held": 2000})


class McpReadsAndWrites(unittest.TestCase):
    """An MCP read's cursor is a position, as a GET's is; an MCP write's names its event (R-MCP-5, R-EVT-9)."""

    POINTER = "/result/content/0/text/cursor"

    @staticmethod
    def call(name, **arguments):
        return {"request": {"method": "POST", "path": "/mcp",
                            "body": {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                                     "params": {"name": name, "arguments": arguments}}},
                "variable": [McpReadsAndWrites.POINTER]}

    @staticmethod
    def answer(cursor):
        return {"jsonrpc": "2.0", "id": 2, "result": {"content": [{"type": "text", "text": {"cursor": cursor}}]}}

    def two_calls(self, first, second):
        """Both calls answer one live cursor, where the recording numbers them apart."""
        subst, issues = R.Substitution(), []
        R.Replayer.check_aliases(first, self.answer("c0000000500"), self.answer("7f3a-0001"), subst, issues, "")
        R.Replayer.check_aliases(second, self.answer("c0000000501"), self.answer("7f3a-0001"), subst, issues, "")
        return issues

    def test_two_reads_with_nothing_written_between_may_share_a_cursor(self):
        for first, second in [(self.call("waystone_events", boards=["alpha"]), self.call("waystone_events", boards=["alpha"])),
                              (self.call("waystone_read", board="alpha", channel="ci"),
                               self.call("waystone_tasks", op="list", board="alpha")),
                              (self.call("waystone_brief", repo="r"), self.call("waystone_inbox"))]:
            with self.subTest(first=first["request"]["body"]["params"]["name"]):
                self.assertEqual(self.two_calls(first, second), [])

    def test_two_writes_may_not_share_a_cursor(self):
        issues = self.two_calls(self.call("waystone_post", board="alpha", channel="ci", text="a"),
                                self.call("waystone_tasks", op="claim", board="alpha", id="msg_x"))
        self.assertEqual(issues, [f"variable {self.POINTER}: '7f3a-0001' again, where the recording has 'c0000000501'; "
                                  "it stood for 'c0000000500' before"])

    def test_the_tool_lists_match_the_contract(self):
        import json
        import os
        import yaml
        with open(os.path.join(SPEC.dir, "openapi", "mcp.yaml")) as f:
            tools = yaml.safe_load(f)["x-waystone-tools"]
        self.assertEqual(R.MCP_READ_TOOLS | R.MCP_WRITE_TOOLS, {t["name"] for t in tools})
        self.assertEqual(R.MCP_READ_TOOLS & R.MCP_WRITE_TOOLS, set())
        with open(os.path.join(SPEC.dir, "schemas", "mcp-tools", "waystone_tasks.schema.json")) as f:
            ops = json.load(f)
        self.assertLessEqual(R.MCP_READ_OPS["waystone_tasks"], set(ops["properties"]["op"]["enum"]))


class CaptureFeedsRepeatRule(unittest.TestCase):
    """A captured ID counts for the repeat rule even when its pointer is not `variable`."""

    def test_a_later_id_that_repeats_a_captured_one_fails(self):
        r = R.Replayer.__new__(R.Replayer)
        subst, recorded, issues = R.Substitution(), {}, []
        first = {"request": {"method": "POST", "path": "/boards/alpha/messages"}, "capture": {"m": "/message/id"}}
        r.capture(first, {"message": {"id": "msg_A"}}, {}, {"message": {"id": "msg_live_1"}}, None, subst, recorded,
                  issues, "")
        self.assertEqual(issues, [])
        second = {"request": {"method": "POST", "path": "/boards/alpha/messages"}, "variable": ["/message/id"]}
        R.Replayer.check_aliases(second, {"message": {"id": "msg_B"}}, {"message": {"id": "msg_live_1"}}, subst, issues,
                                 "")
        self.assertEqual(issues, ["variable /message/id: 'msg_live_1' again, where the recording has 'msg_B'; "
                                  "it stood for 'msg_A' before"])
