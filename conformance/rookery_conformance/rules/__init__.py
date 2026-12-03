"""The rule tests: one or more executable tests for each `http` entry of coverage.json.

None exists yet. Each server area (the `area` of coverage.json) gets one module, which lists its tests in RULE_TESTS. A test is a
`registry.SuiteTest` with kind `rule`. Its name starts with the rule IDs it checks, so the coverage check can find it, and
it sets `capability="shared-tasks"` when it checks a shared clause. Its function takes a context with `spec`, `clients`
(by start), `args` and `check`, and returns a list of problems. It passes every response body to `check`, the checks of
`checks.py` that apply to every response. When a test lands, its coverage.json entry changes
from `pending` to `tested` in the same commit.
"""

RULE_TESTS = []
