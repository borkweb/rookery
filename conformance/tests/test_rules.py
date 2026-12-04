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
from task_double import TaskDouble
from test_cli import Servers
from waystone_conformance.checks import ResponseChecker
from waystone_conformance.http import Client
from waystone_conformance.registry import PROBE_NAMES, SuiteTest
from waystone_conformance.rules import kit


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
            with mock.patch("waystone_conformance.cli.RULE_TESTS", tests):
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
            with mock.patch("waystone_conformance.cli.RULE_TESTS", self.demo_tests(ran)):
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
            with mock.patch("waystone_conformance.cli.RULE_TESTS", self.demo_tests(ran)):
                code, out = cli(["--base-url", "http://127.0.0.1:9"] + argv)
            self.assertEqual(code, 2, out)
            self.assertTrue(out[0].startswith("REFUSED ") and want in out[0], out)
            self.assertEqual(ran, [])


class TaskRules(unittest.TestCase):
    """Rule tests that need tasks, against a transport double: a right answer passes and a wrong one fails."""

    def run_on(self, fn, double):
        checker = ResponseChecker(SPEC)
        ctx = {"spec": SPEC, "clients": {"test": double},
               "args": argparse.Namespace(control_token="test-control-token-0000000000001"),
               "check": checker.check, "checker": checker}
        kit.rule("R-DEMO-1 (demo)")(fn)
        return kit.TESTS.pop().fn(ctx)

    def test_r_idem_8_wants_the_task_created_cursor_on_a_replay(self):
        from waystone_conformance.rules import core_idem

        self.assertEqual(self.run_on(core_idem.idem_8, TaskDouble()), [])
        problems = self.run_on(core_idem.idem_8, TaskDouble(replay_stored=True))
        self.assertEqual(len(problems), 1, problems)
        self.assertTrue(problems[0].startswith("the replay's cursor (the task.created cursor): 'c0000000004', expected "
                                               "'c0000000003'"), problems)

    def test_r_prec_6_counts_a_route_not_served_as_a_failure_of_its_cell(self):
        from waystone_conformance.rules import core_prec

        cells = {"claim": {"waiting": "task_waiting"}, "renew": {"ready": "claim_lost"}}
        with mock.patch.dict(core_prec.ERRORS, cells, clear=True), \
                mock.patch.object(core_prec, "prec_1_requests", lambda: []):
            self.assertEqual(self.run_on(core_prec.prec_6, TaskDouble()), [])
            problems = self.run_on(core_prec.prec_6, TaskDouble(bugs={"ops_not_served"}))
        self.assertEqual(len(problems), 2, problems)
        self.assertTrue(problems[0].startswith("claim on a waiting task: route not served: "), problems)
        self.assertIn("answered 404 route_not_found, expected 409", problems[0])
        self.assertTrue(problems[1].startswith("renew on a ready task: route not served: "), problems)


class Filters(unittest.TestCase):
    """The rule filters against --fixtures-only, empty files and the server checks' IDs."""

    def rules_file(self, text, folder="rules"):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        os.mkdir(os.path.join(tmp, folder))
        path = os.path.join(tmp, folder, "rules.txt")
        with open(path, "w") as f:
            f.write(text)
        return path

    def demo(self, ran):
        return [SuiteTest("R-ID-1 (demo) one", "rule", "test", lambda ctx: ran.append("R-ID-1") or [], area="core")]

    def test_fixtures_only_with_a_rule_filter_is_a_usage_error(self):
        for extra in (["--rule", "R-ID-1"], ["--rules-file", self.rules_file("R-ID-1\n")], ["--area", "core"]):
            ran = []
            with mock.patch("waystone_conformance.cli.RULE_TESTS", self.demo(ran)):
                code, out = cli(["--base-url", "http://127.0.0.1:9", "--fixtures-only"] + extra)
            self.assertEqual(code, 2, out)
            self.assertEqual(out, [f"usage: --fixtures-only runs no rule test, so it cannot take {extra[0]}"])
            self.assertEqual(ran, [])

    def test_a_rules_file_that_names_no_rule_id_is_refused(self):
        path = self.rules_file("# nothing yet\n\n")
        with mock.patch("waystone_conformance.cli.RULE_TESTS", self.demo([])):
            code, out = cli(["--base-url", "http://127.0.0.1:9", "--rules-file", path])
        self.assertEqual(code, 2, out)
        self.assertEqual(out[0], f"REFUSED --rules-file {path} names no rule ID")

    def test_the_ids_of_the_server_checks_are_accepted_and_the_path_is_escaped(self):
        ran = []
        path = self.rules_file("R-TEST-1\nR-TEST-2\nR-TEST-9\nR-TEST-10\n", folder="a\nb")
        s = Servers(only=["meta"])
        try:
            with mock.patch("waystone_conformance.cli.RULE_TESTS", self.demo(ran)):
                code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url, "--fixture", "meta",
                                 "--rules-file", path])
        finally:
            s.close()
        self.assertEqual(code, 0, "\n".join(out))
        self.assertEqual(ran, [])
        self.assertTrue(any(line.startswith("PASS R-TEST-2 production start") for line in out))
        self.assertIn("--rules-file " + path.replace("\n", "\\n") + " selects a subset", out[-2])
        self.assertEqual(out[-1], "NOT A CONFORMANCE CLAIM")


class RunWideDetail(unittest.TestCase):
    def test_a_passing_run_wide_test_prints_its_counts(self):
        import io
        from waystone_conformance.cli import Out, run_check

        double = LiveDouble()
        try:
            checker = ResponseChecker(SPEC)

            def post(r):
                r.reset()
                r.post()
            run_rule(post, double, checker=checker)
            buf = io.StringIO()
            kit.rule("R-TIME-1 (demo) run-wide")(lambda r: kit.run_wide(r, "R-TIME-1", ["timestamp"], "timestamps"))
            wide = kit.TESTS.pop()
            ctx = {"spec": SPEC, "clients": {"test": Client(double.url)},
                   "args": argparse.Namespace(control_token="test-control-token-0000000000001"),
                   "check": checker.check, "checker": checker}
            run_check(Out(buf), wide.name, lambda: wide.fn(ctx))
        finally:
            double.close()
        self.assertEqual(buf.getvalue(), "PASS R-TIME-1 (demo) run-wide: checked {'timestamp': 1}\n")
