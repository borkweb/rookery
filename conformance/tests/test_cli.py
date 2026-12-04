"""The whole command against doubles: the output lines, the summary, the exit status, and the
`--without-capability shared-tasks` switch."""
import os
import shutil
import tempfile
import unittest
from unittest import mock

from double import ReplayDouble
from live_double import CAPABILITIES, LiveDouble, meta
from support import SEED, SPEC, cli, fixtures
from waystone_conformance.registry import PROBE_NAMES
from waystone_conformance.replay import is_race, is_shared

BASELINE = [c for c in CAPABILITIES if c != "shared-tasks"]
# The doubles serve the fixtures and the probes, not the routes of the real rule tests, so these runs have no rule
# tests unless a test supplies its own. test_rules.py checks the rule-test machinery.
NO_RULE_TESTS = mock.patch("waystone_conformance.cli.RULE_TESTS", [])


def setUpModule():
    NO_RULE_TESTS.start()


def tearDownModule():
    NO_RULE_TESTS.stop()


class Servers:
    """A test start and a production start. Each replays its fixtures in the CLI's order, from the first reset on, and
    a live double answers before and after them (the start-up checks, item 1, the fence and the probes)."""

    def __init__(self, without_shared=False, meta_lists_shared=False, only=None, live_test=None, live_prod=None):
        caps = CAPABILITIES if meta_lists_shared or not without_shared else BASELINE
        self.live_test = LiveDouble(capabilities=caps, **(live_test or {}))
        self.live_prod = LiveDouble(test_mode=False, capabilities=caps, **(live_prod or {}))
        drop = () if meta_lists_shared or not without_shared else ("shared-tasks",)
        self.test = ReplayDouble(SPEC, SEED, fallback=self.live_test, drop_capabilities=drop)
        self.prod = ReplayDouble(SPEC, SEED + 1, fallback=self.live_prod)
        for fx in fixtures():
            if (without_shared and is_shared(fx)) or (only and fx["id"] not in only):
                continue
            (self.prod if fx.get("start") == "production" else self.test).load(fx)

    def close(self):
        for d in (self.test, self.prod, self.live_test, self.live_prod):
            d.close()


