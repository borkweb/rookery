"""The rule-test machinery: the kit's request and answer checks, the race probes, the --area switch and the order of
the run-wide tests."""
import argparse
import os
import shutil
import tempfile
import unittest
from unittest import mock

from live_double import LiveDouble
from support import SPEC, cli
from test_cli import Servers
from rookery_conformance.checks import ResponseChecker
from rookery_conformance.http import Client
from rookery_conformance.registry import PROBE_NAMES, SuiteTest
from rookery_conformance.rules import kit


def run_rule(fn, double, control="test-control-token-0000000000001", checker=None):
    """Run one rule function against a live double, as the CLI would. Returns its problems."""
    checker = checker or ResponseChecker(SPEC)
    ctx = {"spec": SPEC, "clients": {"test": Client(double.url)},
           "args": argparse.Namespace(control_token=control), "check": checker.check, "checker": checker}
    kit.rule("R-DEMO-1 (demo)")(fn)
    return kit.TESTS.pop().fn(ctx)


class Kit(unittest.TestCase):
    def setUp(self):
        self.double = LiveDouble()

    def tearDown(self):
        self.double.close()

    def test_a_request_body_that_breaks_its_schema_stops_the_test_as_a_suite_bug(self):
        def fn(r):
            r.reset()
            r.post(channel="Bad Channel!")
        problems = run_rule(fn, self.double)
        self.assertEqual(len(problems), 1, problems)
        self.assertTrue(problems[0].startswith("suite bug: the body of POST /boards/alpha/messages breaks its request "
                                               "schema: /channel: "), problems)

    def test_an_answer_that_breaks_its_declared_schema_is_a_problem(self):
        self.double.meta_override = {"contract": {"minimum": "0.2.0"}}

        def fn(r):
            r.get("/meta", who=None, version=None)
        problems = run_rule(fn, self.double)
        self.assertTrue(problems, problems)
        self.assertTrue(all(p.startswith("GET /meta: body vs sync.yaml GET /meta 200: ") for p in problems), problems)

    def test_a_route_the_server_does_not_serve_stops_the_test_with_one_line(self):
        def fn(r):
            r.reset()
            r.task(channel="q/x")
            r.fail("not reached")
        self.assertEqual(run_rule(fn, self.double),
                         ["route not served: task create on alpha/q/x: POST /boards/alpha/tasks answered 404 "
                          "route_not_found, expected 201"])

    def test_a_part_that_stops_does_not_stop_the_next(self):
        def fn(r):
            r.reset()
            r.part("first", lambda: r.task(channel="q/x"))
            r.part("second", lambda: r.fail("reached"))
        problems = run_rule(fn, self.double)
        self.assertEqual(problems, ["first: route not served: task create on alpha/q/x: POST /boards/alpha/tasks "
                                    "answered 404 route_not_found, expected 201", "second: reached"])

    def test_a_run_wide_test_fails_when_the_run_checked_nothing_of_its_kind_or_found_a_problem(self):
        def wide(r):
            kit.run_wide(r, "R-TIME-1", ["timestamp"], "timestamps")

        checker = ResponseChecker(SPEC)
        self.assertEqual(run_rule(wide, self.double, checker=checker),
                         ["this run checked no timestamps: {'timestamp': 0}"])

        def post(r):
            r.reset()
            r.post()
        self.assertEqual(run_rule(post, self.double, checker=checker), [])
        self.assertEqual(run_rule(wide, self.double, checker=checker), [])
        checker.found["R-TIME-1"] += 1
        self.assertEqual(run_rule(wide, self.double, checker=checker),
                         ["1 R-TIME-1 problems in this run, each printed with its fixture or test; checked "
                          "{'timestamp': 1}"])


class RuleLoop(unittest.TestCase):
    def test_race_tests_get_both_probes_area_selects_and_run_wide_tests_come_last(self):
        order = []
        tests = [
            SuiteTest("R-TIME-1 (demo) run-wide", "rule", "test", lambda ctx: order.append("last") or [], area="core",
                      last=True),
            SuiteTest("R-EVT-3 (demo) a race test", "rule", "test", lambda ctx: order.append("race") or [],
                      area="core", race=True),
            SuiteTest("R-MSG-3 (demo) another area", "rule", "test", lambda ctx: order.append("other") or [],
                      area="messages"),
            SuiteTest("R-ID-1 (demo) plain", "rule", "test", lambda ctx: order.append("plain") or [], area="core"),
        ]
        s = Servers(only=["meta"])
        try:
            with mock.patch("rookery_conformance.cli.RULE_TESTS", tests):
                code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url, "--fixture", "meta",
                                 "--area", "core"])
        finally:
            s.close()
        self.assertEqual(code, 0, "\n".join(out))
        self.assertEqual(order, ["race", "plain", "last"])
        at = out.index("PASS R-EVT-3 (demo) a race test")
        self.assertEqual(out[at - 2:at], [f"PASS {name}, before rule test R-EVT-3" for name in PROBE_NAMES])
        self.assertNotIn("PASS R-MSG-3 (demo) another area", out)
        self.assertIn("--area selects a subset of the rule tests", out[-2])
        self.assertEqual(out[-1], "NOT A CONFORMANCE CLAIM")


    def demo_tests(self, ran):
        def t(name, area):
            return SuiteTest(name, "rule", "test", lambda ctx: ran.append(name.split(" ")[0]) or [], area=area)
        return [t("R-ID-1 (demo) one", "core"), t("R-ID-10 (demo) ten", "core"), t("R-MSG-3 (demo) three", "messages"),
                t("R-EVT-2 (demo) two", "core")]

    def rules_file(self, text):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        path = os.path.join(tmp, "rules.txt")
        with open(path, "w") as f:
            f.write(text)
        return path

    def test_rule_and_rules_file_select_rule_tests_by_exact_id_and_name_the_filter(self):
        ran = []
        path = self.rules_file("# the rule tests this part serves\n\nR-MSG-3  # messages\n")
        s = Servers(only=["meta"])
        try:
            with mock.patch("rookery_conformance.cli.RULE_TESTS", self.demo_tests(ran)):
                code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url, "--fixture", "meta",
                                 "--rule", "R-ID-1", "--rules-file", path])
        finally:
            s.close()
        self.assertEqual(code, 0, "\n".join(out))
        self.assertEqual(ran, ["R-ID-1", "R-MSG-3"])
        self.assertIn("--rule selects a subset of the rule tests", out[-2])
        self.assertIn(f"--rules-file {path} selects a subset of the rule tests", out[-2])
        self.assertEqual(out[-1], "NOT A CONFORMANCE CLAIM")

    def test_an_id_with_no_rule_test_or_a_malformed_line_refuses_the_run(self):
        cases = [(["--rule", "R-NOPE-1"], "no rule test for ['R-NOPE-1']"),
                 (["--rules-file", self.rules_file("R-ID-1\nR-ID-1 R-MSG-3\n")],
                  "line 2 is not one rule ID: 'R-ID-1 R-MSG-3'"),
                 (["--rules-file", "/no/such/rules.txt"], "cannot read --rules-file /no/such/rules.txt")]
        for argv, want in cases:
            ran = []
            with mock.patch("rookery_conformance.cli.RULE_TESTS", self.demo_tests(ran)):
                code, out = cli(["--base-url", "http://127.0.0.1:9"] + argv)
            self.assertEqual(code, 2, out)
            self.assertTrue(out[0].startswith("REFUSED ") and want in out[0], out)
            self.assertEqual(ran, [])
