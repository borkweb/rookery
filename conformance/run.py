"""Entry point: `npm run conformance -- <options>`, which runs
`uv run --with jsonschema python -B conformance/run.py <options>`. See conformance/README.md."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from rookery_conformance.cli import main  # noqa: E402

if __name__ == "__main__":
    sys.exit(main())
