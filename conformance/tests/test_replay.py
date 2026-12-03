"""The replayer against the randomizing replay double: every fixture passes (C5), every fixture-schema key is handled and an
unknown key stops the run (C3)."""
import copy
import unittest
from unittest import mock

from double import ReplayDouble
from support import SEED, SPEC, fixture, fixtures, replay
from rookery_conformance import replay as R
from rookery_conformance.spec import BASE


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
