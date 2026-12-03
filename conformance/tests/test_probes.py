"""C7: both probes of R-TEST-9 pass against a server that holds 16 requests at once, and each fails against a server that
serializes its requests."""
import time
import unittest

from live_double import LiveDouble
from rookery_conformance.http import Client
from rookery_conformance.probes import long_poll_probe, write_probe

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
        self.assertTrue(any("within 3" in p or "over 3" in p for p in problems), problems)
        print("\n    write probe: " + "\n    ".join(problems))

    def test_the_long_poll_probe_fails_against_a_serializing_server(self):
        d = LiveDouble(serialized=True)
        try:
            problems = long_poll_probe(Client(d.url, timeout=10), CONTROL)
        finally:
            d.close()
        # The post either waits behind the long-polls or is refused at the full listen queue; either way it fails.
        self.assertTrue(problems)
        self.assertTrue(all(p.startswith(("the post", "long-poll", "setup")) for p in problems), problems)
        print("\n    long-poll probe: " + "\n    ".join(problems))
