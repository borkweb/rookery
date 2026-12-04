"""Rule tests against the task double: each passes against the double as written and fails against the double with
the one fault that breaks its rule. The failing half is the evidence that the test can fail; the passing half is the
evidence that it does not fail a server that follows the rule."""
import argparse
import unittest
from unittest import mock

from support import SPEC
from task_double import BUGS, TaskDouble
from waystone_conformance.checks import ResponseChecker
from waystone_conformance.rules import RULE_TESTS
from waystone_conformance.rules.kit import sha256
from waystone_conformance.rules.messages_file import differences, same_but_id

# rule ID -> [(fault, a line of the problem that the fault must cause)]
GET = "carol's GET answer for alice's file against her answers for files nobody uploaded, hashes masked: "
HEAD = "carol's HEAD answer for alice's file against her answers for files nobody uploaded, hashes masked: "
LEAKS = [
    ("leak404", GET + "/message: \"a file with this hash exists, but you cannot read it\", expected \"no route GET"),
    ("leak404_header", HEAD + "header /waystone-file: \"exists\", which no answer for an unknown file carries"),
    ("noisyleak", GET + "/message: \"a file with this hash exists (request "),
    ("noisyleak_next", GET + "/next/0: \"a file with this hash exists (request "),
    ("truncleak", GET + "/message: \"a file "),
    ("suffixleak", GET + "/message: \"no route GET /files/<sha256> (it exists)\", expected"),
]
FAULTS = {
    "R-MSG-12": [("channels_reversed", "the channels: [[\"y\", 1], [\"x\", 2]], expected [[\"x\", 2], [\"y\", 1]]")],
    "R-OWN-1": [("own_no_manager", "dave edits alice/claude:a's message: PATCH")],
    "R-REV-1": [("rev_on_label", "the revision after post, edit, label, react and delete: [1, 2, 3, 3, 4]")],
    "R-LABEL-3": [("label_noop_event", "labels.changed payloads after labelling a=1 twice")],
    "R-SCHEMA-2": [("schema_created_again", "the second create's created: true, expected false")],
    "R-FILE-3": [("file_first_name", "bob's name and type: [\"report.txt\", \"text/markdown\"]")],
    "R-FILE-4": LEAKS,
    "R-FILE-5": LEAKS,
    "R-IDEM-2": [("replay_answer_cursor", "the replay's cursor (the task.created cursor)")],
    "R-IDEM-3": [("idem_kind_by_route", "claim-ready in r/ with key cr is a replay")],
    "R-MSG-1": [("card_extra_key", "card: card: the message's keys: ")],
    "R-LABEL-5": [("reserved_condition_refused", "on the done card: POST")],
    "R-TASK-1": [("label_lags", "board.task after claim: 'ready', expected 'claimed'")],
    "R-TASK-2": [("cancel_completed", "cancel on a completed task: the operation: POST")],
    "R-TASK-3": [("task_from_reply", "a task from a reply: POST /boards/alpha/tasks answered 201, expected 422")],
    "R-TASK-4": [("claim_create_waiting", "the threads of channel q/t4: [{")],
    "R-TASK-5": [("empty_reason", "fail with reason \"\": POST")],
    "R-TASK-6": [("proof_no_block", "the result reply's blocks: [], expected [[\"waystone-proof\", 1]]")],
    "R-TASK-7": [("list_stored_state", "the ready tasks after the lease lapsed: [")],
    "R-TASK-8": [("release_no_ready", "release: the event types after the operation: [\"task.released\"]"),
                 ("needs_ready_while_waiting", "needs that leaves waiting: the event types after the operation: "
                                               "[\"task.needs\", \"task.ready\"]")],
    "R-PREC-2": [("owner_before_state", "answered 403 task_not_owned, expected 409 task_finished")],
    "R-CLAIM-1": [("token_short", "the token '")],
    "R-CLAIM-2": [("claim_race", "round 1: 16 answered 200 and 0 409 task_claimed")],
    "R-CLAIM-3": [("holder_actor", "bob renews with alice's epoch and token: POST")],
    "R-CLAIM-4": [("token_in_read", "the thread contains the token"),
                  ("token_in_task_item", "a task blocked for a person: the inbox with the blocked task contains its "
                                         "token"),
                  ("mcp_brief_token", "MCP waystone_brief: the brief contains the token")],
    "R-CLAIM-5": [("assign_person_only", "bob/claude:y claims a task for bob/claude:x: POST")],
    "R-CLAIM-6": [("record_by_person", "alice/claude:b completes with no credentials: POST")],
    "R-CLAIM-7": [("claim_ready_ignores_for", "the task bob got: "),
                  ("claim_ready_newest", "the oldest of two: the task bob got, of two ready in o/: "),
                  ("claim_race", "8 claim-ready requests on 3 ready tasks: ['200', '200'")],
    "R-CLAIM-8": [("claim_no_sweep", "bob claims after the lapse: POST")],
    "R-LEASE-1": [("read_writes", "the head after the reads: ")],
    "R-LEASE-2": [("expiry_as_writer", "the actors of task.expired and task.ready: [\"bob\", \"bob\"]"),
                  ("expire_race", "16 claims after a lapse: task.expired events: 16, expected 1")],
    "R-LEASE-3": [("lapsed_holder_ok", "complete after the lapse: POST")],
    "R-LEASE-4": [("checkout_stored", "the task's leaseMs during the checkout: 259200000, expected 120000"),
                  ("checkout_clamped_24h", "until, now + 172800000: ")],
    "R-LEASE-5": [("poll_no_sweep", "the long-poll's events: [], expected [\"task.expired\"]"),
                  ("poll_sweeps_unreadable", "carol, who cannot read alpha: carol's pull recorded the lapse"),
                  ("poll_sweeps_unreadable", "carol, with the lapse already there: carol's pull recorded a lapse")],
    "R-LEASE-6": [("checkout_clamped_24h", "a checkout of 2 days: leaseMs and claim.checkout: [86400000, true]")],
    "R-LEASE-7": [("break_no_manage", "bob breaks: POST")],
    "R-LEASE-8": [("wait_on_test_clock", "the long-poll took 0.0 s of real time")],
    "R-NEEDS-1": [("needs_dupes", "the needs in the answer: [")],
    "R-NEEDS-2": [("needs_no_cycle", "A needs B on beta, which needs A: POST")],
    "R-NEEDS-3": [("ready_same_board", "W's events on beta after A's task.completed: [], expected")],
    "R-NEEDS-4": [("ended_need_done", "A fails: W's state after A's fail: 'ready', expected 'waiting'")],
    "R-NEEDS-5": [("needs_no_ready_event", "the events of needs []: [\"task.needs\"]"),
                  ("reopen_keeps_reason", "the reason after reopen: 'broke', expected null")],
    "R-NEEDS-6": [("needs_need_read", "carol sets a need on an alpha task: POST"),
                  ("refs_full_unreadable", "the need's ref is a stub: false, expected true")],
    "R-PROOF-1": [("note_is_proof", "complete with one note: POST")],
    "R-PROOF-2": [("exit_code_ignored", "complete with make test, exit 2: POST")],
    "R-PROOF-3": [("file_unverified", "the item's file.sha256, file.size and verified: [")],
    "R-PROOF-4": [("url_any_scheme", "a url item ftp://x: POST")],
    "R-PROOF-5": [("caller_verified", "the stored item's verified: [true], expected [false]")],
    "R-PROOF-6": [("origin_no_label", "the reply's waystone.origin, with the header: null, expected 'laptop-1'"),
                  ("caller_verified", "the stored item's verified, without the header: [true], expected [false]")],
    "R-PROOF-7": [("require_verified_ignored", "complete with a file item: POST")],
    "R-PROOF-8": [("output_head", "the stored output is not the last 4,000 characters")],
    "R-PROOF-9": [("attach_dupes", "the reply's attachments: [")],
    "R-PROOF-11": [("unknown_kind_note", "answered 422 proof_required, expected 422 invalid_block")],
    "R-CARD-1": [("card_text_plain", "the card's text: 'd', expected '[needs-decision] d'")],
    "R-CARD-2": [("card_no_length_limits", "asked of 2,001 characters: POST"),
                 ("card_recommendation_unchecked", "a recommendation that is no option's label: POST")],
    "R-CARD-3": [("card_channel_bare", "the card's channel: 'demo', expected 'cards/demo'")],
    "R-CARD-4": [("card_labels_unchecked", "a card with the label waystone.source=tracker: POST")],
    "R-CARD-6": [("card_for_ignored", "bob's inbox does not list the card")],
    "R-CARD-7": [("card_links_after_write", "the threads of channel c7-bad: ["),
                 ("card_cursor_first_event", "the card's cursor against the head after it: ")],
    "R-INBOX-1": [("inbox_no_stuck", "the types in alice's inbox: [\"card\", \"link\", \"task\"]")],
    "R-INBOX-2": [("task_item_for_blocker", "bob's inbox lists alice's task")],
    "R-INBOX-3": [("inbox_repo_ignored", "the inbox with repo=a: [")],
    "R-INBOX-4": [("choice_any_answer", "answer maybe: waystone.inbox and waystone.choice: [\"done\", \"maybe\"]")],
    "R-INBOX-5": [("resolve_reply_first", "the events of the resolve: [\"message.posted\"")],
    "R-INBOX-6": [("dismiss_no_note", "the card's replies: [\"Dismissed\"]"),
                  ("link_resolve_any_body", "a link notice: resolve the notice with neither answer nor dismiss: POST"),
                  ("link_resolve_target_first", "a link notice: resolve an unknown link with neither answer nor "
                                                "dismiss: POST")],
    "R-INBOX-7": [("resolve_any_reader", "bob resolves alice's card: POST")],
    "R-INBOX-8": [("resolve_agent_ok", "alice/claude:x resolves: POST")],
    "R-INBOX-9": [("resolve_closed_card", "resolve the card again: POST")],
    "R-INBOX-10": [("notice_resolve_grant", "dave, with resolve and manage, resolves the notice: POST")],
    "R-LINK-1": [("link_shared_pair", "bob links the same pair: POST"),
                 ("link_from_reply", "a reply as the source: a link from a reply: POST")],
    "R-LINK-2": [("link_status_stored", "a task: the status after the lease lapsed: 'claimed', expected 'ready'"),
                 ("link_card_message", "a card: the status of a needs-decision card: 'message'")],
    "R-LINK-3": [("full_without_task", "a task: the task's task against its thread view: null")],
    "R-LINK-4": [("stub_kind", "the keys of carol's target: [\"board\", \"id\", \"kind\""),
                 ("stub_author", "carol's stub of bob's task against her stubs of other ready tasks, IDs masked: "
                                 "/ref: \"bob:alpha:<sha256>\""),
                 ("links_thread_header", "carol's stub of bob's task against her stubs of other ready tasks, IDs "
                                         "masked: header /x-thread-size: \"1\", expected \"0\"")],
    "R-PERM-5": [("link_event_full_target", "link events on beta: the targets of carol's link events on beta, status "
                                            "aside: [[\"link.added\", {")],
    "R-LINK-5": [("refs_unknown_skipped", "GET /refs with an unknown ID: GET"),
                 ("refs_skip_empty", "GET /refs with an empty entry last: GET"),
                 ("refs_sorted", "carol's refs of B and A, in that order: "),
                 ("refs_full_unreadable", "carol's refs of A and B: ")],
    "R-LINK-6": [("stub_event_payload", "the payload of carol's task.claimed: "),
                 ("stub_event_board_only", "the types of carol's events, the reply's included: [\"task.claimed\"]")],
    "R-LINK-7": [("notice_on_lapse", "status after the unrecorded lapse: [[\"claimed\", \"claimed\"]]"),
                 ("notice_lazy_status", "status after the unrecorded lapse: [[\"ready\", \"ready\"]]"),
                 ("notice_task_lazy", "target task state after the unrecorded lapse: [\"ready\"], expected"),
                 ("notice_keeps_first", "the notice's previousStatus and status: [\"ready\", \"completed\"]")],
    "R-BATCH-1": [("batch_reversed", "the results: [[0, 201, null], [1, 404, \"message_not_found\"]")],
    "R-BATCH-2": [("batch_undo_on_error", "the two posts exist: [false, true], expected [true, true]")],
    "R-BATCH-3": [("batch_ignores_stop", "the results: [[0, 201, null], [1, 409, \"revision_conflict\"], "
                                         "[2, 201, null]]"),
                  ("batch_skip_no_index", "the skipped op's error does not name op 1: ")],
    "R-BATCH-4": [("batch_key_optional", "a batch whose op 2 has no idempotencyKey: POST"),
                  ("batch_header_agent", "the by of each op's message, sent as alice/claude:zz: ")],
    "R-BATCH-5": [("batch_status_200", "the post: the batch's status and result against the single endpoint's"),
                  ("batch_undo_on_error", "the post again: the batch's status and result against the single"),
                  ("batch_link_remove_leaks", "carol's link.remove results: [[0, 404, \"message_not_found\"], "
                                              "[1, 409, \"message_moved\"]")],
    "R-BATCH-6": [("batch_keys_store_errors", "a failed op runs again: the second send, at revision 2: "),
                  ("source_update_replay_broken", "a source card's create and update: the second send: [[0, 200, null], "
                                                  "[1, 500, \"internal\"]]")],
    "R-BATCH-7": [("batch_limit_after", "the posts after the refused batch: [{")],
    "R-BATCH-8": [("batch_board_whole", "the batch: POST /batch answered 404 board_not_found"),
                  ("batch_no_version", "a batch with an old version: POST /batch answered 200")],
    "R-BATCH-9": [("batch_depends_ignored", "the results: [[0, 409, \"message_exists\"], [1, 201, null]"),
                  ("batch_depends_shape", "a batch whose dependsOn is [0, 0]: POST /batch answered 200"),
                  ("batch_stop_wins", "with stopOnError: the results with stopOnError: "),
                  ("skipped_dep_applies", "op 2's message, which depends on the skipped op 1: true, expected false"),
                  ("always_skip_dependents", "the replies of op 3's post: [], expected [\"a reply to op 3\"]"),
                  ("forward_dep_allowed", "a batch whose dependsOn is op 0 names op 1: POST /batch answered 200"),
                  ("stop_skip_forgotten", "with stopOnError: the results with stopOnError: ")],
    "R-MOVE-1": [("move_root_only", "a waiting task with replies and a link: the moved thread's replies: []"),
                 ("move_drops_links", "a waiting task with replies and a link: the moved root's links: []"),
                 ("move_resets_task", "a blocked task: the moved blocked task: {\"state\": \"ready\"")],
    "R-MOVE-2": [("move_any_writer", "who may move, in order: bob moves alice's root: POST"),
                 ("move_owner_first", "who may move, in order: bob moves alice's root to nope: POST"),
                 ("move_others_ok", "another person's reply: alice moves a root with bob's reply: POST"),
                 ("move_deleted_reply_counts", "links and deleted replies: alice moves a root whose only other reply"),
                 ("move_source_person", "a source card: alice moves the source card: POST"),
                 ("move_source_key_clash", "a source card's key on the target board: move T-3 to beta: POST")],
    "R-MOVE-3": [("move_claimed_ok", "move the claimed task: POST")],
    "R-MOVE-4": [("move_old_path_404", "a read on the old path: GET")],
    "R-MOVE-5": [("move_needs_old_board", "the waiter's needs: [\"test:alpha:"),
                 ("move_links_old_board", "the link's to and target: [[\"test:alpha:")],
    "R-MOVE-6": [("move_event_new_only", "message.moved on alpha: [], expected")],
    "R-SEARCH-1": [("search_full_fold", "q=strasse (full folding would find Straße): [\"Straße\"]"),
                   ("search_normalized", "q=école: ["),
                   ("search_labels", "only the current text: q=zebra, a label value: "),
                   ("search_wide_any", "wide=yes: GET")],
    "R-SEARCH-2": [("search_offset_pages", "the second page: [\"match 3\", \"match 2\"]"),
                   ("search_any_query_token", "the token with another q: GET"),
                   ("search_boards_404", "carol's search with boards=nosuch: GET"),
                   ("search_q_first", "carol's search with boards=alpha and an empty q: GET"),
                   ("search_page_first", "carol's search with a bad channel and a bad token: GET")],
    "R-SEARCH-3": [("search_deleted", "q=walrus after the delete: "),
                   ("search_unreadable", "carol's q=walrus, which is only on alpha: "),
                   ("search_next_counts_hidden", "carol's search for a word on alpha against her searches for words "
                                                 "nobody wrote, words masked: /next: "),
                   ("search_total_header", "carol's search for a word on alpha against her searches for words nobody "
                                           "wrote, words masked: header /x-total-count: \"2\", expected \"0\""),
                   ("search_sweeps", "the head after a search over a lapsed claim: ")],
    "R-VIEW-1": [("counts_stored_state", "the task counts after the lapse: "),
                 ("counts_record_lapse", "the head after the lapse and the counts: "),
                 ("counts_deleted_card", "the board, task counts and card counts: "),
                 ("counts_forbidden_tells", "carol, who cannot read alpha: carol's 403 for alpha's counts against her "
                                            "403s for boards that hold nothing, board names masked: /message: ")],
    "R-VIEW-2": [("history_never_truncated", "a task whose events were pruned: truncated after the task's events"),
                 ("history_from_task", "a task made from a root whose events were pruned: truncated after the root's"),
                 ("history_no_replies", "a task's whole history: the history's event types: "),
                 ("history_exists_first", "carol's history of msg_nosuchmessage0: GET"),
                 ("forbidden_tells_exists", "carol's history of an ID that exists against IDs that do not, IDs "
                                            "masked: /message: ")],
    "R-VIEW-3": [("backlinks_link_unreadable", "the Test line: the link of carol's backlink: {"),
                 ("backlinks_newest_first", "pages: the first page of two: "),
                 ("backlinks_any_token", "pages: a page token the server never issued: GET"),
                 ("stub_author", "stubs that say nothing else: carol's backlink from bob's task against her backlinks "
                                 "from plain tasks, IDs masked: /source/ref: \"bob:alpha:<sha256>\""),
                 ("backlinks_thread_header", "whole answers: carol's backlinks of a message that bob's task links to "
                                             "against her backlinks of messages that plain tasks link to, IDs masked: "
                                             "header /x-thread-size: \"1\", expected \"0\""),
                 ("backlinks_exists_first", "carol's backlinks of msg_nosuchmessage0: GET"),
                 ("forbidden_tells_exists", "carol's backlinks of an ID that exists against IDs that do not, IDs "
                                            "masked: /message: ")],
    "R-LINK-8": [("link_remove_author", "alice, the root's author, removes bob's link: DELETE"),
                 ("link_remove_any_actor", "alice/claude:x removes alice's link: DELETE"),
                 ("link_remove_owner_first", "bob removes the removed link: DELETE")],
    "R-SOURCE-1": [("source_key_global", "the same key on beta: POST /boards/beta/cards answered 200, expected 201")],
    "R-SOURCE-2": [("source_same_edits", "replayed and the ID: [null, "),
                   ("source_moves_channel", "\"open\", \"other/place\"], expected"),
                   ("source_update_ignores_links", "links on an update: replayed with a new link: true, expected"),
                   ("source_update_replay_broken", "key replays of an update: the update of T-K with a new link, again "
                                                   "with its key: POST /boards/alpha/cards answered 500 internal")],
    "R-SOURCE-3": [("source_any_actor", "alice/claude:x writes a tracker card: POST"),
                   ("mcp_card_any_actor", "MCP waystone_card: waystone_card's isError ('invalid_card: ")],
    "R-SOURCE-4": [("source_guard_person", "alice sets team=x: POST")],
    "R-SOURCE-5": [("close_no_choice", "waystone.inbox and waystone.choice: [\"done\", null]"),
                   ("close_again_event", "the head after the second close: ")],
    "R-SOURCE-6": [("resolve_source_ok", "alice resolves her source card: POST"),
                   ("mcp_resolve_source_ok", "MCP waystone_resolve: waystone_resolve on the source card: isError False")],
    "R-SOURCE-7": [("inbox_source_null", "the inbox's items and their source: [[")],
    "R-MCP-1": [("mcp_get_200", "GET /mcp: GET /mcp answered 200, expected 405"),
                ("mcp_notification_200", "MCP notifications/initialized: POST /mcp answered 200, expected 202")],
    "R-MCP-2": [("mcp_protocol_fixed", "the protocolVersion for 2025-06-18: '2025-11-25'"),
                ("mcp_init_session_ignored", "initialize with Mcp-Session-Id: nope: POST /mcp answered 200")],
    "R-MCP-3": [("mcp_missing_session_ok", "tools/list without Mcp-Session-Id: POST /mcp answered 200"),
                ("mcp_foreign_session", "bob's tools/list with alice's session: POST /mcp answered 200"),
                ("mcp_foreign_403", "bob's tools/list with alice's session: POST /mcp answered 403"),
                ("mcp_foreign_touch", "alice's tools/list after a day and a millisecond: POST /mcp answered 200"),
                ("mcp_prefix_by_name", "the number of distinct first 8 characters among 30 sessions: 25"),
                ("mcp_session_upper", "session IDs that do not start with 8 lower-case hex characters"),
                ("mcp_bad_session_400", "tools/list with Mcp-Session-Id: nope: POST /mcp answered 400"),
                ("mcp_foreign_ping", "bob's ping with alice's session: POST /mcp answered 200"),
                ("mcp_odd_session_400", "tools/list with an empty Mcp-Session-Id: POST /mcp answered 400"),
                ("mcp_protocol_header_ignored", "tools/list with MCP-Protocol-Version: 1999-01-01: POST /mcp "
                                                "answered 200")],
    "R-MCP-4": [("mcp_tools_seven", "the tool names, sorted: [\"waystone_brief\", \"waystone_card\", \"waystone_inbox\""),
                ("mcp_schema_refs", "waystone_brief's inputSchema contains a $ref"),
                ("mcp_title_top_only", "waystone_tasks's inputSchema against the file's, inlined: ")],
    "R-MCP-5": [("mcp_error_jsonrpc", "waystone_read: not a tool result with one text item"),
                ("mcp_error_no_hint", "waystone_read of msg_missing00: isError True, text 'message_not_found: "),
                ("mcp_result_wrapped", "waystone_read against GET /boards/alpha/messages/<id>: {\"result\": "),
                ("mcp_stub_full", "carol's waystone_read of bob's task shows its text"),
                ("mcp_stub_labels", "/stub/labels/team: \"red\""),
                ("mcp_stub_header", "carol's waystone_read of bob's task against her waystone_read of plain tasks, IDs "
                                    "masked: header /x-thread-size: \"1\", expected \"0\""),
                ("mcp_card_shape", "waystone_card's result: R-MSG-1: /message has extra keys ['extra']"),
                ("mcp_meta_leak", "/result/_meta/waystone/replies: 1, expected 0"),
                ("mcp_annotation_leak", "/result/content/0/annotations/priority: 0.1")],
    "R-MCP-6": [("mcp_parse_after_session", "{not json with Mcp-Session-Id: nope: POST /mcp answered 400"),
                ("mcp_parse_id_kept", "a ping with 1e400: id is 7, not null"),
                ("mcp_arguments_unchecked", "a lone surrogate in a tool's arguments: POST /mcp answered 200"),
                ("mcp_unknown_method_ok", "the method no/such: POST /mcp answered 200"),
                ("mcp_ping_null", "ping's result: null, expected {}")],
    "R-MCP-7": [("mcp_actor_no_session", "by with no as: 'alice/mcp:fancy-client-2',"),
                ("mcp_actor_raw_name", "waystone_post: an error: invalid_profile"),
                ("mcp_as_other_person", "as: bob/x: a success, expected invalid_profile"),
                ("mcp_as_source", "as: source:tracker: a success, expected invalid_profile")],
    "R-MCP-8": [("mcp_undeclared_args", "the card's label keys: [\"team\", \"waystone.card\", "
                                        "\"waystone.inbox\", \"waystone.status\"]"),
                ("mcp_inline_unbounded", "a post with maxInlineFileBytes + 1 inline bytes: a success")],
    "R-MCP-9": [("mcp_brief_no_tasks", "the brief's tasks for repo demo: [], expected")],
    "R-MCP-10": [("mcp_usage_unnamed", "waystone_tasks op=complete: isError True, text 'usage: waystone_tasks "
                                       "op=complete needs: \\nhint")],
    "R-MCP-11": [("mcp_auth_jsonrpc", "initialize with no token: POST /mcp answered 200, expected 401")],
    "R-MCP-12": [("mcp_jsonrpc_id_key", "the keyless posts with one id: 1, expected 2"),
                 ("mcp_create_key_ignored", "the second create with id c1: [null, "),
                 ("mcp_create_idem_key", "two creates with ids c2 and c3 and one idempotencyKey made one task"),
                 ("mcp_op_id_as_key", "the second claim's epoch and replayed: [1, true]"),
                 ("mcp_key_per_person", "keys per session: the second session's post replayed the first"),
                 ("mcp_machine_forwarded", "Waystone-Machine: the stored item's verified: [true]"),
                 ("mcp_no_write_perm", "carol's waystone_post to alpha: a success, expected forbidden"),
                 ("mcp_card_key_ignored", "the second waystone_card's replayed and message ID: [null, "),
                 ("mcp_resolve_key_ignored", "waystone_resolve with idempotencyKey r1 again: an error: invalid_card"),
                 ("mcp_rpc_key_on_ops", "the JSON-RPC id: the second claim's epoch and replayed: [1, true]"),
                 ("mcp_read_not_write", "carol's waystone_post to alpha: a success, expected forbidden"),
                 ("mcp_link_resolve_usage", "a link notice: waystone_resolve of the link notice: an error: usage"),
                 ("mcp_no_cursor_others", "waystone_tasks's result matches no 2xx answer of its sync route: sync.yaml "
                                          "POST /boards/{board}/tasks/{id}/release 200: /: 'cursor' is a required "
                                          "property")],
    "R-MCP-13": [("mcp_idle_real_time", "the first session after a day and a millisecond idle: POST /mcp answered 200"),
                 ("mcp_idle_short", "MCP tools/call: POST /mcp answered 404, expected 200"),
                 ("mcp_ttl_from_init", "the first session 23 hours after its renew: POST /mcp answered 404")],
    "R-VER-11": [("mcp_version_ignored", "initialize with Waystone-Contract 0.0.1: POST /mcp answered 200"),
                 ("mcp_version_session", "initialize with 0.0.1: Mcp-Session-Id: "),
                 ("mcp_no_contract_meta", "initialize's _meta waystone/contract: null")],
}
# rule ID -> the start of the only problem lines that the clean double may give: the parts it does not serve. These
# parts are proven neither ways on the double, only against a server.
DOUBLE_GAPS = {}
# rule ID -> faults that the contract allows, so the test must still pass (D-42: the hash, values derived from it,
# and per-request noise)
ALLOWED = {
    "R-TASK-2": ["no_held_records"],
    "R-FILE-4": ["reqid", "pathhdr", "etag", "nanoid"],
    "R-FILE-5": ["reqid", "pathhdr", "etag", "nanoid"],
}


