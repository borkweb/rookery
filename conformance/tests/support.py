"""Shared helpers for the suite's own tests."""
import io
import json
import os
import random
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

from waystone_conformance.checks import ResponseChecker  # noqa: E402
from waystone_conformance.http import Client  # noqa: E402
from waystone_conformance.replay import Replayer  # noqa: E402
from waystone_conformance.spec import Spec  # noqa: E402

SPEC = Spec()
_seed = os.environ.get("CONFORMANCE_SEED")
SEED = int(_seed) if _seed else random.SystemRandom().randrange(1, 2 ** 31)
sys.stdout.write(f"\nreplay double seed: {SEED} (repeat with: npm run conformance -- --self-test --seed {SEED})\n")


def fixtures():
    out = []
    for p in SPEC.fixture_paths():
        with open(p) as f:
            out.append(json.load(f))
    return out


def fixture(fid):
    with open(os.path.join(SPEC.dir, "fixtures", f"{fid}.json")) as f:
        return json.load(f)


def replay(double, fx, **kw):
    """Replay one fixture against a double that has it loaded. Returns (status, issues, notes)."""
    client = Client(double.url, timeout=15)
    r = Replayer(SPEC, ResponseChecker(SPEC), {"test": client, "production": client}, **kw)
    return r.run(fx)


def cli(argv):
    """Run the CLI in process. Returns (exit status, output lines)."""
    from waystone_conformance.cli import main

    buf = io.StringIO()
    code = main(argv, stream=buf)
    return code, buf.getvalue().splitlines()
