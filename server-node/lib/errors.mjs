// errors.mjs — the error body of spec/rules/errors.md and the HTTP status of each server code.
// A handler throws ApiError; the HTTP layer turns it into {reason, message, hint, next} with the status below.

export const STATUS = Object.freeze({
  upgrade_required: 426,
  server_upgrade_required: 400,
  unauthenticated: 401,
  route_not_found: 404,
  request_too_large: 413,
  rate_limited: 429,
  unavailable: 503,
  internal: 500,
  board_not_found: 404,
  forbidden: 403,
  invalid_profile: 400,
  as_required: 403,
  cross_server_reference: 400,
  usage: 400,
  invalid_channel: 400,
  invalid_label: 400,
  reserved_label: 400,
  text_too_long: 400,
  message_not_found: 404,
  message_moved: 409,
  message_deleted: 409,
  message_not_owned: 403,
  message_exists: 409,
  revision_conflict: 409,
  label_conflict: 409,
  schema_not_found: 422,
  schema_immutable: 409,
  invalid_schema: 400,
  invalid_block: 422,
  reserved_schema: 400,
  invalid_card: 422,
  no_repo: 400,
  source_card: 409,
  link_not_found: 404,
  dependency_failed: 424,
  cursor_expired: 410,
  nothing_ready: 409,
  task_claimed: 409,
  task_waiting: 409,
  task_blocked: 409,
  task_finished: 409,
  task_assigned: 403,
  task_not_owned: 403,
  task_state: 409,
  task_full: 409,
  task_not_shared: 409,
  claim_not_held: 409,
  claim_lost: 409,
  invalid_needs: 422,
  proof_required: 422,
  proof_failed: 422,
  proof_unverified: 422,
  proof_missing_file: 422,
  proof_too_large: 413,
  file_hash_mismatch: 422,
});

export class ApiError extends Error {
  constructor(reason, message, hint = null, extra = {}) {
    super(message);
    if (!(reason in STATUS)) throw new Error(`unknown error code ${reason}`);
    this.reason = reason;
    this.status = STATUS[reason];
    this.hint = hint;
    this.extra = extra; // extra body keys (the version refusal's upgrade, contract and clientVersion)
    this.headers = {};
  }

  body() {
    return { reason: this.reason, message: this.message, hint: this.hint, next: this.hint ? [this.hint] : [], ...this.extra };
  }
}

export const fail = (reason, message, hint = null, extra) => { throw new ApiError(reason, message, hint, extra); };
export const usage = (message, hint = null) => fail('usage', message, hint);