def rule_test(rule_id):
    # A shared-task test may start with the ID of the rule whose shared part it checks (R-NEEDS-5 shared: ...); the
    # double serves no shared tasks, so only the test of the rule's single-task part runs here.
    found = [t for t in RULE_TESTS if t.name.split(" ", 1)[0] == rule_id and t.capability is None]
    assert len(found) == 1, rule_id
    return found[0]


def run_on(test, double):
    checker = ResponseChecker(SPEC)
    ctx = {"spec": SPEC, "clients": {"test": double},
           "args": argparse.Namespace(control_token="test-control-token-0000000000001"),
           "check": checker.check, "checker": checker}
    return test.fn(ctx)


class RulesOnTheDouble(unittest.TestCase):
    def test_every_fault_is_named(self):
        named = {f for faults in FAULTS.values() for f, _ in faults} | {f for fs in ALLOWED.values() for f in fs}
        self.assertEqual(named - set(BUGS), set())

    def test_each_rule_test_passes_the_double_and_fails_its_fault(self):
        for rule_id, faults in FAULTS.items():
            test = rule_test(rule_id)
            with self.subTest(rule_id):
                clean = run_on(test, TaskDouble())
                gap = DOUBLE_GAPS.get(rule_id)
                if gap:
                    self.assertTrue(clean and all(p.startswith(gap) for p in clean), clean)
                else:
                    self.assertEqual(clean, [], "against the double")
            for fault, line in faults:
                with self.subTest(rule_id, fault=fault):
                    problems = run_on(test, TaskDouble(bugs={fault}))
                    self.assertTrue(any(line in p for p in problems), f"{fault}: {problems}")

    def test_each_rule_test_passes_what_the_contract_allows(self):
        for rule_id, faults in ALLOWED.items():
            for fault in faults:
                with self.subTest(rule_id, fault=fault):
                    self.assertEqual(run_on(rule_test(rule_id), TaskDouble(bugs={fault})), [], fault)

    def test_the_file_tests_mask_the_hash_that_the_404_names(self):
        # The double's hidden 404 names the hash asked for. Unmasked, that message varies with the hash, so only its
        # head is held, and suffixleak passes. Masked, the unknown answers agree, and suffixleak fails.
        test = rule_test("R-FILE-5")
        with mock.patch("waystone_conformance.rules.messages_file.same_but_id", lambda value, sha: value):
            self.assertEqual(run_on(test, TaskDouble(bugs={"suffixleak"})), [])
        self.assertNotEqual(run_on(test, TaskDouble(bugs={"suffixleak"})), [])

