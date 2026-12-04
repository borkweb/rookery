"""The rule tests: one or more executable tests for each `http` entry of coverage.json.

Each server area (the `area` of coverage.json) has its modules here; `kit.py` holds what they share. A test registers
itself with `kit.rule`: its name starts with the rule IDs it checks, so the coverage check can find it, and it sets
`capability="shared-tasks"` when it checks a shared clause, `race=True` when both probes of R-TEST-9 must run before
it, and `last=True` when it reads what the whole run checked. Every answer goes through `kit.Run.call`, which checks it
against the OpenAPI documents and the checks of `checks.py`. When a test lands, its coverage.json entry changes from
`pending` to `tested` in the same commit.
"""
from . import (  # noqa: F401  (each module registers its tests)
    core_auth, core_bounds, core_events, core_snapshot, cross_batch, cross_link, cross_move, cross_search, cross_view, core_idem, core_ids, core_perm,
    core_prec, core_testmode, core_time, core_version, mcp_session, mcp_tools, messages_file,
    messages_label, messages_msg, messages_own, messages_schema, shared_more, shared_tasks, tasks_card, tasks_claim, tasks_lease,
    tasks_inbox, tasks_needs, tasks_proof, tasks_source, tasks_task,
)
from .kit import TESTS

RULE_TESTS = list(TESTS)
