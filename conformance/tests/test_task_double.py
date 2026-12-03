"""The task double against the recorded fixtures: the double's bodies and behavior agree with the recordings of tasks,
claims, lapses, replays, history and links, so a rule test that passes against it does not pass by the double's own
reading of a rule alone."""
import unittest

from support import SPEC, fixture
from task_double import TaskDouble
from rookery_conformance.checks import ResponseChecker
from rookery_conformance.replay import Replayer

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