class TheComparison(unittest.TestCase):
    """differences() on fixed answers, as D-42 is ruled: the hash, values derived from it and noise may differ."""

    def unknown(self, rid):
        return {"reason": "route_not_found", "message": f"no route GET /files/<sha256> (request {rid})"}

    def test_noise_that_splits_otherwise_in_carol_s_answer_passes(self):
        # A nanoid may hold a '-': carol's does, the three unknown ones do not.
        mine = self.unknown("aB3x-9Qz")
        self.assertEqual(differences(mine, self.unknown("aB3x9Qzk"), self.unknown("Zr81mPq0"),
                                     self.unknown("k2Lw7sXe")), [])

    def test_a_leak_in_a_value_derived_from_the_hash_fails(self):
        one = {"message": "no route GET /files/fc54daf6865c"}
        other = {"message": "no route GET /files/8d73a4981a60"}
        found = differences({"message": "a file 0123456789ab exists"}, one, dict(one), other)
        self.assertEqual(len(found), 1)
        self.assertIn('which does not match "no route GET /files/*"', found[0])

    def test_masking_holds_a_message_that_names_the_hash_to_equality(self):
        # Unmasked, a message that names the hash varies with it, so only its head is held and a leak after the
        # hash passes. Masked, the three unknown answers agree, and carol's must equal them.
        a, b, s = (sha256(x) for x in (b"a", b"b", b"s"))
        unknown = [{"message": f"no route GET /files/{h}"} for h in (a, a, b)]
        mine = {"message": f"no route GET /files/{s} (it exists)"}
        self.assertEqual(differences(mine, *unknown), [])
        masked = [same_but_id(u, h) for u, h in zip(unknown, (a, a, b))]
        self.assertEqual(len(differences(same_but_id(mine, s), *masked)), 1)
