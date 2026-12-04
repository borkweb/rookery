"""A transport double that serves the message and task model of the contract in memory, for the suite's own tests of
the rule tests.

It stands in for `Client` under `kit.Run` and the replayer: `send(method, path, headers, body, timeout)` returns a
`Response`. It serves posts, replies, edits, deletes, reactions, labels, channels and user schemas; files; tasks and
their operations, claims, leases on the test clock and lapses; needs; proof; cards and source cards; the inbox and
resolve; links, their removal, `/refs` and backlinks; board counts, task history, search, moves and batches;
idempotency keys; events (with a long-poll wait and pruning), the head and `/meta`; and the MCP endpoint, from
task_double_mcp.py. Every answer passes through the kit's schema and record checks, as a server's does.

It is built from behavior.md and the schemas, and checked against the recorded fixtures that test_task_double.py
replays. It is not a server: it has no shared tasks, it checks few arguments, and it answers 404 route_not_found for
every route it does not serve.

`bugs` names deliberate faults, one behavior each, so that a rule test can be shown to fail against it (see BUGS).
"""
import copy
import datetime
import hashlib
import json
import re
import secrets
import threading
import time
import unicodedata
import urllib.parse

from live_double import CAPABILITIES, SUPPORTED, VERSION, meta
from task_double_mcp import MCP_BUGS, McpMixin, McpReply
from waystone_conformance.http import Response
from waystone_conformance.replay import CONTROL_LITERAL

FINISHED = ("completed", "failed", "canceled")
MAX_BATCH = 100
MSG_ID = re.compile(r"^msg_[0-9a-z]{8,64}$")
TASK_OPS = ("claim", "join", "renew", "release", "complete", "fail", "block", "unblock", "reopen", "cancel", "assign",
            "needs", "break", "finish")
# A batch op -> the method and the route under /boards/{board}/ of its single endpoint; {t} is the op's target.
BATCH_OPS = {
    "message.post": ("POST", "messages"), "message.reply": ("POST", "messages/{t}/replies"),
    "message.edit": ("PATCH", "messages/{t}"), "message.delete": ("DELETE", "messages/{t}"),
    "message.react": ("POST", "messages/{t}/reactions"), "message.label": ("POST", "messages/{t}/labels"),
    "message.move": ("POST", "messages/{t}/move"), "message.resolve": ("POST", "messages/{t}/resolve"),
    "card.write": ("POST", "cards"), "card.close": ("POST", "cards/close"),
    "link.add": ("POST", "messages/{t}/links"), "link.remove": ("DELETE", "messages/{m}/links/{t}"),
    "link.resolve": ("POST", "links/{t}/resolve"), "schema.create": ("POST", "schemas"),
    "task.create": ("POST", "tasks"), "task.claimReady": ("POST", "tasks/claim-ready"),
    **{f"task.{name}": ("POST", f"tasks/{{t}}/{name}") for name in TASK_OPS},
}
STATES = ("waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled")
MAX_PAGE = 500
HOLDER = ("renew", "release", "complete", "fail", "block")
OWNER = ("unblock", "reopen", "cancel", "assign", "needs")
DEFAULT_LEASE, MIN_LEASE, MAX_LEASE, MAX_CHECKOUT = 1800000, 1000, 86400000, 259200000
AGENT = re.compile(r"^[a-z][a-z0-9:._-]{0,63}$")
SOURCE_NAME = re.compile(r"^[a-z][a-z0-9._-]{0,47}$")
SOURCE_REF = re.compile(r"^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$")
CHANNEL_FILTER = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}(/[a-z0-9][a-z0-9._-]{0,63}){0,7}/?$")
REF = re.compile(r"^(?:(?:([a-z0-9][a-z0-9._-]{0,63}):)?([a-z0-9][a-z0-9._-]{0,63}):)?(msg_[0-9a-z]{8,64})$")

# Each fault breaks one behavior; the rule test that checks that behavior must fail against it.
BUGS = {
    "ops_not_served": "every task operation route answers 404 route_not_found",
    "notice_lazy_status": "a link notice shows its target's status with lazy expiry, not the recorded one (R-LINK-7)",
    "notice_task_lazy": "a link notice keeps its target's recorded status but shows the task's state with lazy expiry "
                        "(R-LINK-7)",
    "replay_answer_cursor": "a keyed replay of a task create answers with its first answer's cursor (task.ready), not "
                            "task.created's (R-IDEM-2)",
    "replay_stored": "a replayed task create answers with the stored answer's cursor (task.ready), not task.created's",
    "channels_reversed": "GET /channels lists the channels in reverse order (R-MSG-12)",
    "own_no_manager": "a manager's edit is refused as message_not_owned (R-OWN-1)",
    "rev_on_label": "a label change raises the revision (R-REV-1)",
    "label_noop_event": "a label change that changes nothing still emits labels.changed (R-LABEL-3)",
    "schema_created_again": "the same schema definition again answers created: true (R-SCHEMA-2)",
    "file_first_name": "an upload shows the first uploader's name, not this person's (R-FILE-3)",
    "leak404": "a non-reader's 404 for a stored file says that the file exists (R-FILE-5)",
    "leak404_header": "a non-reader's 404 for a stored file carries a header that says the file exists (R-FILE-5)",
    "reqid": "every error carries a random requestId and Request-Id header, as the contract allows",
    "noisyleak": "every error message ends in a random request ID, and a non-reader's 404 for a stored file says that "
                 "the file exists (R-FILE-5)",
    "noisyleak_next": "every error's next ends in a random request ID, and a non-reader's 404 for a stored file says "
                      "there that the file exists (R-FILE-5)",
    "pathhdr": "every error carries an X-Request-Path header with the request's path, as the contract allows",
    "etag": "every error carries an ETag over its body, which names the path, as the contract allows",
    "truncleak": "a 404 for a file names the first 12 digits of its hash, and a non-reader's 404 for a stored file "
                 "says that the file exists (R-FILE-5)",
    "suffixleak": "a non-reader's 404 for a stored file names the hash, then says that the file exists (R-FILE-5)",
    "nanoid": "every error message ends in a random 8-character request ID; the one in a non-reader's 404 for a stored "
              "file holds a '-', as a nanoid may, the others do not, as the contract allows",
    "label_lags": "a claimed task's board.task label still says ready (R-TASK-1)",
    "cancel_completed": "cancel succeeds on a completed task (R-TASK-2)",
    "task_from_reply": "a task can be made from a reply (R-TASK-3)",
    "claim_create_waiting": "a create with claim: true on a waiting task answers 409 but keeps the task (R-TASK-4)",
    "empty_reason": "fail, block and cancel take an empty reason (R-TASK-5)",
    "proof_no_block": "the result reply of complete carries no proof blocks (R-TASK-6)",
    "list_stored_state": "GET /tasks filters by the stored state, so a lapsed claim still counts as claimed (R-TASK-7)",
    "release_no_ready": "release emits task.released but no task.ready (R-TASK-8)",
    "owner_before_state": "an owner operation checks the owner before the state (R-PREC-2)",
    "token_short": "a claim's token has 16 hex characters (R-CLAIM-1)",
    "claim_race": "a claim checks the state, lets other requests run, then writes (R-CLAIM-2, R-CLAIM-7)",
    "holder_actor": "a holder operation also requires the holder's actor (R-CLAIM-3)",
    "token_in_read": "the task view's claim shows the token (R-CLAIM-4)",
    "assign_person_only": "a task for an actor may be claimed by any actor of that person (R-CLAIM-5)",
    "record_by_person": "a held-claim record serves every actor of the person (R-CLAIM-6)",
    "claim_ready_ignores_for": "claim-ready picks a task assigned to someone else (R-CLAIM-7)",
    "idem_kind_by_route": "the key scope's kind is the route with its IDs masked, so claims of two tasks, or "
                          "claim-ready in two channels, share one scope (R-IDEM-3)",
    "source_update_replay_broken": "a key replay of a source card's update answers 500 internal (R-SOURCE-2, "
                                   "R-BATCH-6)",
    "source_update_ignores_links": "a source card's update ignores its links, so a new link replays the card "
                                   "(R-SOURCE-2, SQ-2)",
    "card_cursor_first_event": "a card with links answers the cursor of its message.posted, not of its last link.added "
                               "(R-EVT-9)",
    "card_extra_key": "the message in a card's result carries a 15th key (R-MSG-1)",
    "reserved_condition_refused": "a label condition that names a reserved key gets 400 reserved_label (R-LABEL-5)",
    "claim_ready_newest": "claim-ready takes the newest matching ready task, not the oldest (R-CLAIM-7)",
    "read_writes": "a thread read records a lapsed claim's expiry (R-LEASE-1)",
    "expiry_as_writer": "task.expired and its task.ready carry the actor whose write recorded them (R-LEASE-2)",
    "expire_race": "a lapse is checked, other requests run, then the expiry is written without a second check "
                   "(R-LEASE-2)",
    "lapsed_holder_ok": "a holder operation with the right credentials passes after the lease lapsed (R-LEASE-3)",
    "checkout_stored": "a checkout's lease is stored as the task's leaseMs (R-LEASE-4)",
    "poll_no_sweep": "a long-poll never records a lapse (R-LEASE-5)",
    "checkout_clamped_24h": "a checkout lease is clamped to maxLeaseMs (R-LEASE-6)",
    "break_no_manage": "break needs only the claim grant (R-LEASE-7)",
    "poll_sweeps_unreadable": "a long-poll records lapses on the boards of its ids messages, readable or not "
                              "(R-LEASE-5)",
    "wait_on_test_clock": "a long-poll's wait runs on the frozen test clock, so it returns at once (R-LEASE-8)",
    "needs_dupes": "needs keep a repeated need (R-NEEDS-1)",
    "needs_no_cycle": "needs never check for a cycle (R-NEEDS-2)",
    "ready_same_board": "completing a need readies only the waiters on its own board (R-NEEDS-3)",
    "ended_need_done": "a failed or canceled need counts as done, so its waiter becomes ready (R-NEEDS-4)",
    "needs_no_ready_event": "needs that ready a task emit no task.ready (R-NEEDS-5)",
    "reopen_keeps_reason": "reopen leaves the task's reason as it was (R-NEEDS-5)",
    "needs_need_read": "a need on a board the person cannot read gets 422 invalid_needs (R-NEEDS-6)",
    "refs_full_unreadable": "GET /refs gives the full target of a message the person cannot read (R-NEEDS-6)",
    "note_is_proof": "a note alone satisfies complete and a done card (R-PROOF-1)",
    "exit_code_ignored": "a non-zero exit code passes complete (R-PROOF-2)",
    "file_unverified": "a file item is stored verified: false (R-PROOF-3)",
    "url_any_scheme": "a url item takes any scheme (R-PROOF-4)",
    "caller_verified": "a command item keeps the caller's verified (R-PROOF-5)",
    "origin_no_label": "a client-verified command item gives its reply no waystone.origin (R-PROOF-6)",
    "require_verified_ignored": "complete never checks requireVerified (R-PROOF-7)",
    "output_head": "a command's output keeps its first 4,000 characters (R-PROOF-8)",
    "attach_dupes": "a file named twice in the proof is attached twice (R-PROOF-9)",
    "unknown_kind_note": "a proof item of an unknown kind is stored as a note (R-PROOF-11)",
    "card_text_plain": "a card's text is did's first line, with no [<status>] (R-CARD-1)",
    "card_no_length_limits": "a card's asked, did and next have no length limit (R-CARD-2)",
    "card_recommendation_unchecked": "a card's recommendation need not be an option label (R-CARD-2)",
    "card_channel_bare": "a card with no channel goes to the channel <repo>, not cards/<repo> (R-CARD-3)",
    "card_labels_unchecked": "a card's caller labels may name reserved keys (R-CARD-4)",
    "card_for_ignored": "a card's inbox item is for its author's person even with for (R-CARD-6)",
    "card_links_after_write": "a card is written before its link targets are checked (R-CARD-7)",
    "inbox_no_stuck": "the inbox lists no stuck items (R-INBOX-1)",
    "task_item_for_blocker": "a task item is for the person who blocked it (R-INBOX-2)",
    "inbox_repo_ignored": "the inbox ignores its repo filter (R-INBOX-3)",
    "choice_any_answer": "resolve sets waystone.choice to any answer, not only an option label (R-INBOX-4)",
    "resolve_reply_first": "resolving a blocked task writes the reply before it unblocks the task (R-INBOX-5)",
    "dismiss_no_note": "a dismiss reply leaves out the note (R-INBOX-6)",
    "resolve_any_reader": "anyone who can read the board may resolve an item (R-INBOX-7)",
    "resolve_agent_ok": "an agent may resolve an item (R-INBOX-8)",
    "resolve_closed_card": "a resolved card can be resolved again (R-INBOX-9)",
    "notice_resolve_grant": "the resolve grant lets another person resolve a link notice (R-INBOX-10)",
    "source_key_global": "a source card's key ignores the board, so the same key on another board updates it "
                         "(R-SOURCE-1)",
    "source_same_edits": "a source card written again unchanged is edited, with a new revision and an event "
                         "(R-SOURCE-2)",
    "source_moves_channel": "a source card update moves the card to the new channel (R-SOURCE-2)",
    "source_any_actor": "any actor may write a source card (R-SOURCE-3)",
    "source_guard_person": "the source card guard lets the card's person through, as R-OWN-1 does (R-SOURCE-4)",
    "close_no_choice": "closing a source card never sets waystone.choice (R-SOURCE-5)",
    "close_again_event": "closing a closed source card writes its reply and labels again (R-SOURCE-5)",
    "resolve_source_ok": "resolve answers a source card like any card (R-SOURCE-6)",
    "inbox_source_null": "every inbox item carries source: null (R-SOURCE-7)",
    "claim_no_sweep": "a claim does not record a lapse first, so a lapsed task answers task_claimed (R-CLAIM-8)",
    "needs_ready_while_waiting": "needs that leaves a task waiting still emits task.ready (R-TASK-8)",
    "no_held_records": "the server keeps no held-claim records, so a holder operation must present the claim's "
                       "credentials (R-CLAIM-6 fails; the R-TASK-2 table does not)",
    "token_in_task_item": "a blocked task's inbox item names the token of the claim that blocked it (R-CLAIM-4)",
    "link_shared_pair": "a second person who links the same pair gets the first person's link as a replay (R-LINK-1)",
    "link_from_reply": "a reply may be the source of a link (R-LINK-1)",
    "link_status_stored": "a link's target status is the stored task state, with no lazy expiry (R-LINK-2)",
    "link_card_message": "a link to a card has the status message, not the card's waystone.status (R-LINK-2)",
    "full_without_task": "a full target of a task leaves out the task (R-LINK-3)",
    "stub_kind": "a stub target also carries its kind (R-LINK-4)",
    "stub_author": "a stub target's ref names the target's author in place of the server (R-LINK-4)",
    "refs_unknown_skipped": "GET /refs leaves out an unknown ID instead of answering 404 (R-LINK-5)",
    "refs_sorted": "GET /refs answers in the order of the IDs' text, not the order asked (R-LINK-5)",
    "stub_event_payload": "a stub event keeps its payload (R-LINK-6)",
    "stub_event_board_only": "GET /events?ids= leaves out the events of a thread's replies (R-LINK-6)",
    "notice_on_lapse": "an inbox read opens a link notice for a lapse that no write has recorded (R-LINK-7)",
    "notice_keeps_first": "a replaced link notice keeps the first notice's previousStatus (R-LINK-7)",
    "refs_skip_empty": "GET /refs skips an empty entry in ids instead of refusing it (R-LINK-5)",
    "link_event_full_target": "link.added and link.removed carry the target as the actor may read it, so every "
                              "reader of the source board sees a full target (R-PERM-5)",
    "batch_link_remove_leaks": "a batch link.remove finds the link's source on any board, so a hidden link answers "
                               "about its source message and a moved one with 409 message_moved (R-BATCH-5, D-42)",
    "link_remove_author": "the source message's author may remove another person's link (R-LINK-8)",
    "link_remove_any_actor": "any actor of the link creator's person may remove the link (R-LINK-8)",
    "counts_stored_state": "counts show the stored task state, so a lapsed claim counts as claimed (R-VIEW-1)",
    "counts_record_lapse": "counts record the lapses they count, as a write would (R-VIEW-1)",
    "counts_deleted_card": "the open card count includes a deleted card (R-VIEW-1)",
    "counts_forbidden_tells": "a non-reader's 403 for counts says how many tasks the board holds (R-VIEW-1)",
    "history_never_truncated": "a task's history is never truncated: false, even after its events were pruned "
                               "(R-VIEW-2)",
    "history_from_task": "truncated looks only at events from task.created on, not at the root's earlier events "
                         "(R-VIEW-2)",
    "history_no_replies": "a task's history leaves out the events of its replies (R-VIEW-2)",
    "backlinks_link_unreadable": "a backlink from a board the person cannot read shows the link (R-VIEW-3)",
    "backlinks_newest_first": "backlinks are listed newest first (R-VIEW-3)",
    "backlinks_any_token": "backlinks take a page token that the server never issued, as the first page (R-VIEW-3)",
    "search_full_fold": "search folds case fully, so strasse finds Straße (R-SEARCH-1)",
    "search_normalized": "search compares text in NFC, so a decomposed é finds a precomposed one (R-SEARCH-1)",
    "search_labels": "search also matches label values (R-SEARCH-1)",
    "search_wide_any": "search takes any value of wide (R-SEARCH-1)",
    "search_offset_pages": "a search page token is an offset into the hits as they are now, so a hit written between "
                           "pages repeats one (R-SEARCH-2)",
    "search_any_query_token": "a search page token works with another query (R-SEARCH-2)",
    "search_boards_404": "search answers 404 board_not_found for a boards entry that does not exist (R-SEARCH-2)",
    "search_q_first": "search checks q before boards (R-SEARCH-2)",
    "search_page_first": "search checks page before channel (R-SEARCH-2)",
    "search_deleted": "search finds a deleted message by its text before the delete (R-SEARCH-3)",
    "search_unreadable": "search finds messages on boards the person cannot read (R-SEARCH-3)",
    "search_next_counts_hidden": "a search's next counts hits on boards the person cannot read (R-SEARCH-3)",
    "search_sweeps": "a search records the lapses on the boards it reads (R-SEARCH-3)",
    "batch_reversed": "a batch runs its ops last to first (R-BATCH-1)",
    "batch_undo_on_error": "a failed op undoes the batch's earlier ops (R-BATCH-2)",
    "batch_ignores_stop": "a batch goes on after a failed op even with stopOnError (R-BATCH-3)",
    "batch_skip_no_index": "an op skipped by stopOnError has an error that does not name the failed op (R-BATCH-3)",
    "batch_key_optional": "a batch op may leave out idempotencyKey (R-BATCH-4)",
    "batch_header_agent": "an op with no agent acts as the batch's Waystone-Agent (R-BATCH-4)",
    "batch_status_200": "every op that succeeds is reported with status 200 (R-BATCH-5)",
    "batch_keys_store_errors": "a batch op's key also stores a failed answer, so the op is not run again (R-BATCH-6)",
    "batch_limit_after": "a batch over maxBatchOps applies its first maxBatchOps ops, then refuses (R-BATCH-7)",
    "batch_no_version": "a batch with an old Waystone-Contract runs its ops (R-BATCH-8)",
    "batch_board_whole": "a batch op on a board that does not exist refuses the whole batch (R-BATCH-8)",
    "batch_depends_ignored": "dependsOn is ignored (R-BATCH-9)",
    "batch_depends_shape": "dependsOn takes any list (R-BATCH-9)",
    "skipped_dep_applies": "an op whose dependency was skipped, not failed, is applied (R-BATCH-9)",
    "always_skip_dependents": "an op with any dependsOn is skipped, even when its dependencies succeeded (R-BATCH-9)",
    "forward_dep_allowed": "dependsOn may name a later op (R-BATCH-9)",
    "stop_skip_forgotten": "an op that stopOnError skips is not counted as skipped for dependsOn (R-BATCH-9)",
    "forbidden_tells_exists": "a non-reader's 403 for a task's history or a message's backlinks says the ID exists "
                              "(R-VIEW-2, R-VIEW-3)",
    "search_total_header": "a search answer has X-Total-Count, the hits before unreadable boards are left out "
                           "(R-SEARCH-3)",
    "links_thread_header": "a link list has X-Thread-Size, the replies of its targets, stubs included (R-LINK-4)",
    "backlinks_thread_header": "a backlinks answer has X-Thread-Size, the replies of its sources, stubs included "
                               "(R-VIEW-3)",
    "link_resolve_any_body": "a link notice resolve takes a body with neither answer nor dismiss (R-INBOX-6)",
    "link_resolve_target_first": "a link notice resolve checks the link before the arguments (R-INBOX-6)",
    "backlinks_exists_first": "backlinks check that the message exists before the person may read the board "
                              "(R-VIEW-3)",
    "history_exists_first": "a task's history checks that the task exists before the person may read the board "
                            "(R-VIEW-2)",
    "batch_stop_wins": "with stopOnError, an op that depends on a failed op gets usage, not dependency_failed "
                       "(R-BATCH-9)",
    "move_root_only": "a move leaves the root's replies on the old board (R-MOVE-1)",
    "move_drops_links": "a move drops the links from the moved root (R-MOVE-1)",
    "move_resets_task": "a move makes the moved task ready (R-MOVE-1)",
    "move_any_writer": "anyone with write on both boards may move a root (R-MOVE-2)",
    "move_owner_first": "a move checks the mover before the target board, so an unknown board gets 403 (R-MOVE-2)",
    "move_others_ok": "a root with another person's reply or link moves without manage (R-MOVE-2)",
    "move_deleted_reply_counts": "a soft-deleted reply by another person still needs manage to move (R-MOVE-2)",
    "move_source_person": "the source card's person may move it, as R-OWN-1 lets an author's person (R-MOVE-2)",
    "move_source_key_clash": "a source card moves onto a board where its key already names a card (R-MOVE-2)",
    "move_claimed_ok": "a claimed task moves (R-MOVE-3)",
    "move_old_path_404": "the old path of a moved message answers 404 message_not_found (R-MOVE-4)",
    "move_needs_old_board": "a need on a moved task still names its old board (R-MOVE-5)",
    "move_links_old_board": "a link to a moved message still names its old board (R-MOVE-5)",
    "move_event_new_only": "a move emits message.moved only on the new board (R-MOVE-6)",
    "link_remove_owner_first": "a link removal checks the remover before the link, so an unknown link gets 403 "
                               "(R-LINK-8)",
}
BUGS.update(MCP_BUGS)