class Cli(unittest.TestCase):
    def test_a_full_run_passes_and_claims_once_no_entry_is_pending(self):
        s = Servers()
        try:
            code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url])
        finally:
            s.close()
        self.assertEqual(code, 0, "\n".join(out))
        self.assertEqual([line for line in out if line.startswith("FAIL")], [])
        self.assertEqual(sum(line.startswith("PASS fixture ") for line in out), 37)
        self.assertEqual(sum(line.startswith("PASS R-TEST-2 production start") for line in out), 18)
        races = [fx["id"] for fx in fixtures() if is_race(fx)]
        self.assertEqual(sum(line.startswith("PASS R-TEST-9") for line in out), 2 + 2 * len(races))
        self.assertEqual(sum(line.startswith("PASS R-TEST-1") or line.startswith("PASS R-TEST-10") for line in out), 3)
        self.assertFalse(any(line.startswith("SKIP") for line in out))
        # Every coverage entry is tested (wave 4), so the run claims. The doubles run no rule test (NO_RULE_TESTS).
        self.assertTrue(out[-2].startswith("coverage: 300 Test lines"), out[-2])
        self.assertIn("(244 tested, 0 pending)", out[-2])
        self.assertRegex(out[-1], r"^CONFORMS to waystone contract \d+\.\d+\.\d+$")
        print("\n    " + "\n    ".join(out[:4] + ["..."] + out[-6:]))

    def test_without_shared_tasks_skips_exactly_the_shared_items(self):
        s = Servers(without_shared=True)
        try:
            code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url, "--fixtures-only",
                             "--without-capability", "shared-tasks"])
        finally:
            s.close()
        self.assertEqual(code, 0, "\n".join(out))
        skips = [line for line in out if line.startswith("SKIP")]
        # Expected: the 5 shared fixtures, and every recorded meta body that lists shared-tasks, found here from the
        # fixtures themselves (meta.json has two; control-token-scope and deprecation-warning read meta too).
        caps = f"expected {sorted(BASELINE)!r} instead"
        expected = []
        for fx in fixtures():
            if is_shared(fx):
                expected.append(f"SKIP (capability shared-tasks off) fixture {fx['id']}")
                continue
            for st in fx["steps"]:
                body = st["response"].get("body")
                if isinstance(body, dict) and "shared-tasks" in (body.get("capabilities") or []):
                    expected.append(f"SKIP (capability shared-tasks off) fixture {fx['id']} /capabilities compared "
                                    f"with the recording in step {st['name']!r}: {caps}")
        self.assertEqual(sorted(skips), sorted(expected))
        self.assertEqual(sum("fixture shared-" in line for line in skips), 5)
        self.assertEqual(sum("fixture meta /capabilities" in line for line in skips), 2)
        # The two other fixtures that read meta compare a capability list too, and the switch covers them.
        for fid in ("control-token-scope", "deprecation-warning"):
            self.assertTrue(any(f"fixture {fid} /capabilities" in line for line in skips), fid)
        self.assertEqual(sum(line.startswith("PASS fixture ") for line in out), 32)
        self.assertIn("capability shared-tasks off; --fixtures-only", out[-2])
        self.assertEqual(out[-1], "NOT A CONFORMANCE CLAIM")
        print("\n    " + "\n    ".join(skips + out[-4:]))

    def test_without_shared_tasks_a_meta_that_lists_it_fails(self):
        s = Servers(without_shared=True, meta_lists_shared=True, only=["meta"])
        try:
            code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url, "--fixtures-only",
                             "--without-capability", "shared-tasks", "--fixture", "meta"])
        finally:
            s.close()
        self.assertEqual(code, 1, "\n".join(out))
        self.assertIn("FAIL fixture meta", out)
        self.assertTrue(any(f"body /capabilities: {len(CAPABILITIES)} items, expected {len(BASELINE)}" in line for line in out), out)
        self.assertEqual(out[-1], "NOT A CONFORMANCE CLAIM")

    def test_a_missing_production_url_fails_the_production_items(self):
        s = Servers(only=["post", "test-mode-fence"])
        try:
            code, out = cli(["--base-url", s.test.url, "--fixtures-only", "--fixture", "post",
                             "--fixture", "test-mode-fence"])
        finally:
            s.close()
        self.assertEqual(code, 1, "\n".join(out))
        self.assertIn("PASS fixture post", out)
        self.assertIn("FAIL fixture test-mode-fence", out)
        self.assertIn("    start 'production' needs --production-url", out)

    def test_the_coverage_check_prints_the_counts_and_fails_on_a_new_test_line(self):
        tmp = tempfile.mkdtemp()
        try:
            beh = os.path.join(tmp, "behavior.md")
            shutil.copy(SPEC.behavior_path(), beh)
            code, out = cli(["--check-coverage", "--behavior", beh])
            self.assertEqual(code, 0, out)
            self.assertTrue(out[0].startswith("coverage: 300 Test lines"), out)
            with open(beh, "a") as f:
                f.write("\n**R-TEST-99** A new rule.\nTest: Something new.\n")
            code, out = cli(["--check-coverage", "--behavior", beh])
        finally:
            shutil.rmtree(tmp)
        self.assertEqual(code, 1, out)
        self.assertEqual(out, ["FAIL coverage: R-TEST-99: Test line 1 has no entry in coverage.json",
                               out[1], "RESULT FAIL"])
        print("\n    " + "\n    ".join(out))

    def test_a_rule_test_that_needs_shared_tasks_is_skipped_only_under_the_switch(self):
        from waystone_conformance.registry import SuiteTest

        ran = []
        demo = SuiteTest("R-SHARE-4 (demo) a shared rule test", "rule", "test", lambda ctx: ran.append(1) or [],
                         capability="shared-tasks")
        plain = SuiteTest("R-MSG-3 (demo) a plain rule test", "rule", "test", lambda ctx: ran.append(2) or [])
        outs = {}
        for switch in (False, True):
            s = Servers(without_shared=switch, only=["meta"])
            try:
                with mock.patch("waystone_conformance.cli.RULE_TESTS", [demo, plain]):
                    argv = ["--base-url", s.test.url, "--production-url", s.prod.url, "--fixture", "meta"]
                    code, outs[switch] = cli(argv + (["--without-capability", "shared-tasks"] if switch else []))
            finally:
                s.close()
            self.assertEqual(code, 0, "\n".join(outs[switch]))
        self.assertIn("PASS R-SHARE-4 (demo) a shared rule test", outs[False])
        self.assertIn("SKIP (capability shared-tasks off) R-SHARE-4 (demo) a shared rule test", outs[True])
        self.assertIn("PASS R-MSG-3 (demo) a plain rule test", outs[True])
        self.assertEqual(ran, [1, 2, 2])
        self.assertEqual(outs[True][-1], "NOT A CONFORMANCE CLAIM")

    def test_a_server_without_one_route_still_gets_a_line_for_every_fixture_and_a_summary(self):
        # A server that does not serve /mcp yet: the fixtures that use it fail with their reasons, and the run goes on.
        s = Servers()
        s.test.not_found = ("/mcp",)
        try:
            code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url, "--fixtures-only"])
        finally:
            s.close()
        self.assertEqual(code, 1, "\n".join(out))
        self.assertFalse(any(line.startswith("REFUSED") for line in out), out)
        uses_mcp = {fx["id"] for fx in fixtures() if fx.get("start") != "production"
                    and any(st["request"]["path"].startswith("/mcp") for st in fx["steps"] if "request" in st)}
        failed = {line.split()[2] for line in out if line.startswith("FAIL fixture ")}
        passed = {line.split()[2] for line in out if line.startswith("PASS fixture ")}
        self.assertEqual(failed, uses_mcp)
        self.assertEqual(len(failed | passed), 37)
        self.assertTrue(any("mcp-i-json" in line for line in out if line.startswith("FAIL")))
        self.assertTrue(out[-4].startswith("SUMMARY "), out[-4])
        self.assertEqual(out[-1], "NOT A CONFORMANCE CLAIM")
        print("\n    " + "\n    ".join(line for line in out if not line.startswith("PASS")))

    def test_both_probes_run_before_each_race_fixture_even_with_fixtures_only(self):
        races = [fx["id"] for fx in fixtures() if is_race(fx)]
        self.assertEqual(races, ["claim-and-lose", "same-key-claims"])
        s = Servers()
        try:
            code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url, "--fixtures-only"])
        finally:
            s.close()
        self.assertEqual(code, 0, "\n".join(out))
        for fid in races:
            at = out.index(f"PASS fixture {fid}")
            self.assertEqual(out[at - 2:at], [
                f"PASS {PROBE_NAMES[0]}, before fixture {fid}",
                f"PASS R-TEST-9 long-poll probe: 15 long-polls and a post, each poll woken within 1 s, before fixture {fid}"])
        self.assertEqual(sum(line.startswith("PASS R-TEST-9") for line in out), 4)
        print("\n    " + "\n    ".join(line for line in out if "R-TEST-9" in line))

    def test_a_failing_probe_fails_the_run_and_the_fixtures_still_run(self):
        s = Servers(live_test={"fake_hold": True})
        try:
            code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url, "--fixtures-only"])
        finally:
            s.close()
        self.assertEqual(code, 1, "\n".join(out))
        fails = [line for line in out if line.startswith("FAIL")]
        self.assertEqual(fails, [f"FAIL {PROBE_NAMES[0]}, before fixture {fid}"
                                 for fid in ("claim-and-lose", "same-key-claims")])
        self.assertEqual(sum(line.startswith("PASS fixture ") for line in out), 37)
        self.assertTrue(out[-4].startswith("SUMMARY "), out[-4])
        self.assertEqual(out[-1], "NOT A CONFORMANCE CLAIM")

    def test_a_malformed_meta_fails_its_check_and_the_run_reaches_the_summary(self):
        bad = dict(meta(False, CAPABILITIES), contract="0.3.0", server="test")
        s = Servers(only=["meta"], live_prod={"meta_override": bad})
        try:
            code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url, "--fixture", "meta"])
        finally:
            s.close()
        self.assertEqual(code, 1, "\n".join(out))
        at = out.index("FAIL item 1: GET /meta on the production start claims the contract version, a server name and "
                       "testMode")
        self.assertIn(f"contract.current is None (contract is '0.3.0'), not {SPEC.version}", "\n".join(out[at:at + 6]))
        self.assertEqual(sum(line.startswith("PASS R-TEST-2 production start") for line in out), 18)
        self.assertEqual(sum(line.startswith("PASS R-TEST-9") for line in out), 2)
        self.assertTrue(out[-4].startswith("SUMMARY "), out[-4])
        self.assertEqual(out[-1], "NOT A CONFORMANCE CLAIM")
        print("\n    " + "\n    ".join(out[at:at + 4]))

    def test_a_check_that_raises_fails_alone(self):
        from waystone_conformance.registry import SuiteTest

        def boom(ctx):
            raise TypeError("'str' object has no attribute 'get'")

        rule = SuiteTest("R-MSG-3 (demo) a rule test that meets an answer it did not expect", "rule", "test", boom)
        s = Servers(only=["meta"])
        try:
            with mock.patch("waystone_conformance.cli.RULE_TESTS", [rule]):
                code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url, "--fixture", "meta"])
        finally:
            s.close()
        self.assertEqual(code, 1, "\n".join(out))
        at = out.index(f"FAIL {rule.name}")
        self.assertEqual(out[at + 1], "    the check could not finish: TypeError: 'str' object has no attribute 'get'")
        self.assertEqual(out[-1], "NOT A CONFORMANCE CLAIM")

    def test_a_check_that_returns_no_list_fails(self):
        from waystone_conformance.registry import SuiteTest

        rule = SuiteTest("R-MSG-3 (demo) a rule test that forgets to return its problems", "rule", "test",
                         lambda ctx: None)
        s = Servers(only=["meta"])
        try:
            with mock.patch("waystone_conformance.cli.RULE_TESTS", [rule]):
                code, out = cli(["--base-url", s.test.url, "--production-url", s.prod.url, "--fixture", "meta"])
        finally:
            s.close()
        self.assertEqual(code, 1, "\n".join(out))
        at = out.index(f"FAIL {rule.name}")
        self.assertEqual(out[at + 1], "    the check returned None, not a list of problems")
