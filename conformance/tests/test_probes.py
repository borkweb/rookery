"""Both probes of R-TEST-9 pass against a server that holds 16 requests at once, and each fails against a server that
serializes its requests."""
import time
import unittest

import support  # noqa: F401  (puts the suite on the import path)
from live_double import LiveDouble
from waystone_conformance.http import Client
from waystone_conformance.probes import long_poll_probe, write_probe

CONTROL = "test-control-token-0000000000001"


class Probes(unittest.TestCase):
    def test_both_probes_pass_against_a_concurrent_server(self):
        d = LiveDouble()
        try:
            c = Client(d.url)
            self.assertEqual(write_probe(c, CONTROL), [])
            self.assertEqual(long_poll_probe(c, CONTROL), [])
        finally:
            d.close()

    def test_the_write_probe_fails_against_a_serializing_server(self):
        d = LiveDouble(serialized=True)
        try:
            t0 = time.monotonic()
            problems = write_probe(Client(d.url, timeout=10), CONTROL)
            self.assertLess(time.monotonic() - t0, 6, "the probe stops at its deadline")
        finally:
            d.close()
        self.assertTrue(problems)
        self.assertRegex(problems[0], r"^1[0-9] of 16 holds had no answer within 3.0 s$")
        print("\n    write probe: " + "\n    ".join(problems))

    def test_the_long_poll_probe_fails_against_a_serializing_server(self):
        d = LiveDouble(serialized=True)
        try:
            problems = long_poll_probe(Client(d.url, timeout=10), CONTROL)
        finally:
            d.close()
        self.assertEqual(problems, ["the post had no answer within 1.0 s while 15 long-polls waited"])
        print("\n    long-poll probe: " + "\n    ".join(problems))

    def run_probe(self, probe, **double):
        d = LiveDouble(**double)
        try:
            return probe(Client(d.url, timeout=10), CONTROL)
        finally:
            d.close()

    def test_the_write_probe_fails_when_a_hold_does_not_hold(self):
        # One write worker and a hold that answers at once: every hold is quick, so the span alone looks fine.
        problems = self.run_probe(write_probe, serialized=True, fake_hold=True)
        self.assertTrue(problems)
        self.assertRegex(problems[0], r"^hold \d+ answered after 0\.\d\d s, under the 2\.0 s it asked for: "
                                      r"/test/hold did not hold$")
        print("\n    write probe, fake hold: " + "\n    ".join(problems[:2]))

    def test_the_write_probe_fails_when_the_holds_end_after_3_s(self):
        # Every hold runs at once but takes 3.5 s: only the 3 s span catches it.
        problems = self.run_probe(write_probe, hold_factor=1.75)
        self.assertEqual(len(problems), 1, problems)
        self.assertRegex(problems[0], r"^the last answer came 3\.\d\d s after the first request, over 3.0 s$")
        print("\n    write probe, 3.5 s holds: " + "\n    ".join(problems))

    def test_the_long_poll_probe_fails_when_a_poll_wakes_late(self):
        # Each long-poll answers 1.5 s after the post: only the per-poll lateness check catches it.
        problems = self.run_probe(long_poll_probe, wake_delay=1.5)
        self.assertEqual(len(problems), 15, problems)
        for p in problems:
            self.assertRegex(p, r"^long-poll \d+ answered 1\.\d\d s after the post, over 1.0 s$")
        print("\n    long-poll probe, late wake: " + "\n    ".join(problems[:2]))

    def test_the_write_probe_fails_when_the_holds_do_not_overlap(self):
        # Each hold lasts its 2 s, but the second half starts only after the first half has answered.
        from waystone_conformance.http import Response, json_body

        base = time.monotonic() - 2.2
        lock, calls = __import__("threading").Lock(), []

        class Stub:
            def send(self, *a, **k):
                with lock:
                    n = len(calls)
                    calls.append(n)
                start = base + (0.0 if n < 8 else 2.1)
                return Response(200, [], json_body({"held": 2000}), start, start + 2.0)

        problems = write_probe(Stub(), CONTROL)
        self.assertEqual(len(problems), 1, problems)
        self.assertRegex(problems[0], r"^the holds did not overlap: the last was sent 0\.10 s after the first answered$")
