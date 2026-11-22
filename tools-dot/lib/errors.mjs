// magpie-dot — error codes and HTTP mapping.
// Every failure carries a stable machine code so callers (and tests) branch on
// the code instead of parsing prose.
export class DotError extends Error {
  constructor(code, message, details = {}, status = 400) {
    super(message);
    this.name = "DotError";
    this.code = code;
    this.details = details;
    this.status = status;
  }
  toJSON() {
    return { error: { code: this.code, message: this.message, details: this.details } };
  }
}

export function fail(code, message, details = {}, status) {
  return new DotError(code, message, details, status ?? 400);
}

/** code -> default HTTP status */
export const STATUS = {
  invalid_args: 400,
  missing_idempotency_key: 400,
  budget_exceeded: 413,
  session_revision_conflict: 409,
  idempotency_conflict: 409,
  idempotency_record_expired: 409,
  operation_conflict: 409,
  session_turn_in_flight: 409,
  session_not_bound: 409,
  binding_not_verified: 409,
  job_not_resumable: 409,
  job_not_cancellable: 409,
  already_completed: 409,
  resume_not_authorized: 403,
  job_not_found: 404,
  queue_full: 429,
  broker_suspended: 503,
  upstream_not_executed: 502,
  adapter_unavailable: 503,
  internal_error: 500,
  lease_invalid: 409,
  lease_expired: 409,
  result_conflict: 409,
  invalid_state_transition: 409,
  session_not_bound: 409,
  binding_creation_unknown: 502,
  uncertain_delivery: 502,
  remote_failed: 502,
  unauthorized: 401,
  cross_origin_denied: 403,
  not_found: 404,
  intake_closed: 503,
  broker_already_running: 409,
  db_unreadable: 500,
  credential_scope_mismatch: 403,
  binding_not_verified: 409,
  restore_quarantine: 409,
  // §29 a revoked account may not claim or read its data
  account_revoked: 403,
  // §20 the remote context cannot be continued without an explicit checkpoint
  needs_context: 409,
};

export function statusFor(code) {
  return STATUS[code] ?? 400;
}

export function toErrorBody(err) {
  if (err instanceof DotError) return { status: err.status, body: err.toJSON() };
  return {
    status: 500,
    body: { error: { code: "internal_error", message: err?.message ?? String(err), details: {} } },
  };
}
