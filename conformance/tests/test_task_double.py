"""The task double against the recorded fixtures: the double's bodies and behavior agree with the recordings of tasks,
claims, lapses, replays, history and links, so a rule test that passes against it does not pass by the double's own
reading of a rule alone."""
import argparse
import os
import re
import unittest

from support import SPEC, fixture
from task_double import TaskDouble
from waystone_conformance.checks import ResponseChecker
from waystone_conformance.replay import Replayer
from waystone_conformance.rules.kit import Run, mid
from waystone_conformance.rules.mcp_session import Mcp

FIXTURES = ["claim-and-lose", "claim-lost-after-lapse", "claim-replay-after-end", "same-key-claims",
            "create-claim-replay", "person-matches-actors", "task-history", "link-stub", "post", "events-page",
            "idempotent-replay", "backlinks-stub", "board-counts", "cursor-pruned",
            "search-text", "batch-partial-failure", "batch-depends-on", "mcp-initialize-and-call",
            "mcp-idempotency-key", "mcp-session-lifetime", "mcp-i-json"]


class FixturesOnTheDouble(unittest.TestCase):
    def test_the_task_fixtures_replay_against_the_double(self):
        for fid in FIXTURES:
            with self.subTest(fid):
                double = TaskDouble()
                replayer = Replayer(SPEC, ResponseChecker(SPEC), {"test": double, "production": double})
                status, issues, _ = replayer.run(fixture(fid))
                self.assertEqual((status, issues), ("PASS", []))


HERE = os.path.dirname(os.path.abspath(__file__))
ERR_CALL = re.compile(r"(?<![A-Za-z_])Err\(")
ERR_CODE = re.compile(r"(?<![A-Za-z_])Err\(\s*\d+,\s*\"([a-z_]+)\"")
REASON = re.compile(r"\"reason\":\s*\"([a-z_]+)\"")


def emitted_codes(source):
    """The error codes a double's source can emit: each Err(status, "code") and each literal "reason" in a body. Raises
    when an Err call names its code by a variable, so no code can hide from the check."""
    calls = len(ERR_CALL.findall(source)) - source.count("class Err(")
    codes = ERR_CODE.findall(source)
    if len(codes) != calls:
        raise ValueError(f"{calls - len(codes)} Err calls do not name their code as a literal")
    return set(codes) | set(REASON.findall(source))


class ErrorCodes(unittest.TestCase):
    def test_every_error_code_the_double_emits_is_in_the_registry(self):
        with open(os.path.join(SPEC.dir, "rules", "errors.md")) as f:
            registry = set(re.findall(r"^\| `([a-z_]+)` \| \d{3} \|", f.read(), re.M))
        self.assertIn("task_not_shared", registry)
        for name in ("task_double.py", "task_double_mcp.py"):
            with open(os.path.join(HERE, name)) as f:
                source = f.read()
            with self.subTest(name):
                self.assertEqual(sorted(emitted_codes(source) - registry), [])

    def test_the_check_finds_an_unknown_code_and_a_hidden_one(self):
        self.assertEqual(emitted_codes('raise Err(409, "not_shared", "x")'), {"not_shared"})
        with self.assertRaises(ValueError):
            emitted_codes("raise Err(409, reason)")


class PageLimit(unittest.TestCase):
    """A limit over maxPageSize is clamped, not refused: the contract says "at most maxPageSize" and sync.yaml gives
    no maximum, as the reference client and server-node read it. A limit of 0 is still refused."""

    def test_over_max_page_size_is_clamped(self):
        checker = ResponseChecker(SPEC)
        r = Run({"spec": SPEC, "clients": {"test": TaskDouble()},
                 "args": argparse.Namespace(control_token="test-control-token-0000000000001"),
                 "check": checker.check, "checker": checker})
        r.reset()
        t = mid(r.task(channel="q/l"))
        paths = ["/search?q=task&boards=alpha", f"/boards/alpha/tasks/{t}/history",
                 f"/boards/alpha/messages/{t}/backlinks", "/events?after=c0"]
        got = [(p, r.get(f"{p}{'&' if '?' in p else '?'}limit=501", check_request=False).status) for p in paths]
        self.assertEqual(got, [(p, 200) for p in paths])
        self.assertEqual(r.get("/search?q=task&boards=alpha&limit=0", check_request=False).status, 400)


class SharedOps(unittest.TestCase):
    """join and finish, over HTTP and over MCP, which must match its sync route (R-MCP-12)."""

    def run_ops(self, shared):
        double = TaskDouble()
        double.shared_tasks = shared
        checker = ResponseChecker(SPEC)
        r = Run({"spec": SPEC, "clients": {"test": double},
                 "args": argparse.Namespace(control_token="test-control-token-0000000000001"),
                 "check": checker.check, "checker": checker})
        r.reset()
        t = mid(r.task(channel="q/s"))
        s = Mcp(r)
        out = []
        for op in ("join", "finish"):
            a = r.post_json(f"/boards/alpha/tasks/{t}/{op}", {}, check_request=False)
            err, text = s.tool("waystone_tasks", {"op": op, "board": "alpha", "id": t})
            out.append((op, a.status, a.reason, err, text.split(":")[0] if err else text))
        return out

    def test_off_they_are_routes_not_served(self):
        self.assertEqual(self.run_ops(False), [(op, 404, "route_not_found", True, "route_not_found")
                                               for op in ("join", "finish")])

    def test_on_a_single_task_is_not_shared(self):
        self.assertEqual(self.run_ops(True), [(op, 409, "task_not_shared", True, "task_not_shared")
                                              for op in ("join", "finish")])