class Err(Exception):
    def __init__(self, status, reason, hint=None, message=None, headers=(), leak=None, extra=None, next_=()):
        super().__init__(reason)
        self.status, self.reason, self.hint, self.headers, self.leak = status, reason, hint, list(headers), leak
        self.extra, self.next = extra or {}, list(next_)
        self.message = message or reason.replace("_", " ")


def error_body(e):
    return {"reason": e.reason, "message": e.message, "hint": e.hint, "next": e.next, **e.extra}


def stamp(ms):
    return datetime.datetime.fromtimestamp(ms // 1000, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + \
        f"{ms % 1000:03d}Z"


def parse_stamp(ts):
    m = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$", ts)
    whole = datetime.datetime.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S").replace(tzinfo=datetime.timezone.utc)
    return int(whole.timestamp()) * 1000 + int((m.group(2) or "0").ljust(3, "0")[:3])


def person_of(actor):
    return actor.split("/", 1)[0]


def cut(text, n):
    """At most n code points; a cut text ends with an ellipsis."""
    return text if len(text) <= n else text[:n - 1] + "…"


class TaskDouble(McpMixin):
    def __init__(self, bugs=(), replay_stored=False):
        self.bugs = set(bugs) | ({"replay_stored"} if replay_stored else set())
        self.check_person = None  # with needs_need_read, the person whose needs op is checked
        unknown = self.bugs - set(BUGS)
        if unknown:
            raise ValueError(f"unknown bugs {sorted(unknown)}")
        self.base_url = "http://double.invalid"
        # The double serves no shared tasks, as a server with the shared-tasks capability off: join and finish are
        # routes it does not serve. With it on, every task here is a single task, so they get task_not_shared.
        self.shared_tasks = False
        self.out_headers = []  # headers that a route adds to a success
        self.lock = threading.RLock()
        self.reset({})

    # --- state ---

    def reset(self, body):
        self.server = body.get("serverName", "test")
        self.tokens = {p["person"]: p["token"] for p in body.get("persons", [])}
        self.persons = {t: p for p, t in self.tokens.items()}
        self.boards = {b["name"]: b for b in body.get("boards", [])}
        self.origins = (body.get("proofPolicy") or {}).get("origins", ["server"])
        self.max_checkout = body.get("maxCheckoutLeaseMs", MAX_CHECKOUT)
        self.max_wait = body.get("maxWaitMs", 20000)
        self.frozen = parse_stamp(body.get("clock") or "2030-01-01T00:00:00.000Z")
        self.offset = 0
        self.events = []
        self.msgs = {}  # id -> record
        self.order = []  # message IDs in insertion order
        self.held = {}  # (task id, actor) -> (epoch, token)
        self.files = {}  # sha -> {"bytes", "uploads": {person: metadata}}
        self.schemas = {}  # (board, name, version) -> definition
        self.links = {}  # link id -> record
        self.notices = {}  # link id -> {"previous", "seq", "at"}
        self.seq = 0
        self.keys = {}  # (actor, board, kind, key) -> what the first request returned
        self.retention = body.get("eventRetentionMs", 2592000000)
        self.pruned = 0  # the number of events deleted from the front of the log (the watermark)
        self.pages = {}  # page token -> (kind, its query, the position the next page starts after)
        self.mcp_reset(body)

    def now(self):
        return self.frozen if self.frozen is not None else int(time.time() * 1000) + self.offset

    def head(self):
        return f"c{len(self.events):010d}"

    def next_seq(self):
        self.seq += 1
        return self.seq

    def qid(self, board, mid):
        return f"{self.server}:{board}:{mid}"

    # --- transport ---

    def send(self, method, path, headers=None, body=None, timeout=None):
        h = {k.lower(): v for k, v in (headers or {}).items()}
        url = urllib.parse.urlsplit(path)
        query = {k: v[-1] for k, v in urllib.parse.parse_qs(url.query, keep_blank_values=True).items()}
        self.out_headers = []
        try:
            if method == "GET" and url.path == "/events" and int(query.get("wait") or 0) > 0:
                status, out = self.long_poll(h, query)
            else:
                with self.lock:
                    status, out = self.route(method, url.path, query, h, body)
        except Err as e:
            status, out = e.status, error_body(e)
            extra = e.headers
            if "reqid" in self.bugs:
                out["requestId"] = secrets.token_hex(8)
                extra = extra + [("Request-Id", secrets.token_hex(8))]
            noise = f"(request {secrets.token_hex(8)})"
            if "noisyleak" in self.bugs:
                out["message"] = f"{e.leak or out['message']} {noise}"
            if "noisyleak_next" in self.bugs:
                out["next"] = out["next"] + [f"{e.leak or 'try again'} {noise}"]
            if "pathhdr" in self.bugs:
                extra = extra + [("X-Request-Path", url.path)]
            if "nanoid" in self.bugs:
                alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
                rid = "".join(secrets.choice(alphabet) for _ in range(8))
                out["message"] = f"{out['message']} (request {rid[:4] + '-' + rid[5:] if e.leak else rid})"
            if "etag" in self.bugs:
                extra = extra + [("ETag", '"' + hashlib.sha256(json.dumps(out).encode()).hexdigest()[:16] + '"')]
        else:
            extra = list(self.out_headers)
        hs = [("Waystone-Contract-Supported", SUPPORTED)] + extra
        if isinstance(out, McpReply):
            hs += out.headers
            if out.body is None:
                return Response(out.status, hs, b"", 0.0, 0.0)
            hs.append(("Content-Type", "application/json"))
            return Response(out.status, hs, json.dumps(out.body).encode(), 0.0, 0.0)
        if isinstance(out, bytes):
            hs.append(("Content-Type", "application/octet-stream"))
            raw = b"" if method == "HEAD" else out
        else:
            hs.append(("Content-Type", "application/json"))
            raw = b"" if method == "HEAD" else json.dumps(out).encode()
        return Response(status, hs, raw, 0.0, 0.0)

    def json_body(self, body):
        if not body:
            return {}
        try:
            out = json.loads(body)
        except ValueError:
            raise Err(400, "usage") from None
        if not isinstance(out, dict):
            raise Err(400, "usage")
        return out

    def who(self, h, control=False):
        auth = h.get("authorization", "")
        token = auth[7:] if auth.startswith("Bearer ") else None
        if control:
            if token != CONTROL_LITERAL:
                raise Err(401, "unauthenticated")
            return None
        if token not in self.persons:
            raise Err(401, "unauthenticated")
        person = self.persons[token]
        agent = h.get("waystone-agent")
        if agent is None or agent == "user":
            return person
        if not AGENT.match(agent):
            raise Err(400, "invalid_profile")
        return f"{person}/{agent}"

    def board(self, name):
        if name not in self.boards:
            raise Err(404, "board_not_found")
        return name

    def perms(self, person, board):
        g = self.boards[board]["grants"]
        return set(g.get(person, [])) | set(g.get("*", []))

    def need_perm(self, actor, board, perm):
        if perm == "write" and getattr(self, "mcp_skip_write", False):
            return
        if perm == "write" and getattr(self, "mcp_write_as_read", False):
            perm = "read"
        if perm not in self.perms(person_of(actor), board):
            raise Err(403, "forbidden")

    def can_read(self, person, board):
        return "read" in self.perms(person, board)

    # --- routes ---

    def route(self, m, p, q, h, raw):
        if p == "/mcp":
            return self.mcp_route(m, h, raw)
        if p.startswith("/test/"):
            self.who(h, control=True)
            return self.test_route(m, p, self.json_body(raw))
        if p == "/batch" and "batch_no_version" not in self.bugs:
            version = tuple(int(x) for x in re.findall(r"\d+", h.get("waystone-contract") or VERSION)[:3])
            if version < (0, 2, 0):
                sent = h.get("waystone-contract")
                raise Err(426, "upgrade_required", "update the waystone client", headers=[
                    ("Upgrade", f"waystone-contract/{VERSION}")], extra={
                    "upgrade": "client", "contract": {"minimum": "0.2.0", "current": VERSION}, "clientVersion": sent},
                    message=f"this server accepts contract 0.2.0 and later 0.x versions; the client sent {sent}")
        if m == "GET" and p == "/meta":
            out = meta(True, CAPABILITIES)
            out["limits"]["maxCheckoutLeaseMs"] = self.max_checkout
            out["limits"]["maxWaitMs"] = self.max_wait
            out["limits"]["eventRetentionMs"] = self.retention
            out["limits"]["mcpSessionIdleMs"] = self.idle_ms
            out["proofPolicy"] = {"origins": list(self.origins)}
            out["now"] = stamp(self.now())
            return 200, out
        actor = self.who(h)
        if p.startswith("/files/"):
            return self.file_route(m, p.rsplit("/", 1)[1], actor, h, raw)
        if m == "GET" and p == "/events/head":
            return 200, {"cursor": self.head()}
        if m == "GET" and p == "/events":
            return 200, self.pull(actor, q, sweep=False)
        if m == "GET" and p == "/inbox":
            return 200, self.inbox(person_of(actor), q)
        if m == "GET" and p == "/refs":
            return 200, self.refs(actor, q)
        if m == "POST" and p == "/batch":
            return 200, self.batch(h, self.json_body(raw))
        if m == "GET" and p == "/search":
            return 200, self.search(actor, q)
        if m == "GET" and "counts_forbidden_tells" in self.bugs and p.endswith("/counts"):
            name = p.split("/")[2]
            if name in self.boards and not self.can_read(person_of(actor), name):
                n = sum(1 for r in self.msgs.values() if r["board"] == name and r["task"])
                raise Err(403, "forbidden", message=f"forbidden ({n} tasks)")
        seg = p.strip("/").split("/")
        if len(seg) < 3 or seg[0] != "boards":
            raise Err(404, "route_not_found")
        b = self.board(seg[1])
        rest = seg[2:]
        body = self.json_body(raw) if m in ("POST", "PATCH", "PUT") else {}
        if m == "GET":
            if len(rest) == 3 and rest[0] in ("messages", "tasks") and f"{rest[2]}_exists_first" in self.bugs:
                self.find(b, rest[1], live=False)
            if len(rest) == 3 and rest[2] in ("history", "backlinks") and rest[1] in self.msgs and \
                    "forbidden_tells_exists" in self.bugs and not self.can_read(person_of(actor), b):
                raise Err(403, "forbidden", message="forbidden (it exists)")
            self.need_perm(actor, b, "read")
            return self.read_route(actor, b, rest, q)
        return self.write_route(m, actor, b, rest, body, h)

    def test_route(self, m, p, body):
        if m == "POST" and p == "/test/reset":
            self.reset(body)
            return 200, {"reset": True, "cursor": self.head()}
        if p == "/test/clock" and m == "PUT":
            if body.get("now") is None:
                if self.frozen is not None:
                    self.offset = self.frozen - int(time.time() * 1000)
                self.frozen = None
            else:
                self.frozen = parse_stamp(body["now"])
            return 200, self.clock_state()
        if p == "/test/prune" and m == "POST":
            old = self.now() - self.retention
            n = self.pruned
            while n < len(self.events) and parse_stamp(self.events[n]["createdAt"]) < old:
                n += 1
            pruned, self.pruned = n - self.pruned, n
            return 200, {"pruned": pruned}
        if p == "/test/clock" and m == "GET":
            return 200, self.clock_state()
        if p == "/test/clock/advance" and m == "POST":
            if self.frozen is not None:
                self.frozen += body["ms"]
            else:
                self.offset += body["ms"]
            return 200, self.clock_state()
        raise Err(404, "route_not_found")

    def clock_state(self):
        return {"now": stamp(self.now()), "frozen": self.frozen is not None}

    def read_route(self, actor, b, rest, q):
        if "read_writes" in self.bugs:
            self.sweep(b, None)
        if rest == ["tasks"]:
            return 200, self.task_list(b, q)
        if rest == ["counts"]:
            return 200, self.counts(b)
        if len(rest) == 3 and rest[0] == "messages" and rest[2] == "backlinks":
            return 200, self.backlinks(actor, self.find(b, rest[1], live=False), q)
        if rest == ["threads"]:
            return 200, self.channel_page(b, q)
        if rest == ["channels"]:
            counts = {}
            for i in self.order:
                rec = self.msgs[i]
                if rec["board"] == b and not rec["m"]["re"] and not rec["deleted"]:
                    counts[rec["m"]["channel"]] = counts.get(rec["m"]["channel"], 0) + 1
            names = sorted(counts, reverse="channels_reversed" in self.bugs)
            return 200, {"channels": [{"channel": c, "count": counts[c]} for c in names]}
        if len(rest) == 2 and rest[0] == "messages":
            return 200, self.thread_view(self.find(b, rest[1], live=False), actor)
        if len(rest) == 3 and rest[0] == "messages" and rest[2] == "links":
            rec = self.find(b, rest[1], live=False)
            mine = [lk for lk in self.links.values() if lk["from"] == rec["id"]]
            if "links_thread_header" in self.bugs:
                self.out_headers.append(("X-Thread-Size", str(sum(self.replies_of(lk["to"]) for lk in mine))))
            # The double never pages a link list: its links are small (R-BOUND-5).
            return 200, {"links": [self.view_link(lk, actor) for lk in mine], "cursor": self.head(), "more": False}
        if len(rest) == 3 and rest[0] == "tasks" and rest[2] == "history":
            rec = self.task_rec(b, rest[1])
            after = max(int((q.get("after") or "c0")[1:] or 0), self.pruned)
            key = "_mid" if "history_no_replies" in self.bugs else "_root"
            evs = [self.public(e) for e in self.events[after:] if e.get(key) == rec["id"]]
            limit = min(int(q.get("limit") or 100), MAX_PAGE)
            more = len(evs) > limit
            gone = self.events[:self.pruned]
            if "history_from_task" in self.bugs:
                gone = [e for e in gone if e["type"].startswith("task.")]
            truncated = any(e.get("_root") == rec["id"] for e in gone) and "history_never_truncated" not in self.bugs
            return 200, {"events": evs[:limit], "cursor": evs[limit - 1]["cursor"] if more else self.head(),
                         "more": more, "truncated": truncated}
        raise Err(404, "route_not_found")

    def write_route(self, m, actor, b, rest, body, h):
        key = h.get("idempotency-key")
        if key is None:
            return self.write_op(m, actor, b, rest, body, h)
        scope = (person_of(actor) if h.get("x-mcp-key-person") else actor, b, self.key_kind(m, rest, body), key)
        self.sweep(b, actor)
        if scope in self.keys:
            if "error" in self.keys[scope]:
                raise self.keys[scope]["error"]
            return self.replay(self.keys[scope])
        try:
            status, out = self.write_op(m, actor, b, rest, body, h)
        except Err as e:
            if "batch_keys_store_errors" in self.bugs and h.get("x-batch-op"):
                self.keys[scope] = {"error": e}
            raise
        # A source card's update (200) is no create: its replay answers the stored response (R-IDEM-4).
        update = m == "POST" and rest == ["cards"] and status == 200
        self.keys[scope] = {"status": status, "out": copy.deepcopy(out), "create": m == "POST" and rest in (
            ["messages"], ["tasks"], ["cards"]) and "token" not in out and not update,
            "task": m == "POST" and rest == ["tasks"], "update": update}
        return status, out

    def replay(self, stored):
        """R-IDEM-2: a create returns the object as stored now with its first cursor; R-IDEM-4: any other write returns
        its stored response; R-IDEM-9: a claim result whose claim ended carries token: null."""
        if stored.get("update") and "source_update_replay_broken" in self.bugs:
            raise Err(500, "internal")
        out = copy.deepcopy(stored["out"])
        if stored["create"] and out.get("ref"):
            rec = self.msgs[out["ref"].rsplit(":", 1)[1]]
            first = rec["task"]["created"] if stored["task"] and "replay_answer_cursor" not in self.bugs else \
                out["cursor"]
            out = self.write_result(rec, first, task=bool(rec["task"]))
        if "token" in out:
            rec = self.msgs[out["ref"].rsplit(":", 1)[1]]
            c = rec["task"]["claim"]
            if not c or c["epoch"] != out["epoch"] or self.lapsed(rec):
                out["token"] = None
        out["replayed"] = True
        return 200, out

    def key_kind(self, m, rest, body):
        """The kind of a key's scope (R-IDEM-3): message, task, or the operation and its target."""
        if "idem_kind_by_route" in self.bugs:
            return (m, "/".join(x if not x.startswith(("msg_", "lnk_")) else "*" for x in rest))
        if m == "POST" and (rest in (["messages"], ["cards"]) or (len(rest) == 3 and rest[2] == "replies")):
            return ("message",)
        if m == "POST" and rest == ["tasks"]:
            return ("task",)
        if rest == ["tasks", "claim-ready"]:
            return ("claim-ready", body.get("channel"))
        if rest == ["cards", "close"]:
            return ("card close", body.get("source"), body.get("sourceRef"))
        if rest == ["schemas"]:
            return ("schema create", body.get("schema"))
        # Every other write's route holds its operation and its target's ID.
        return (m, *rest)

    def write_op(self, m, actor, b, rest, body, h):
        if m == "POST" and rest == ["messages"]:
            self.need_perm(actor, b, "write")
            self.sweep(b, actor)
            return 201, self.post(actor, b, body)
        if m == "POST" and rest == ["schemas"]:
            return self.schema_create(actor, b, body)
        if m == "POST" and rest == ["tasks"]:
            return self.create(actor, b, body)
        if m == "POST" and rest == ["tasks", "claim-ready"]:
            return 200, self.claim_ready(actor, b, body)
        if m == "POST" and rest == ["cards"]:
            return self.card(actor, b, body)
        if m == "POST" and rest == ["cards", "close"]:
            return 200, self.card_close(actor, b, body)
        if m == "POST" and len(rest) == 3 and rest[0] == "links" and rest[2] == "resolve":
            return 200, self.link_resolve(actor, b, rest[1], body)
        if m == "POST" and len(rest) == 3 and rest[0] == "tasks":
            if "ops_not_served" in self.bugs:
                raise Err(404, "route_not_found")
            return 200, self.task_op(actor, b, rest[1], rest[2], body, h)
        if len(rest) >= 2 and rest[0] == "messages":
            mid = rest[1]
            if m == "PATCH" and len(rest) == 2:
                return 200, self.edit(actor, b, mid, body)
            if m == "DELETE" and len(rest) == 2:
                return 200, self.delete(actor, b, mid)
            if m == "POST" and rest[2:] == ["replies"]:
                self.need_perm(actor, b, "write")
                self.sweep(b, actor)
                return 201, self.reply(actor, b, mid, body)
            if m == "POST" and rest[2:] == ["reactions"]:
                return 200, self.react(actor, b, mid, body)
            if m == "POST" and rest[2:] == ["labels"]:
                return 200, self.label(actor, b, mid, body)
            if m == "POST" and rest[2:] == ["resolve"]:
                return 200, self.resolve(actor, b, mid, body)
            if m == "POST" and rest[2:] == ["links"]:
                return self.link_add(actor, b, mid, body)
            if m == "POST" and rest[2:] == ["move"]:
                return 200, self.move(actor, b, mid, body)
            if m == "DELETE" and len(rest) == 4 and rest[2] == "links":
                return 200, self.link_remove(actor, b, mid, rest[3])
        raise Err(404, "route_not_found")

    # --- messages ---

    def new_id(self):
        return f"msg_{len(self.order) + 1:020d}"

    def add_message(self, b, actor, channel, text, re_=None, reply_to=None, labels=None, blocks=None,
                    attachments=None, mid=None):
        mid = mid or self.new_id()
        msg = {"id": mid, "channel": channel, "text": text, "re": re_, "replyTo": reply_to, "by": actor,
               "labels": dict(labels or {}), "reactions": {}, "attachments": list(attachments or []),
               "blocks": list(blocks or []), "from": None, "noSync": True, "revision": 1,
               "createdAt": stamp(self.now())}
        rec = {"id": mid, "board": b, "m": msg, "deleted": False, "task": None, "source": None,
               "seq": self.next_seq()}
        self.msgs[mid] = rec
        self.order.append(mid)
        return rec

    def moved_from(self, rec, b):
        """R-MOVE-4: a message that left board b answers 409 message_moved there, with its new ID first in next."""
        if rec is not None and rec["board"] != b and b in rec.get("was", ()) and "move_old_path_404" not in self.bugs:
            raise Err(409, "message_moved", next_=[self.qid(rec["board"], rec["id"])],
                      message=f"{rec['id']} moved to {rec['board']}")

    def find(self, b, mid, live=True):
        rec = self.msgs.get(mid)
        self.moved_from(rec, b)
        if rec is None or rec["board"] != b:
            raise Err(404, "message_not_found", "ids look like msg_...; read the channel to find one")
        if live and rec["deleted"]:
            raise Err(409, "message_deleted")
        return rec

    def check_labels(self, labels):
        for k in labels or {}:
            if k.startswith(("board.", "waystone.")):
                raise Err(400, "reserved_label")

    def proposed(self, body):
        """R-ID-2: a proposed ID that matches the grammar and is not in use, or None."""
        pid = body.get("id")
        if pid is None:
            return None
        if not isinstance(pid, str) or not MSG_ID.match(pid):
            raise Err(400, "usage")
        if pid in self.msgs:
            raise Err(409, "message_exists", "propose another ID", message=f"{pid} is already in use")
        return pid

    def post(self, actor, b, body):
        if not body.get("text"):
            raise Err(400, "usage")
        self.check_labels(body.get("labels"))
        pid = self.proposed(body)
        rec = self.add_message(b, actor, body["channel"], body["text"], labels=body.get("labels"),
                               attachments=self.attachments(actor, body.get("attachments") or []), mid=pid)
        return self.write_result(rec, self.emit(b, "message.posted", actor, {}, rec))

    def reply(self, actor, b, mid, body):
        target = self.find(b, mid)
        root = target["m"]["re"] or target["id"]
        pid = self.proposed(body)
        rec = self.add_message(b, actor, self.msgs[root]["m"]["channel"], body["text"], re_=root,
                               reply_to=target["id"] if target["m"]["re"] else None, mid=pid)
        return self.write_result(rec, self.emit(b, "message.posted", actor, {}, rec))

    def guard_author(self, actor, rec):
        """R-OWN-1; for a source card, R-SOURCE-4: only the exact actor in by."""
        by = rec["m"]["by"]
        if rec["source"]:
            if actor != by and not ("source_guard_person" in self.bugs and actor == person_of(by)):
                raise Err(403, "message_not_owned")
            return
        manager = "manage" in self.perms(person_of(actor), rec["board"]) and "own_no_manager" not in self.bugs
        if actor not in (by, person_of(by)) and not manager:
            raise Err(403, "message_not_owned")

    def edit(self, actor, b, mid, body):
        self.need_perm(actor, b, "write")
        self.sweep(b, actor)
        rec = self.find(b, mid)
        self.guard_author(actor, rec)
        want = body.get("ifRevision")
        if want is not None and want != rec["m"]["revision"]:
            raise Err(409, "revision_conflict", "read it again and retry",
                      message=f"{mid} is at revision {rec['m']['revision']}, not {want}")
        rec["m"]["text"] = body["text"]
        rec["m"]["revision"] += 1
        return self.write_result(rec, self.emit(b, "message.edited", actor, {}, rec))

    def delete(self, actor, b, mid):
        self.need_perm(actor, b, "write")
        self.sweep(b, actor)
        rec = self.find(b, mid)
        self.guard_author(actor, rec)
        rec["deleted"] = True
        rec["first_text"] = rec["m"]["text"]
        rec["m"].update(text="", blocks=[], attachments=[], revision=rec["m"]["revision"] + 1)
        rec["m"]["labels"].update({"waystone.deleted": "true", "waystone.inbox": "done"})
        cursor = self.emit(b, "message.deleted", actor, {}, rec)
        if rec["task"] and rec["task"]["state"] not in ("completed", "canceled"):
            self.end_claim(rec)
            self.set_state(rec, "canceled", reason="the task message was deleted")
            cursor = self.emit(b, "task.canceled", actor, {"reason": "the task message was deleted"}, rec)
        return self.write_result(rec, cursor)

    def react(self, actor, b, mid, body):
        self.need_perm(actor, b, "write")
        self.sweep(b, actor)
        rec = self.find(b, mid)
        who = rec["m"]["reactions"].setdefault(body["emoji"], [])
        if actor not in who:
            who.append(actor)
        return self.write_result(rec, self.emit(b, "reactions.changed", actor,
                                                {"emoji": body["emoji"], "actor": actor, "removed": False}, rec))

    def label(self, actor, b, mid, body):
        self.need_perm(actor, b, "write")
        self.sweep(b, actor)
        rec = self.find(b, mid)
        sets, unsets = body.get("set") or {}, body.get("unset") or []
        self.check_labels(sets)
        self.check_labels({k: "" for k in unsets})
        if "reserved_condition_refused" in self.bugs:
            self.check_labels(body.get("if"))
        if rec["source"] and actor != rec["m"]["by"] and \
                not ("source_guard_person" in self.bugs and actor == person_of(rec["m"]["by"])):
            raise Err(403, "message_not_owned")
        if any(rec["m"]["labels"].get(k) != v for k, v in (body.get("if") or {}).items()):
            raise Err(409, "label_conflict")
        cursor = self.set_labels(rec, actor, sets, unsets)
        if "rev_on_label" in self.bugs:
            rec["m"]["revision"] += 1
        return self.write_result(rec, cursor)

    def set_labels(self, rec, actor, sets, unsets=()):
        """One labels.changed with what changed, or no event when nothing changed. Returns the head."""
        labels = rec["m"]["labels"]
        changed = {k: v for k, v in sets.items() if labels.get(k) != v}
        gone = [k for k in unsets if k in labels]
        if not changed and not gone:
            if "label_noop_event" not in self.bugs:
                return self.head()
            changed = dict(sets)
        labels.update(changed)
        for k in gone:
            del labels[k]
        return self.emit(rec["board"], "labels.changed", actor, {"set": changed, "unset": gone}, rec)

    def write_result(self, rec, cursor, task=False, **extra):
        """The write result; with the task view when the route is a task route."""
        out = {"ref": self.qid(rec["board"], rec["id"]), "message": self.view_message(rec), "cursor": cursor}
        if task:
            out["task"] = self.view_task(rec)
        out.update(extra)
        return out

    def schema_create(self, actor, b, body):
        self.need_perm(actor, b, "write")
        name, version = body["schema"].split("@")
        key = (b, name, int(version))
        if key in self.schemas:
            if self.schemas[key] != body["definition"]:
                raise Err(409, "schema_immutable")
            created, status, cursor = "schema_created_again" in self.bugs, 200, self.head()
        else:
            self.schemas[key] = body["definition"]
            created, status = True, 201
            cursor = self.emit(b, "schema.created", actor, {"name": name, "version": int(version)})
        return status, {"schema": {"name": name, "version": int(version), "description": "",
                                   "definition": body["definition"]}, "created": created, "cursor": cursor}

    # --- reads ---

    def lapsed(self, rec):
        if getattr(self, "as_recorded", False):
            return False
        t = rec["task"]
        return bool(t and t["claim"] and t["claim"]["until"] < self.now())

    def state_of(self, rec):
        return "ready" if self.lapsed(rec) else rec["task"]["state"]

    def view_message(self, rec):
        msg = copy.deepcopy(rec["m"])
        if rec["task"]:
            state = self.state_of(rec)
            msg["labels"]["board.task"] = "ready" if state == "claimed" and "label_lags" in self.bugs else state
            if state == "claimed" and "token_in_read" in self.bugs:
                msg["labels"]["board.token"] = rec["task"]["claim"]["token"]
        return msg

    def view_task(self, rec):
        t = rec["task"]
        claim = None
        if t["claim"] and not self.lapsed(rec):
            c = t["claim"]
            claim = {"by": c["by"], "epoch": c["epoch"], "until": stamp(c["until"])}

            if c["checkout"]:
                claim["checkout"] = True
        return {"state": self.state_of(rec), "owner": t["owner"], "for": t["for"], "needs": self.needs_now(t["needs"]),
                "claim": claim, "leaseMs": t["leaseMs"], "result": t["result"], "reason": t["reason"],
                "blockKind": t["blockKind"], "requireVerified": t["requireVerified"]}

    def thread_view(self, rec, actor):
        replies = [self.view_message(self.msgs[i]) for i in self.order if self.msgs[i]["m"]["re"] == rec["id"] and
                   self.msgs[i]["board"] == rec["board"] and not self.msgs[i]["deleted"]]
        out = {"ref": self.qid(rec["board"], rec["id"]), "message": self.view_message(rec), "replies": replies,
               "links": [self.view_link(lk, person_of(actor)) for lk in self.links.values() if lk["from"] == rec["id"]],
               "cursor": self.head()}
        if rec["task"]:
            out["task"] = self.view_task(rec)
        return out

    def counts(self, b):
        """R-VIEW-1: the task states as reads show them, and the open cards, with no write."""
        if "counts_record_lapse" in self.bugs:
            self.sweep(b)
        tasks = dict.fromkeys(STATES, 0)
        cards = 0
        for i in self.order:
            rec = self.msgs[i]
            if rec["board"] != b:
                continue
            if rec["task"]:
                tasks[rec["task"]["state"] if "counts_stored_state" in self.bugs else self.state_of(rec)] += 1
            gone = rec["deleted"] and "counts_deleted_card" not in self.bugs
            if not gone and (rec["m"]["labels"].get("waystone.inbox") == "open" or
                             (rec["deleted"] and rec["m"]["labels"].get("waystone.card"))):
                cards += 1
        return {"board": b, "tasks": tasks, "cards": {"open": cards}, "cursor": self.head()}

    def page_size(self, q, default):
        raw = q.get("limit")
        if raw is None:
            return default
        if not raw.isdigit() or int(raw) < 1:
            raise Err(400, "usage")
        # At most maxPageSize: a larger limit is clamped, as the reference client and server-node do.
        return min(int(raw), MAX_PAGE)

    def page_start(self, kind, query, q):
        """The position after which a page starts: from the page token, which must be one this server issued for this
        kind and query (R-SEARCH-2, R-VIEW-3), or None for the first page."""
        token = q.get("page")
        if token is None:
            return None
        known = self.pages.get(token)
        if known is not None and known[0] == kind and known[1] is None:
            return known[2]
        if known is None or known[:2] != (kind, query):
            if "backlinks_any_token" in self.bugs and kind == "backlinks":
                return None
            raise Err(400, "usage")
        return known[2]

    def page_token(self, kind, query, position):
        token = f"p{len(self.pages) + 1}.{secrets.token_hex(4)}"
        self.pages[token] = (kind, query, position)
        return token

    def replies_of(self, mid):
        return sum(1 for i in self.order if self.msgs[i]["m"]["re"] == mid and not self.msgs[i]["deleted"])

    def backlinks(self, actor, rec, q):
        """R-VIEW-3: the links to rec, oldest first, as {link, source}; a stub and no link for an unreadable source."""
        person = person_of(actor)
        limit = self.page_size(q, 100)
        start = self.page_start("backlinks", rec["id"], q)
        found = [lk for lk in self.links.values() if lk["to"] == rec["id"]]
        found.sort(key=lambda lk: lk["seq"], reverse="backlinks_newest_first" in self.bugs)
        if start is not None:
            found = [lk for lk in found if lk["seq"] > start]
        page = found[:limit]
        if "backlinks_thread_header" in self.bugs:
            self.out_headers.append(("X-Thread-Size", str(sum(self.replies_of(lk["from"]) for lk in page))))
        items = []
        for lk in page:
            readable = self.can_read(person, lk["board"]) or "backlinks_link_unreadable" in self.bugs
            items.append({"link": self.view_link(lk, actor) if readable else None,
                          "source": self.target(self.msgs[lk["from"]], person)})
        more = len(found) > limit
        return {"backlinks": items, "next": self.page_token("backlinks", rec["id"], page[-1]["seq"]) if more else None,
                "cursor": self.head()}

    def fold(self, text):
        """R-MSG-10's comparison: simple case folding, U+0130 to i, and no normalization."""
        if "search_normalized" in self.bugs:
            text = unicodedata.normalize("NFC", text)
        if "search_full_fold" in self.bugs:
            return text.casefold()
        out = []
        for c in text:
            f = "i" if c == "\u0130" else c.casefold()
            if len(f) != 1:
                f = c.lower() if len(c.lower()) == 1 else c
            out.append(f)
        return "".join(out)

    def search(self, actor, q):
        """R-SEARCH-1 to R-SEARCH-3, checked in the order of R-PREC-1: boards, then q, wide, limit and channel, then
        page."""
        person = person_of(actor)
        text = q.get("q")

        def check_q():
            if text is None or not 1 <= len(text) <= 200:
                raise Err(400, "usage", message="q must be 1 to 200 characters")
        if "search_q_first" in self.bugs:
            check_q()
        names = [x for x in (q.get("boards") or "").split(",") if x]
        for x in names:
            if x not in self.boards and "search_boards_404" in self.bugs:
                raise Err(404, "board_not_found")
            if x not in self.boards or not self.can_read(person, x):
                raise Err(403, "forbidden")
        check_q()
        if q.get("wide", "false") not in ("true", "false") and "search_wide_any" not in self.bugs:
            raise Err(400, "usage", message="wide must be true or false")
        limit = self.page_size(q, 20)
        channel = q.get("channel")
        query = (text, q.get("boards"), channel, q.get("wide", "false"))
        if "search_page_first" in self.bugs:
            start = self.page_start("search", query, q)
        if channel is not None and not CHANNEL_FILTER.match(channel):
            raise Err(400, "invalid_channel")
        if "search_page_first" not in self.bugs:
            start = self.page_start("search", query, q)
        readable = names or [x for x in self.boards if self.can_read(person, x)]
        if "search_sweeps" in self.bugs:
            for x in readable:
                self.sweep(x)
        want = self.fold(text)
        hits, total = [], 0
        for i in reversed(self.order):
            rec = self.msgs[i]
            if not self.in_channel(rec["m"]["channel"], channel):
                continue
            if rec["deleted"] and "search_deleted" not in self.bugs:
                continue
            said = rec.get("first_text", rec["m"]["text"]) if "search_deleted" in self.bugs else rec["m"]["text"]
            if "search_labels" in self.bugs:
                said += " " + " ".join(str(v) for v in rec["m"]["labels"].values())
            if want not in self.fold(said):
                continue
            total += 1
            if rec["board"] in readable or "search_unreadable" in self.bugs:
                hits.append(rec)
            elif "search_next_counts_hidden" in self.bugs and not names:
                hits.append(None)
        if start is not None:
            if "search_offset_pages" in self.bugs:
                hits = hits[start:]
            else:
                hits = [h for h in hits if h is None or h["seq"] < start]
        page = hits[:limit]
        if "search_total_header" in self.bugs:
            self.out_headers.append(("X-Total-Count", str(total)))
        more = len(hits) > limit
        shown = [h for h in page if h is not None]
        token = None
        if more:
            if "search_any_query_token" in self.bugs:
                query = None
            at = (start or 0) + limit if "search_offset_pages" in self.bugs else (shown[-1]["seq"] if shown else 0)
            token = self.page_token("search", query, at)
        return {"hits": [{"ref": self.qid(h["board"], h["id"]), "board": h["board"], "message": self.view_message(h)}
                         for h in shown], "next": token, "cursor": self.head()}

    # --- moves ---

    def move(self, actor, b, mid, body):
        """R-MOVE-1 to R-MOVE-6, with the checks of R-MOVE-2 in its order."""
        self.need_perm(actor, b, "write")
        self.sweep(b, actor)
        to = body.get("to")
        if not isinstance(to, str) or to == b:
            raise Err(400, "usage", message="a move needs another board in to")
        rec = self.find(b, mid, live=False)
        person = person_of(actor)
        manage = "manage" in self.perms(person, b)
        by = rec["m"]["by"]
        owner = actor == by or (not rec["source"] and (actor == person_of(by) or manage)) or \
            "move_any_writer" in self.bugs or ("move_source_person" in self.bugs and person == person_of(by))
        if not owner and "move_owner_first" in self.bugs:
            raise Err(403, "message_not_owned")
        self.board(to)
        self.need_perm(actor, to, "write")
        if rec["m"]["re"]:
            raise Err(400, "usage", message="only a thread root moves")
        if rec["deleted"]:
            raise Err(409, "message_deleted")
        if not owner:
            raise Err(403, "message_not_owned")
        thread = [rec] + [self.msgs[i] for i in self.order if self.msgs[i]["m"]["re"] == rec["id"]]
        ids = {x["id"] for x in thread}
        held = [x for x in thread[1:] if not x["deleted"] or "move_deleted_reply_counts" in self.bugs]
        others = [x for x in held if person_of(x["m"]["by"]) != person] + \
            [lk for lk in self.links.values() if lk["from"] in ids and person_of(lk["by"]) != person]
        if others and not manage and "move_others_ok" not in self.bugs:
            raise Err(403, "forbidden", message="the thread holds another person's reply or link")
        if rec["source"] and "move_source_key_clash" not in self.bugs and \
                any(x["board"] == to and x["source"] == rec["source"] for x in self.msgs.values()):
            raise Err(409, "message_exists", message="the source card's key names a card on the target board")
        if rec["task"] and self.state_of(rec) == "claimed" and "move_claimed_ok" not in self.bugs:
            raise Err(409, "task_claimed")
        want = body.get("ifRevision")
        if want is not None and want != rec["m"]["revision"]:
            raise Err(409, "revision_conflict", "read it again and retry",
                      message=f"{mid} is at revision {rec['m']['revision']}, not {want}")
        for x in thread if "move_root_only" not in self.bugs else [rec]:
            x["board"] = to
            x.setdefault("was", set()).add(b)
        for lid in [k for k, lk in self.links.items() if lk["from"] in ids]:
            if "move_drops_links" in self.bugs:
                del self.links[lid]
            else:
                self.links[lid]["board"] = to
        if rec["task"] and "move_resets_task" in self.bugs:
            self.set_state(rec, "ready")
        moved = {"from": b, "to": to}
        if "move_event_new_only" not in self.bugs:
            self.emit(b, "message.moved", actor, moved, rec)
        return self.write_result(rec, self.emit(to, "message.moved", actor, moved, rec), task=bool(rec["task"]))

    # --- batch ---

    def batch(self, h, body):
        """POST /batch (R-BATCH-1 to R-BATCH-9): the whole batch is checked first; then each op runs through its single
        endpoint, with the op's own key and agent, in order."""
        ops = body.get("ops")
        if not isinstance(ops, list) or not ops:
            raise Err(400, "usage", message="ops must be a list of 1 or more ops")
        if len(ops) > MAX_BATCH and "batch_limit_after" not in self.bugs:
            raise Err(400, "usage", message=f"a batch holds at most {MAX_BATCH} ops")
        for i, o in enumerate(ops):
            if not isinstance(o, dict) or o.get("op") not in BATCH_OPS or not isinstance(o.get("body"), dict):
                raise Err(400, "usage", message=f"op {i} is not an op")
            if "batch_board_whole" in self.bugs:
                self.board(o.get("board"))
            if not o.get("idempotencyKey") and "batch_key_optional" not in self.bugs:
                raise Err(400, "usage", message=f"op {i} has no idempotencyKey")
            deps = o.get("dependsOn", [])
            good = isinstance(deps, list) and all(type(d) is int and 0 <= d and (d < i or (
                "forward_dep_allowed" in self.bugs and d != i)) for d in deps) and \
                len(set(deps)) == len(deps)
            if not good and "batch_depends_shape" not in self.bugs:
                raise Err(400, "usage", message=f"op {i}: dependsOn must list distinct earlier op indexes")
        stop = body.get("stopOnError") is True
        kept = copy.deepcopy([self.msgs, self.order, self.events, self.keys, self.links, self.notices, self.held,
                              self.seq]) if "batch_undo_on_error" in self.bugs else None
        results, gone, first = {}, {}, None
        order = list(range(len(ops)))
        if "batch_reversed" in self.bugs:
            order.reverse()
        for i in order:
            if i >= MAX_BATCH:
                raise Err(400, "usage", message=f"a batch holds at most {MAX_BATCH} ops")
            o = ops[i]
            deps = [] if "batch_depends_ignored" in self.bugs else [
                d for d in o.get("dependsOn") or [] if d in gone and not (
                    "skipped_dep_applies" in self.bugs and gone[d] == "was skipped")]
            if "always_skip_dependents" in self.bugs:
                deps = list(o.get("dependsOn") or [])
            if deps and not (stop and first is not None and "batch_stop_wins" in self.bugs):
                d = deps[0]
                results[i] = {"index": i, "op": o["op"], "status": 424, "skipped": True, "error": error_body(Err(
                    424, "dependency_failed", f"fix op {d} and send the batch again",
                    message=f"op {i} depends on op {d}, which {gone.get(d, 'did not fail')}"))}
                gone[i] = "was skipped"
                continue
            if stop and first is not None and "batch_ignores_stop" not in self.bugs:
                said = "an earlier op failed" if "batch_skip_no_index" in self.bugs else f"op {first} failed"
                results[i] = {"index": i, "op": o["op"], "status": 424, "skipped": True, "error": error_body(Err(
                    424, "usage", "fix it and send the batch again", message=f"{said}, and stopOnError is true"))}
                if "stop_skip_forgotten" not in self.bugs:
                    gone[i] = "was skipped"
                continue
            try:
                status, out = self.batch_op(h, o)
                results[i] = {"index": i, "op": o["op"], "status": 200 if "batch_status_200" in self.bugs else status,
                              "result": out}
            except Err as e:
                results[i] = {"index": i, "op": o["op"], "status": e.status, "error": error_body(e)}
                gone[i] = "failed"
                first = i if first is None else first
                if kept is not None:
                    self.msgs, self.order, self.events, self.keys, self.links, self.notices, self.held, self.seq = \
                        copy.deepcopy(kept)
        return {"results": [results[i] for i in sorted(results)], "cursor": self.head()}

    def batch_op(self, h, o):
        method, route = BATCH_OPS[o["op"]]
        target = o.get("target") or ""
        if "/" in target or not isinstance(target, str):
            raise Err(400, "usage")
        source = (self.links.get(target) or {}).get("from", "msg_00000000")
        # D-42 (SQ-1): a link.remove names only a link. Its source counts only when it is on the op's board now; else
        # the op answers as an unknown link does, with the link ID alone, not the source's ID or its new board.
        hidden = o["op"] == "link.remove" and (self.msgs.get(source) or {}).get("board") != o.get("board") and \
            "batch_link_remove_leaks" not in self.bugs
        if hidden:
            source = "msg_00000000"
        path = f"/boards/{o.get('board')}/" + route.format(t=target.rsplit(":", 1)[-1], m=source)
        hh = {"authorization": h.get("authorization", ""), "idempotency-key": o.get("idempotencyKey"),
              "x-batch-op": "1"}
        agent = o.get("agent")
        if agent is None and "batch_header_agent" in self.bugs:
            agent = h.get("waystone-agent")
        if agent is not None and agent != "user":
            hh["waystone-agent"] = agent
        if o.get("machine"):
            hh["waystone-machine"] = o["machine"]
        if hh["idempotency-key"] is None:
            del hh["idempotency-key"]
        try:
            return self.route(method, path, {}, hh, json.dumps(o["body"]).encode())
        except Err as e:
            if hidden and e.reason == "message_not_found":
                raise Err(404, "link_not_found", message=f"no link {target}") from None
            raise

    def in_channel(self, channel, want):
        if want is None:
            return True
        if want.endswith("/"):
            return channel == want[:-1] or channel.startswith(want)
        return channel == want

    def task_list(self, b, q):
        states = q["state"].split(",") if q.get("state") else None
        out = []
        for i in self.order:
            rec = self.msgs[i]
            if rec["board"] != b or not rec["task"] or rec["deleted"]:
                continue
            if not self.in_channel(rec["m"]["channel"], q.get("channel")):
                continue
            shown = rec["task"]["state"] if "list_stored_state" in self.bugs else self.state_of(rec)
            if states and shown not in states:
                continue
            if q.get("for") and rec["task"]["for"] != q["for"]:
                continue
            if q.get("repo") and rec["m"]["labels"].get("repo") != q["repo"]:
                continue
            out.append({"ref": self.qid(b, i), "message": self.view_message(rec), "task": self.view_task(rec)})
        return {"tasks": out[:min(int(q.get("limit") or 100), MAX_PAGE)], "cursor": self.head(), "more": False}

    def channel_page(self, b, q):
        out = []
        for i in self.order:
            rec = self.msgs[i]
            if rec["board"] != b or rec["m"]["re"] or rec["deleted"]:
                continue
            if not self.in_channel(rec["m"]["channel"], q.get("channel")):
                continue
            replies = [self.msgs[r] for r in self.order if self.msgs[r]["m"]["re"] == i]
            item = {"message": self.view_message(rec), "replyCount": len(replies),
                    "lastReplyAt": replies[-1]["m"]["createdAt"] if replies else None}
            if rec["task"]:
                item["task"] = self.view_task(rec)
            out.append(item)
        return {"threads": out, "cursor": self.head()}

    # --- events ---

    def emit(self, b, kind, actor, payload, rec=None):
        e = {"cursor": f"c{len(self.events) + 1:010d}", "type": kind, "createdAt": stamp(self.now()), "board": b,
             "actor": actor, "payload": payload}
        if rec is not None:
            e["message"] = self.view_message(rec)
            e["_mid"] = rec["id"]
            e["_root"] = rec["m"]["re"] or rec["id"]
        self.events.append(e)
        self.notice_check()
        return e["cursor"]

    def public(self, e):
        return {k: copy.deepcopy(v) for k, v in e.items() if not k.startswith("_")}

    def stub_event(self, e):
        out = {k: v for k, v in self.public(e).items() if k != "message"}
        rec = self.msgs[e["_root"]]
        if "stub_event_payload" not in self.bugs:
            out["payload"] = {}
        out["stub"] = {"ref": self.qid(rec["board"], rec["id"]), "board": rec["board"], "id": rec["id"],
                       "status": e["message"]["labels"].get("board.task", "message"), "stub": True}
        return out

    def pull(self, actor, q, sweep):
        person = person_of(actor)
        boards = [x for x in (q.get("boards") or "").split(",") if x]
        for x in boards:
            self.board(x)
            if not self.can_read(person, x):
                raise Err(403, "forbidden")
        ids = {self.parse_ref(ref, None)[1] for ref in (q.get("ids") or "").split(",") if ref}
        if not boards and not ids:
            boards = [x for x in self.boards if self.can_read(person, x)]
        if sweep:
            covered = set(boards) | {self.msgs[i]["board"] for i in ids if i in self.msgs}
            for x in covered:
                if self.can_read(person, x) or "poll_sweeps_unreadable" in self.bugs:
                    self.sweep(x)
        after = int((q.get("after") or "c0")[1:] or 0)
        if after < self.pruned:
            raise Err(410, "cursor_expired", "read the boards again")
        types = set(q["types"].split(",")) if q.get("types") else None
        limit = min(int(q.get("limit") or 100), MAX_PAGE)
        found = []
        for e in self.events[after:]:
            if types and e["type"] not in types:
                continue
            if e["board"] in boards:
                found.append(self.public(e))
            elif e.get("_mid") in ids or (e.get("_root") in ids and "stub_event_board_only" not in self.bugs):
                found.append(self.public(e) if self.can_read(person, e["board"]) else self.stub_event(e))
        page = found[:limit]
        more = len(found) > limit
        return {"events": page, "cursor": page[-1]["cursor"] if more else self.head(), "more": more}

    def long_poll(self, h, q):
        with self.lock:
            actor = self.who(h)
        deadline = time.monotonic() + min(int(q["wait"]), self.max_wait) / 1000
        if "wait_on_test_clock" in self.bugs and self.frozen is not None:
            deadline = time.monotonic()
        while True:
            with self.lock:
                page = self.pull(actor, q, sweep="poll_no_sweep" not in self.bugs)
            if page["events"] or time.monotonic() >= deadline:
                return 200, page
            time.sleep(0.02)

    # --- leases ---

    def sweep(self, b, actor=None):
        """Record the expiry of every lapsed claim on the board, as the holder (R-LEASE-2)."""
        lapsed = [self.msgs[i] for i in list(self.order) if self.msgs[i]["board"] == b and self.lapsed(self.msgs[i])]
        if lapsed and "expire_race" in self.bugs:
            claims = [rec["task"]["claim"] for rec in lapsed]
            self.race_window("expire_race")
            for rec, c in zip(lapsed, claims):
                rec["task"]["claim"] = None
                self.set_state(rec, "ready")
                self.emit(b, "task.expired", c["by"], {"by": c["by"], "epoch": c["epoch"]}, rec)
                self.emit(b, "task.ready", c["by"], {}, rec)
            return
        for rec in lapsed:
            c = rec["task"]["claim"]
            rec["task"]["claim"] = None
            self.set_state(rec, "ready")
            who = actor if actor and "expiry_as_writer" in self.bugs else c["by"]
            self.emit(b, "task.expired", who, {"by": c["by"], "epoch": c["epoch"]}, rec)
            self.emit(b, "task.ready", who, {}, rec)

    def clamp(self, ms, checkout):
        return max(MIN_LEASE, min(ms, self.max_checkout if checkout else MAX_LEASE))

    # --- tasks ---

    def parse_ref(self, ref, board):
        m = REF.match(ref) if isinstance(ref, str) else None
        if not m:
            raise Err(400, "usage")
        server, b, mid = m.groups()
        if server and server != self.server:
            raise Err(400, "cross_server_reference")
        return b or board, mid

    def task_rec(self, b, mid):
        rec = self.msgs.get(mid)
        self.moved_from(rec, b)
        if rec is None or rec["board"] != b or not rec["task"] or rec["deleted"]:
            raise Err(404, "message_not_found")
        return rec

    def check_needs(self, b, refs, self_id=None):
        out = []
        for ref in refs:
            nb, nid = self.parse_ref(ref, b)
            rec = self.msgs.get(nid)
            if rec is None or rec["board"] != nb or not rec["task"] or nid == self_id:
                raise Err(422, "invalid_needs")
            if "needs_need_read" in self.bugs and self.check_person is not None \
                    and not self.can_read(self.check_person, nb):
                raise Err(422, "invalid_needs")
            q = self.qid(nb, nid)
            if q not in out or "needs_dupes" in self.bugs:
                out.append(q)
        # A cycle: a need that waits on this task, through any board.
        if self_id is not None and "needs_no_cycle" not in self.bugs:
            seen, todo = set(), [x.rsplit(":", 1)[1] for x in out]
            while todo:
                x = todo.pop()
                if x == self_id:
                    raise Err(422, "invalid_needs")
                if x not in seen:
                    seen.add(x)
                    todo += [n.rsplit(":", 1)[1] for n in self.msgs[x]["task"]["needs"]]
        return out

    def needs_done(self, needs):
        done = ("completed", "failed", "canceled") if "ended_need_done" in self.bugs else ("completed",)
        return all(self.msgs[n.rsplit(":", 1)[1]]["task"]["state"] in done for n in needs)

    def set_state(self, rec, state, **fields):
        rec["task"]["state"] = state
        rec["task"].update(fields)
        rec["m"]["labels"]["board.task"] = state

    def create(self, actor, b, body):
        self.need_perm(actor, b, "claim" if body.get("claim") else "write")
        if body.get("requireVerified") and "client" not in self.origins:
            raise Err(422, "proof_unverified", "this server cannot verify a command: its proof policy lacks client")
        self.check_labels(body.get("labels"))
        self.sweep(b, actor)
        root = None
        if "root" in body:
            root = self.find(b, body["root"], live=False)
            if root["task"]:
                out = dict(self.write_result(root, root["task"]["created"], task=True), replayed=True)
                if "replay_stored" in self.bugs:
                    out["cursor"] = root["task"]["answer_cursor"]
                return 200, out
            if (root["m"]["re"] and "task_from_reply" not in self.bugs) or root["deleted"]:
                raise Err(422, "invalid_needs")
            if root["m"]["labels"].get("waystone.card"):
                raise Err(422, "invalid_card")
        elif not body.get("text"):
            raise Err(400, "usage")
        needs = self.check_needs(b, body.get("needs") or [])
        state = "ready" if self.needs_done(needs) else "waiting"
        if body.get("claim") and state == "waiting":
            if "claim_create_waiting" in self.bugs and root is None:
                kept = self.add_message(b, actor, body["channel"], body["text"], labels=body.get("labels"))
                kept["task"] = {"state": state, "owner": actor, "for": body.get("for"), "needs": needs,
                                "claim": None, "leaseMs": DEFAULT_LEASE, "result": None, "reason": None,
                                "blockKind": None, "requireVerified": False, "epoch": 0}
            raise Err(409, "task_waiting")
        rec = root or self.add_message(b, actor, body["channel"], body["text"], labels=body.get("labels"))
        task = {"state": state, "owner": actor, "for": body.get("for"), "needs": needs, "claim": None,
                "leaseMs": DEFAULT_LEASE, "result": None, "reason": None, "blockKind": None,
                "requireVerified": bool(body.get("requireVerified")), "epoch": 0}
        if root is not None:
            self.set_labels(rec, actor, {"board.task": state})
        rec["task"] = task
        rec["m"]["labels"]["board.task"] = state
        cursor = task["created"] = self.emit(b, "task.created", actor, {"state": state, "needs": needs}, rec)
        if state == "ready":
            cursor = self.emit(b, "task.ready", actor, {}, rec)
        task["answer_cursor"] = cursor
        if body.get("claim"):
            return 201, self.do_claim(actor, rec, body)
        return 201, self.write_result(rec, cursor, task=True)

    def guard(self, rec, op):
        state = rec["task"]["state"]
        if state in FINISHED and not (state == "failed" and op in ("reopen", "cancel")):
            raise Err(409, "task_finished")

    def may_claim(self, actor, t):
        f = t["for"]
        if f is not None and "/" in f and "assign_person_only" in self.bugs:
            return person_of(actor) == person_of(f)
        return f is None or (actor == f if "/" in f else person_of(actor) == f)

    def claim_guard(self, actor, rec):
        self.guard(rec, "claim")
        state = rec["task"]["state"]
        if state == "waiting":
            raise Err(409, "task_waiting")
        if state == "blocked":
            raise Err(409, "task_blocked")
        if state == "claimed":
            raise Err(409, "task_claimed")
        if not self.may_claim(actor, rec["task"]):
            raise Err(403, "task_assigned")

    def do_claim(self, actor, rec, body):
        t = rec["task"]
        checkout = bool(body.get("checkout"))
        if checkout:
            lease = self.clamp(body["leaseMs"], "checkout_clamped_24h" not in self.bugs) if "leaseMs" in body \
                else self.max_checkout
            if "checkout_stored" in self.bugs:
                t["leaseMs"] = lease
        elif "leaseMs" in body:
            lease = t["leaseMs"] = self.clamp(body["leaseMs"], False)
        else:
            lease = self.clamp(t["leaseMs"], False)
        t["epoch"] += 1
        token = secrets.token_hex(8 if "token_short" in self.bugs else 16)
        until = self.now() + lease
        t["claim"] = {"by": actor, "epoch": t["epoch"], "until": until, "checkout": checkout, "leaseMs": lease,
                      "token": token}
        self.set_state(rec, "claimed")
        self.held[(rec["id"], actor)] = (t["epoch"], token)
        payload = {"by": actor, "epoch": t["epoch"], "until": stamp(until), "leaseMs": lease}
        if checkout:
            payload["checkout"] = True
        out = self.write_result(rec, self.emit(rec["board"], "task.claimed", actor, payload, rec), task=True)
        out.update(epoch=t["epoch"], token=token, until=stamp(until), leaseMs=lease)
        if checkout:
            out["checkout"] = True
        return out

    def claim_ready(self, actor, b, body):
        self.need_perm(actor, b, "claim")
        self.sweep(b, actor)
        for i in reversed(self.order) if "claim_ready_newest" in self.bugs else self.order:
            rec = self.msgs[i]
            if rec["board"] != b or not rec["task"] or rec["deleted"] or rec["task"]["state"] != "ready":
                continue
            if not self.in_channel(rec["m"]["channel"], body["channel"]):
                continue
            if any(rec["m"]["labels"].get(k) != v for k, v in (body.get("labels") or {}).items()):
                continue
            if body.get("from") and body["from"] not in (rec["task"]["owner"], person_of(rec["task"]["owner"])):
                continue
            if self.may_claim(actor, rec["task"]) or "claim_ready_ignores_for" in self.bugs:
                self.race_window()
                if rec["task"]["state"] != "ready" and "claim_race" not in self.bugs:
                    continue
                return self.do_claim(actor, rec, body)
        raise Err(409, "nothing_ready")

    def race_window(self, bug="claim_race"):
        """With the bug named, let other requests run between the check and the write."""
        if bug in self.bugs:
            self.lock.release()
            time.sleep(0.05)
            self.lock.acquire()

    def end_claim(self, rec):
        if rec["task"]["claim"]:
            rec["task"]["last_token"] = rec["task"]["claim"]["token"]
        rec["task"]["claim"] = None
        for k in [k for k in self.held if k[0] == rec["id"]]:
            del self.held[k]

    def holder_check(self, actor, rec, body):
        t = rec["task"]
        epoch, token = body.get("epoch"), body.get("token")
        record = None if "no_held_records" in self.bugs else self.held.get((rec["id"], actor))
        if record is None and "record_by_person" in self.bugs:
            record = next((v for (i, a), v in self.held.items() if i == rec["id"] and person_of(a) == person_of(actor)),
                          None)
        if epoch is None and token is None and record is None:
            raise Err(409, "claim_not_held")
        if record is not None:
            epoch = record[0] if epoch is None else epoch
            token = record[1] if token is None else token
        c = t["claim"]
        if t["state"] != "claimed" or not c or c["epoch"] != epoch or c["token"] != token:
            raise Err(409, "claim_lost")
        if "holder_actor" in self.bugs and actor != c["by"]:
            raise Err(409, "claim_lost")
        return c

    def owner_check(self, actor, rec):
        owner = rec["task"]["owner"]
        if actor not in (owner, person_of(owner)) and "manage" not in self.perms(person_of(actor), rec["board"]):
            raise Err(403, "task_not_owned")

    def ready_or_waiting(self, rec, actor, **fields):
        """Set ready (with task.ready) when every need is completed, else waiting. Returns the head."""
        was = rec["task"]["state"]
        state = "ready" if self.needs_done(rec["task"]["needs"]) else "waiting"
        self.set_state(rec, state, **fields)
        if state == "ready" and was != "ready":
            return self.emit(rec["board"], "task.ready", actor, {}, rec)
        return self.head()

    def task_op(self, actor, b, mid, op, body, h):
        if op in ("join", "finish") and self.shared_tasks:
            self.need_perm(actor, b, "claim" if op == "join" else "write")
            self.task_rec(b, mid)
            raise Err(409, "task_not_shared", "claim it instead, or use the single-task operations")
        if op not in ("claim", "break", *HOLDER, *OWNER):
            raise Err(404, "route_not_found")
        manage = "claim" if "break_no_manage" in self.bugs else "manage"
        self.need_perm(actor, b, {"claim": "claim", "break": manage, **{o: "claim" for o in HOLDER}}.get(op, "write"))
        if op in ("fail", "block", "cancel", "break") and not body.get("reason") and \
                not ("empty_reason" in self.bugs and body.get("reason") == "" and op != "break"):
            raise Err(400, "usage")
        if op == "block" and body.get("kind", "person") not in ("person", "external"):
            raise Err(400, "usage")
        if not (op == "claim" and "claim_no_sweep" in self.bugs) and \
                not (op in HOLDER and "lapsed_holder_ok" in self.bugs):
            self.sweep(b, actor)
        rec = self.task_rec(b, mid)
        t = rec["task"]
        if op == "claim":
            self.claim_guard(actor, rec)
            self.race_window()
            return self.do_claim(actor, rec, body)
        if op == "cancel" and t["state"] == "completed" and "cancel_completed" in self.bugs:
            return self.op_cancel(actor, rec, body)
        if op in OWNER and "owner_before_state" in self.bugs:
            self.owner_check(actor, rec)
        self.guard(rec, op)
        if op == "break":
            if t["state"] != "claimed":
                raise Err(409, "task_state")
            c = t["claim"]
            t["claim"] = None
            self.set_state(rec, "ready")
            self.emit(b, "task.broken", actor, {"by": c["by"], "epoch": c["epoch"], "reason": body["reason"]}, rec)
            return self.write_result(rec, self.emit(b, "task.ready", actor, {}, rec), task=True)
        if op in HOLDER:
            c = self.holder_check(actor, rec, body)
            return getattr(self, f"op_{op}")(actor, rec, c, body, h)
        starts = {"unblock": ("blocked",), "reopen": ("failed",), "needs": ("waiting", "ready"),
                  "cancel": ("waiting", "ready", "claimed", "blocked", "failed"),
                  "assign": ("waiting", "ready", "claimed", "blocked")}[op]
        if t["state"] not in starts:
            raise Err(409, "task_state")
        self.owner_check(actor, rec)
        return getattr(self, f"op_{op}")(actor, rec, body)

    def op_renew(self, actor, rec, c, body, h):
        if "leaseMs" in body:
            c["leaseMs"] = self.clamp(body["leaseMs"], c["checkout"])
            if not c["checkout"]:
                rec["task"]["leaseMs"] = c["leaseMs"]
        c["until"] = self.now() + c["leaseMs"]
        payload = {"by": actor, "epoch": c["epoch"], "until": stamp(c["until"]), "leaseMs": c["leaseMs"]}
        out = self.write_result(rec, self.emit(rec["board"], "task.renewed", actor, payload, rec), task=True)
        out.update(epoch=c["epoch"], until=stamp(c["until"]), leaseMs=c["leaseMs"])
        return out

    def op_release(self, actor, rec, c, body, h):
        self.end_claim(rec)
        self.set_state(rec, "ready")
        cursor = self.emit(rec["board"], "task.released", actor, {}, rec)
        if "release_no_ready" not in self.bugs:
            cursor = self.emit(rec["board"], "task.ready", actor, {}, rec)
        return self.write_result(rec, cursor, task=True)

    def op_complete(self, actor, rec, c, body, h):
        t = rec["task"]
        machine = h.get("waystone-machine")
        items, files = self.proof(actor, body["proof"], machine)
        self.proof_rules(items, done=True)
        verified = any(i["kind"] == "command" and i["verified"] and i["exitCode"] == 0 for i in items)
        if t["requireVerified"] and not verified and "require_verified_ignored" not in self.bugs:
            raise Err(422, "proof_unverified")
        attachments = []
        for f in files + self.attachments(actor, body.get("attachments") or []):
            if f["id"] not in [a["id"] for a in attachments] or "attach_dupes" in self.bugs:
                attachments.append(f)
        if len(attachments) > 10:
            raise Err(400, "usage")
        labels = {"waystone.origin": machine} if machine and "origin_no_label" not in self.bugs and \
            any(i["kind"] == "command" and i["verified"] for i in items) else {}
        reply = self.add_message(rec["board"], actor, rec["m"]["channel"], body.get("result") or "Completed.",
                                 re_=rec["id"], labels=labels, attachments=attachments,
                                 blocks=[] if "proof_no_block" in self.bugs else
                                 [{"schema": "waystone-proof", "version": 1, "data": i} for i in items])
        self.emit(rec["board"], "message.posted", actor, {}, reply)
        self.end_claim(rec)
        self.set_state(rec, "completed", result=reply["id"])
        cursor = self.ready_waiters(rec, actor, self.emit(rec["board"], "task.completed", actor,
                                                          {"result": reply["id"]}, rec))
        return self.write_result(rec, cursor, result=reply["id"], task=True)

    def ready_waiters(self, rec, actor, cursor):
        """Ready every waiting task whose needs are now all done, on any board (R-NEEDS-3). Returns the head."""
        for i in list(self.order):
            w = self.msgs[i]
            if "ready_same_board" in self.bugs and w["board"] != rec["board"]:
                continue
            if w["task"] and w["task"]["state"] == "waiting" and self.needs_done(w["task"]["needs"]):
                self.set_state(w, "ready")
                cursor = self.emit(w["board"], "task.ready", actor, {}, w)
        return cursor

    def op_fail(self, actor, rec, c, body, h):
        self.end_claim(rec)
        self.set_state(rec, "failed", reason=body["reason"])
        cursor = self.emit(rec["board"], "task.failed", actor, {"reason": body["reason"]}, rec)
        if "ended_need_done" in self.bugs:
            cursor = self.ready_waiters(rec, actor, cursor)
        return self.write_result(rec, cursor, task=True)

    def op_block(self, actor, rec, c, body, h):
        kind = body.get("kind", "person")
        rec["task"]["blocker"] = person_of(actor)
        self.end_claim(rec)
        self.set_state(rec, "blocked", reason=body["reason"], blockKind=kind)
        return self.write_result(rec, self.emit(rec["board"], "task.blocked", actor,
                                                {"reason": body["reason"], "kind": kind}, rec), task=True)

    def op_unblock(self, actor, rec, body):
        self.emit(rec["board"], "task.unblocked", actor, {}, rec)
        return self.write_result(rec, self.ready_or_waiting(rec, actor, reason=None, blockKind=None), task=True)

    def op_reopen(self, actor, rec, body):
        self.emit(rec["board"], "task.reopened", actor, {}, rec)
        cleared = {} if "reopen_keeps_reason" in self.bugs else {"reason": None, "blockKind": None}
        return self.write_result(rec, self.ready_or_waiting(rec, actor, **cleared), task=True)

    def op_cancel(self, actor, rec, body):
        self.end_claim(rec)
        self.set_state(rec, "canceled", reason=body["reason"])
        cursor = self.emit(rec["board"], "task.canceled", actor, {"reason": body["reason"]}, rec)
        if "ended_need_done" in self.bugs:
            cursor = self.ready_waiters(rec, actor, cursor)
        return self.write_result(rec, cursor, task=True)

    def op_assign(self, actor, rec, body):
        rec["task"]["for"] = body["for"]
        cursor = self.emit(rec["board"], "task.assigned", actor, {"for": body["for"]}, rec)
        return self.write_result(rec, cursor, task=True)

    def op_needs(self, actor, rec, body):
        self.check_person = person_of(actor)
        try:
            rec["task"]["needs"] = self.check_needs(rec["board"], body["needs"], self_id=rec["id"])
        finally:
            self.check_person = None
        self.emit(rec["board"], "task.needs", actor, {"needs": rec["task"]["needs"]}, rec)
        if "needs_no_ready_event" in self.bugs:
            self.set_state(rec, "ready" if self.needs_done(rec["task"]["needs"]) else "waiting")
            return self.write_result(rec, self.head(), task=True)
        cursor = self.ready_or_waiting(rec, actor)
        if "needs_ready_while_waiting" in self.bugs and rec["task"]["state"] == "waiting":
            cursor = self.emit(rec["board"], "task.ready", actor, {}, rec)
        return self.write_result(rec, cursor, task=True)

    # --- proof and files ---

    def readable_file(self, person, sha):
        f = self.files.get(sha)
        if f is None:
            return None
        if person in f["uploads"]:
            return f["uploads"][person]
        for i in self.order:
            rec = self.msgs[i]
            if any(a["sha256"] == sha for a in rec["m"]["attachments"]) and self.can_read(person, rec["board"]):
                return next(iter(f["uploads"].values()))
        return None

    def attachment_of(self, actor, file_id):
        sha = file_id[5:] if isinstance(file_id, str) and file_id.startswith("file_") else ""
        found = self.readable_file(person_of(actor), sha)
        if found is None:
            raise Err(422, "proof_missing_file", message=f"no file {file_id} that you may read")
        return {"id": file_id, "name": found["name"], "type": found["type"], "size": found["size"], "sha256": sha}

    def attachments(self, actor, items):
        if len(items) > 10:
            raise Err(400, "usage")
        out = []
        for a in items:
            att = self.attachment_of(actor, a.get("id"))
            att.update({k: a[k] for k in ("name", "type") if k in a})
            out.append(att)
        return out

    def proof(self, actor, items, machine):
        """Normalized proof items and the files they name (R-PROOF-2 to R-PROOF-11)."""
        out, files = [], []
        for it in items:
            if "unknown_kind_note" in self.bugs and isinstance(it, dict) and \
                    it.get("kind") not in ("command", "file", "url", "note"):
                it = {"kind": "note", "summary": str(it.get("kind"))}
            if not isinstance(it, dict) or it.get("kind") not in ("command", "file", "url", "note"):
                raise Err(422, "invalid_block")
            kind = it["kind"]
            item = {"kind": kind}
            summary = it.get("summary") or ""
            if kind == "command":
                code = it.get("exitCode")
                if not isinstance(it.get("command"), str) or not isinstance(code, int) or isinstance(code, bool):
                    raise Err(422, "invalid_block")
                item.update(command=it["command"], exitCode=code)
                if isinstance(it.get("output"), str):
                    item["output"] = it["output"][:4000] if "output_head" in self.bugs else it["output"][-4000:]
                if it.get("outputFileId"):
                    item["outputFile"] = self.attachment_of(actor, it["outputFileId"])
                    files.append(item["outputFile"])
                summary = summary or f"reported {it['command'][:120]}, exit {code}"
                item["verified"] = bool(it.get("verified") is True and machine and "client" in self.origins)
                if "caller_verified" in self.bugs:
                    item["verified"] = it.get("verified") is True
            elif kind == "file":
                item["file"] = self.attachment_of(actor, it.get("fileId"))
                files.append(item["file"])
                summary = summary or f"{it.get('fileKind') or 'file'}: {item['file']['name']}"
                item["verified"] = "file_unverified" not in self.bugs
            elif kind == "url":
                url = it.get("url")
                if not isinstance(url, str) or not re.match(r"^https?://" if "url_any_scheme" not in self.bugs
                                                            else r"^[a-z]+://", url):
                    raise Err(422, "invalid_block")
                item["url"] = url
                summary = summary or f"url: {url[:120]}"
                item["verified"] = False
            else:
                item["verified"] = False
            if not summary:
                raise Err(422, "invalid_block")
            item["summary"] = cut(summary, 500)
            out.append(item)
        return out, files

    def proof_rules(self, items, done):
        if done and not any(i["kind"] in ("command", "file", "url") for i in items) and \
                "note_is_proof" not in self.bugs:
            raise Err(422, "proof_required")
        if done and any(i["kind"] == "command" and i["exitCode"] != 0 for i in items) and \
                "exit_code_ignored" not in self.bugs:
            raise Err(422, "proof_failed")

    def file_route(self, m, sha, actor, h, raw):
        person = person_of(actor)
        if m == "PUT":
            data = raw or b""
            if hashlib.sha256(data).hexdigest() != sha:
                raise Err(422, "file_hash_mismatch")
            f = self.files.setdefault(sha, {"bytes": data, "uploads": {}})
            created = person not in f["uploads"]
            if created:
                first = next(iter(f["uploads"].values()), None)
                name = h.get("waystone-file-name", "file")
                if first and "file_first_name" in self.bugs:
                    name = first["name"]
                f["uploads"][person] = {"id": f"file_{sha}", "sha256": sha, "size": len(data),
                                        "type": h.get("content-type", "application/octet-stream"),
                                        "name": name, "createdAt": stamp(self.now())}
            return (201 if created else 200), dict(f["uploads"][person], created=created)
        found = self.readable_file(person, sha)
        if found is None:
            # The message names the hash asked for, as a real server's path echo does.
            message = "a file with this hash exists, but you cannot read it" if sha in self.files and \
                "leak404" in self.bugs else f"no route {m} /files/{sha}"
            if "suffixleak" in self.bugs and sha in self.files:
                message = f"no route {m} /files/{sha} (it exists)"
            if "truncleak" in self.bugs:
                message = f"a file {sha[:12]} exists" if sha in self.files else f"no route {m} /files/{sha[:12]}"
            leak = [("Waystone-File", "exists")] if sha in self.files and "leak404_header" in self.bugs else []
            said = "a file with this hash exists" if sha in self.files else None
            raise Err(404, "route_not_found", "check the path", message, leak, said)
        return 200, found if m == "HEAD" else self.files[sha]["bytes"]

    # --- cards ---

    def card_data(self, body):
        def bad():
            raise Err(422, "invalid_card")
        limits = "card_no_length_limits" not in self.bugs
        for k, n in (("asked", 2000), ("did", 4000)):
            if not isinstance(body.get(k), str) or not body[k] or (limits and len(body[k]) > n):
                bad()
        if limits and len(body.get("next") or "") > 2000:
            bad()
        if body.get("status") not in ("done", "in-progress", "blocked", "needs-decision", "failed"):
            bad()
        if "kind" in body and body["kind"] not in ("decision", "review", "unblock", "info"):
            bad()
        if len(body.get("proof") or []) > 20:
            bad()
        asks = any(k in body for k in ("question", "options", "recommendation", "kind")) or \
            body["status"] in ("blocked", "needs-decision")
        if asks and not body.get("question"):
            bad()
        labels = [o.get("label") for o in body.get("options") or []]
        if any(not isinstance(x, str) or not x for x in labels) or len(set(labels)) != len(labels):
            bad()
        if "recommendation" in body and body["recommendation"] not in labels and \
                "card_recommendation_unchecked" not in self.bugs:
            bad()
        data = {"asked": body["asked"], "did": body["did"], "status": body["status"]}
        if asks:
            data["ask"] = {k: body[k] for k in ("kind", "question", "options", "recommendation") if k in body}
        for k in ("next", "repo", "repoPath", "branch", "run", "task"):
            if k in body:
                data[k] = body[k]
        return data

    def card(self, actor, b, body):
        self.need_perm(actor, b, "write")
        source = (body.get("source"), body.get("sourceRef"))
        if (source[0] is None) != (source[1] is None):
            raise Err(400, "usage")
        if source[0] is not None and not (SOURCE_NAME.match(source[0]) and SOURCE_REF.match(source[1])):
            raise Err(400, "invalid_label")
        if "card_labels_unchecked" not in self.bugs:
            self.check_labels(body.get("labels"))
        data = self.card_data(body)
        if source[0] is not None and actor != f"{person_of(actor)}/source:{source[0]}" and \
                "source_any_actor" not in self.bugs:
            raise Err(422, "invalid_card")
        bare = "card_channel_bare" in self.bugs
        channel = body.get("channel") or ((body["repo"] if bare else f"cards/{body['repo']}") if body.get("repo")
                                          else None)
        if channel is None:
            raise Err(400, "no_repo")
        if body.get("proof"):
            data["proof"], _ = self.proof(actor, body["proof"], None)
            self.proof_rules(data["proof"], done=body["status"] == "done")
        elif body["status"] == "done":
            raise Err(422, "proof_required")
        late = "card_links_after_write" in self.bugs
        targets = [] if late else [self.parse_ref(x, b) for x in body.get("links") or []]
        for tb, tid in targets:
            self.find(tb, tid, live=False)
        self.sweep(b, actor)
        text = f"[{body['status']}] {cut(body['did'].splitlines()[0], 300)}"
        if "card_text_plain" in self.bugs:
            text = cut(body["did"].splitlines()[0], 300)
        labels = dict(body.get("labels") or {})
        labels.update({"waystone.card": "handoff", "waystone.status": body["status"]})
        if "ask" in data:
            labels["waystone.inbox"] = "open"
        if body.get("repo"):
            labels["repo"] = body["repo"]
        if body.get("for"):
            labels["waystone.for"] = body["for"]
        block = {"schema": "waystone-handoff", "version": 1, "data": data}
        if source[0] is not None:
            anywhere = "source_key_global" in self.bugs
            existing = next((r for r in self.msgs.values() if (anywhere or r["board"] == b) and r["source"] == source),
                            None)
            if existing is not None:
                if "source_moves_channel" in self.bugs:
                    existing["m"]["channel"] = channel
                return 200, self.source_update(actor, existing, data, text, block, targets)
            labels.update({"waystone.source": source[0], "waystone.source-ref": source[1]})
        rec = self.add_message(b, actor, channel, text, labels=labels, blocks=[block])
        rec["source"] = source if source[0] is not None else None
        cursor = self.emit(b, "message.posted", actor, {}, rec)
        if late:
            targets = [self.parse_ref(x, b) for x in body.get("links") or []]
        for tb, tid in targets:
            self.new_link(actor, rec, tb, tid)
        # R-EVT-9: the cursor of the last event the write emitted, its link.added events included.
        out = self.write_result(rec, cursor if "card_cursor_first_event" in self.bugs else self.head())
        if "card_extra_key" in self.bugs:
            out["message"]["extra"] = 1
        return 201, out

    def source_update(self, actor, rec, data, text, block, targets=()):
        if rec["deleted"]:
            raise Err(409, "message_deleted")
        if actor != rec["m"]["by"]:
            raise Err(403, "message_not_owned")
        labels = rec["m"]["labels"]
        inbox = "open" if "ask" in data else None
        same = rec["m"]["blocks"] == [block] and rec["m"]["text"] == text and \
            labels.get("waystone.status") == data["status"] and labels.get("waystone.inbox") == inbox
        # SQ-2: a card's links are content. A target this person has not linked yet makes the update a change.
        new = []
        for tb, tid in [] if "source_update_ignores_links" in self.bugs else targets:
            if tid not in [x for _, x in new] and not any(
                    lk["from"] == rec["id"] and lk["to"] == tid and person_of(lk["by"]) == person_of(actor)
                    for lk in self.links.values()):
                new.append((tb, tid))
        if same and not new and "source_same_edits" not in self.bugs:
            return self.write_result(rec, self.head(), replayed=True)
        if not same or "source_same_edits" in self.bugs:
            rec["m"]["blocks"] = [block]
            rec["m"]["text"] = text
            labels["waystone.status"] = data["status"]
            if inbox is None:
                labels.pop("waystone.inbox", None)
            else:
                labels["waystone.inbox"] = inbox
            rec["m"]["revision"] += 1
            self.emit(rec["board"], "message.edited", actor, {}, rec)
        for tb, tid in new:
            self.new_link(actor, rec, tb, tid)
        # R-EVT-9: the cursor of the last event the update emitted.
        return self.write_result(rec, self.head())

    def card_close(self, actor, b, body):
        self.need_perm(actor, b, "write")
        if "answer" in body and "note" in body:
            raise Err(400, "usage")
        self.sweep(b, actor)
        key = (body["source"], body["sourceRef"])
        rec = next((r for r in self.msgs.values() if r["board"] == b and r["source"] == key), None)
        if rec is None:
            raise Err(404, "message_not_found")
        if actor != rec["m"]["by"]:
            raise Err(403, "message_not_owned")
        if rec["m"]["labels"].get("waystone.inbox") == "done" and "close_again_event" not in self.bugs:
            return self.write_result(rec, self.head(), replayed=True)
        text = body.get("answer") or body.get("note")
        if text:
            reply = self.add_message(b, actor, rec["m"]["channel"], text, re_=rec["id"])
            self.emit(b, "message.posted", actor, {}, reply)
        sets = {"waystone.inbox": "done"}
        if body.get("answer") in self.option_labels(rec) and "close_no_choice" not in self.bugs:
            sets["waystone.choice"] = body["answer"]
        return self.write_result(rec, self.set_labels(rec, actor, sets))

    def ask_of(self, rec):
        for blk in rec["m"]["blocks"]:
            if blk["schema"] == "waystone-handoff":
                return blk["data"].get("ask") or {}
        return {}

    def option_labels(self, rec):
        return [o["label"] for o in self.ask_of(rec).get("options", [])]

    # --- inbox and resolve ---

    def item_kind(self, rec):
        if rec["deleted"]:
            return None
        if rec["m"]["labels"].get("waystone.inbox") == "open" or \
                ("resolve_closed_card" in self.bugs and rec["m"]["labels"].get("waystone.inbox") == "done"):
            return "card"
        t = rec["task"]
        if t and t["state"] == "blocked" and t["blockKind"] == "person":
            return "task"
        if t and t["state"] == "waiting" and self.stuck_needs(t) and "inbox_no_stuck" not in self.bugs:
            return "stuck"
        return None

    def stuck_needs(self, t):
        return [n for n in t["needs"] if self.msgs[n.rsplit(":", 1)[1]]["task"]["state"] in ("failed", "canceled")]

    def item_for(self, rec, kind):
        if kind == "card":
            if "card_for_ignored" in self.bugs:
                return person_of(rec["m"]["by"])
            return rec["m"]["labels"].get("waystone.for") or person_of(rec["m"]["by"])
        if kind == "task" and "task_item_for_blocker" in self.bugs:
            return rec["task"].get("blocker") or person_of(rec["task"]["owner"])
        return person_of(rec["task"]["owner"])

    def inbox(self, person, q):
        if "notice_on_lapse" in self.bugs:
            self.notice_check(recorded=False)
        boards = [x for x in (q.get("boards") or "").split(",") if x] or list(self.boards)
        items = []
        for i in self.order:
            rec = self.msgs[i]
            kind = self.item_kind(rec)
            if kind is None or rec["board"] not in boards or not self.can_read(person, rec["board"]):
                continue
            if self.item_for(rec, kind) != person:
                continue
            if q.get("repo") and rec["m"]["labels"].get("repo") != q["repo"] and "inbox_repo_ignored" not in self.bugs:
                continue
            ask = self.ask_of(rec) if kind == "card" else {}
            question = {"card": ask.get("question", ""), "task": rec["task"]["reason"] if rec["task"] else "",
                        "stuck": "a need failed or was canceled"}[kind]
            if kind == "task" and "token_in_task_item" in self.bugs:
                question += f" (claim {rec['task'].get('last_token')})"
            item = {"id": self.qid(rec["board"], i), "type": kind, "board": rec["board"],
                    "channel": rec["m"]["channel"], "by": rec["m"]["by"], "for": person,
                    "createdAt": rec["m"]["createdAt"], "question": question, "options": ask.get("options", []),
                    "recommendation": ask.get("recommendation"),
                    "source": rec["source"][0] if rec["source"] and "inbox_source_null" not in self.bugs else None}
            if kind == "card":
                item.update(text=rec["m"]["text"], labels=dict(rec["m"]["labels"]))
            if kind == "stuck":
                item["needs"] = self.stuck_needs(rec["task"])
            items.append((rec["seq"], item))
        for lid, n in self.notices.items():
            lk = self.links[lid]
            if person_of(lk["by"]) != person or lk["board"] not in boards or not self.can_read(person, lk["board"]):
                continue
            src = self.msgs[lk["from"]]
            # R-LINK-7: a notice's whole target is the recorded one until a write records a lapse: its status, its
            # task's state and claim, and the labels derived from them.
            self.as_recorded = "notice_lazy_status" not in self.bugs and "notice_task_lazy" not in self.bugs
            try:
                view = self.view_link(lk, person)
            finally:
                self.as_recorded = False
            if "notice_task_lazy" in self.bugs:
                view["target"]["status"] = self.status_of(self.msgs[lk["to"]], recorded=True)
            items.append((n["seq"], {"id": self.qid(lk["board"], lid), "type": "link", "board": lk["board"],
                                     "channel": src["m"]["channel"], "by": lk["by"], "for": person,
                                     "createdAt": n["at"], "question": "a linked message changed", "options": [],
                                     "recommendation": None, "source": None,
                                     "link": view, "previousStatus": n["previous"]}))
        return {"items": [x for _, x in sorted(items, key=lambda p: p[0])], "cursor": self.head()}

    def resolve(self, actor, b, mid, body):
        self.need_perm(actor, b, "read")
        if "/" in actor and "resolve_agent_ok" not in self.bugs:
            raise Err(403, "as_required")
        if "answer" not in body and not body.get("dismiss"):
            raise Err(400, "usage")
        self.sweep(b, actor)
        rec = self.find(b, mid)
        if rec["source"] and "resolve_source_ok" not in self.bugs:
            raise Err(409, "source_card", "a source card is answered in its source tool, which closes it")
        kind = self.item_kind(rec)
        if kind is None:
            raise Err(422, "invalid_card")
        if self.item_for(rec, kind) != person_of(actor) and "resolve" not in self.perms(actor, b) and \
                "resolve_any_reader" not in self.bugs:
            raise Err(403, "forbidden")
        if kind != "card":
            self.owner_check(actor, rec)
        text = body["answer"] if "answer" in body else f"Dismissed: {body.get('note') or 'no reason given'}"
        if "dismiss_no_note" in self.bugs and "answer" not in body:
            text = "Dismissed"
        first = "resolve_reply_first" in self.bugs and kind == "task"
        if first:
            reply = self.add_message(b, actor, rec["m"]["channel"], text, re_=rec["m"]["re"] or rec["id"],
                                     reply_to=rec["id"] if rec["m"]["re"] else None)
            self.emit(b, "message.posted", actor, {}, reply)
        if kind == "task":
            self.emit(b, "task.unblocked", actor, {}, rec)
            self.ready_or_waiting(rec, actor, reason=None, blockKind=None)
        if first:
            cursor = self.head()
        else:
            reply = self.add_message(b, actor, rec["m"]["channel"], text, re_=rec["m"]["re"] or rec["id"],
                                     reply_to=rec["id"] if rec["m"]["re"] else None)
            cursor = self.emit(b, "message.posted", actor, {}, reply)
        if kind == "card":
            sets = {"waystone.inbox": "done"}
            if body.get("answer") in self.option_labels(rec) or ("choice_any_answer" in self.bugs and
                                                                 "answer" in body):
                sets["waystone.choice"] = body["answer"]
            cursor = self.set_labels(rec, actor, sets)
        return self.write_result(reply, cursor, item=self.qid(b, rec["id"]))

    # --- links ---

    def status_of(self, rec, recorded=False):
        if rec["deleted"]:
            return "deleted"
        if rec["task"]:
            return rec["task"]["state"] if recorded or "link_status_stored" in self.bugs else self.state_of(rec)
        if "link_card_message" in self.bugs:
            return "message"
        return rec["m"]["labels"].get("waystone.status") or "message"

    def target(self, rec, person, stub=False):
        out = {"ref": self.qid(rec["board"], rec["id"]), "board": rec["board"], "id": rec["id"],
               "status": self.status_of(rec)}
        if stub:
            return dict(out, stub=True)
        kind = "task" if rec["task"] else "card" if rec["m"]["labels"].get("waystone.card") else "message"
        if person is not None and not self.can_read(person, rec["board"]):
            if "stub_author" in self.bugs:
                out["ref"] = f"{person_of(rec['m']['by'])}:{rec['board']}:{rec['id']}"
            return dict(out, stub=True, **({"kind": kind} if "stub_kind" in self.bugs else {}))
        out.update(stub=False, kind=kind, message=self.view_message(rec))
        if rec["task"] and "full_without_task" not in self.bugs:
            out["task"] = self.view_task(rec)
        return out

    def needs_now(self, needs):
        """Needs as stored, each qualified by its task's board now (R-MOVE-5)."""
        if "move_needs_old_board" in self.bugs:
            return list(needs)
        ids = [n.rsplit(":", 1)[1] for n in needs]
        return [self.qid(self.msgs[i]["board"], i) for i in ids]

    def view_link(self, lk, person, stub=False):
        to_board = lk["to_board"] if "move_links_old_board" in self.bugs else self.msgs[lk["to"]]["board"]
        return {"id": lk["id"], "ref": self.qid(lk["board"], lk["id"]), "from": self.qid(lk["board"], lk["from"]),
                "to": self.qid(to_board, lk["to"]), "by": lk["by"], "createdAt": lk["createdAt"],
                "target": self.target(self.msgs[lk["to"]], person_of(person), stub=stub)}

    def event_link(self, lk, actor):
        """A link event's payload: every reader of the source board reads it, so the target is the stub, whatever the
        actor may read (R-PERM-5)."""
        return self.view_link(lk, actor, stub="link_event_full_target" not in self.bugs)

    def new_link(self, actor, rec, tb, tid):
        lid = f"lnk_{len(self.links) + 1:020d}"
        self.links[lid] = {"id": lid, "board": rec["board"], "from": rec["id"], "to": tid, "to_board": tb,
                           "by": actor, "createdAt": stamp(self.now()), "seq": self.next_seq(),
                           "seen": self.status_of(self.msgs[tid], recorded=True)}
        self.emit(rec["board"], "link.added", actor, {"link": self.event_link(self.links[lid], actor)}, rec)
        return lid

    def link_add(self, actor, b, mid, body):
        self.need_perm(actor, b, "write")
        tb, tid = self.parse_ref(body["to"], b)
        self.sweep(b, actor)
        rec = self.find(b, mid)
        if rec["m"]["re"] and "link_from_reply" not in self.bugs:
            raise Err(400, "usage")
        self.find(tb, tid, live=False)
        for lk in self.links.values():
            if lk["from"] == mid and lk["to"] == tid and (person_of(lk["by"]) == person_of(actor) or
                                                          "link_shared_pair" in self.bugs):
                return 200, {"link": self.view_link(lk, actor), "cursor": self.head(), "replayed": True}
        lid = self.new_link(actor, rec, tb, tid)
        return 201, {"link": self.view_link(self.links[lid], actor), "cursor": self.head()}

    def notice_check(self, recorded=True):
        """Open or replace a link notice when a recorded event changed a target's status (R-LINK-7)."""
        for lid, lk in self.links.items():
            now = self.status_of(self.msgs[lk["to"]], recorded=recorded)
            if now != lk["seen"]:
                first = self.notices.get(lid, {}).get("previous") if "notice_keeps_first" in self.bugs else None
                self.notices[lid] = {"previous": first or lk["seen"], "seq": self.next_seq(), "at": stamp(self.now())}
                lk["seen"] = now

    def link_remove(self, actor, b, mid, lid):
        """R-LINK-8: the link's creator, the creator's person acting directly, or a manager of the source board."""
        self.need_perm(actor, b, "write")
        rec = self.find(b, mid, live=False)
        lk = self.links.get(lid)
        mine = actor == (lk or {}).get("by") or actor == person_of((lk or {}).get("by") or "")
        if "link_remove_any_actor" in self.bugs and lk is not None:
            mine = mine or person_of(actor) == person_of(lk["by"])
        if "link_remove_author" in self.bugs:
            mine = mine or person_of(actor) == person_of(rec["m"]["by"])
        if "link_remove_owner_first" in self.bugs and not mine and "manage" not in self.perms(person_of(actor), b):
            raise Err(403, "message_not_owned")
        if lk is None or lk["from"] != rec["id"]:
            raise Err(404, "link_not_found")
        if not mine and "manage" not in self.perms(person_of(actor), b):
            raise Err(403, "message_not_owned")
        view, payload = self.view_link(lk, actor), self.event_link(lk, actor)
        del self.links[lid]
        self.notices.pop(lid, None)
        return {"link": view, "cursor": self.emit(b, "link.removed", actor, {"link": payload}, rec)}

    def link_resolve(self, actor, b, lid, body):
        """R-INBOX-10, checked in the order of errors.md: as_required and the arguments, then link_not_found, then
        forbidden."""
        self.need_perm(actor, b, "read")
        lk = self.links.get(lid)
        if "link_resolve_target_first" in self.bugs and (lk is None or lk["board"] != b):
            raise Err(404, "link_not_found")
        if "/" in actor:
            raise Err(403, "as_required")
        if "answer" not in body and not body.get("dismiss") and "link_resolve_any_body" not in self.bugs:
            raise Err(400, "usage", message="pass answer or dismiss")
        if lk is None or lk["board"] != b:
            raise Err(404, "link_not_found")
        if person_of(lk["by"]) != actor and not ("notice_resolve_grant" in self.bugs and
                                                 "resolve" in self.perms(actor, b)):
            raise Err(403, "forbidden")
        self.notices.pop(lid, None)
        return {"link": self.view_link(lk, actor), "cursor": self.head()}

    def refs(self, actor, q):
        out = []
        # An empty entry, as in ids=alpha:<id>, is no ID: 400 usage, as the reference client and server-node answer.
        for ref in [x for x in (q.get("ids") or "").split(",") if x or "refs_skip_empty" not in self.bugs]:
            b, mid = self.parse_ref(ref, None)
            rec = self.msgs.get(mid)
            if rec is None or (b and rec["board"] != b):
                if "refs_unknown_skipped" in self.bugs:
                    continue
                raise Err(404, "message_not_found")
            out.append(self.target(rec, None if "refs_full_unreadable" in self.bugs else person_of(actor)))
        if "refs_sorted" in self.bugs:
            out.sort(key=lambda x: x["ref"])
        return {"refs": out, "cursor": self.head()}
