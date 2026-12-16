/**
 * Error codes for dispatch-core operations.
 */
export type DispatchErrorCode =
  | 'INVALID_HANDOFF'
  | 'MISSING_FIELD'
  | 'FORBIDDEN_FIELD'
  | 'INVALID_AGENT'
  | 'AGENT_NOT_ALLOWED'
  | 'REVIEW_FAILED'
  | 'REVIEW_NOT_FOUND'
  | 'TOKEN_INVALID'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_NOT_FOUND'
  | 'HASH_MISMATCH'
  | 'LAUNCH_FAILED'
  | 'EMPTY_RESPONSE'
  | 'REPO_ROOT_MISMATCH'
  | 'CONFIG_NOT_FOUND'
  | 'NOT_BOOTSTRAPPED'
  | 'REGISTRY_NOT_FOUND'
  | 'CLEANUP_ERROR'
  | 'STATUS_ERROR'
  | 'PARSE_ERROR'
  | 'FILE_NOT_FOUND'
  | 'FILE_WRITE_ERROR'
  | 'RUN_NOT_FOUND'
  | 'LOOKUP_FAILED'
  | 'ENVIRONMENT_UNSUPPORTED'
  | 'BACKGROUND_LAUNCH_FAILED'
  | 'WAIT_TIMEOUT'
  | 'ALLOCATION_FAILED'
  // --- v2 dispatch pipeline (PLN-0004 S0) ---
  | 'BAD_RECORD'
  | 'MISSING_WRITE_SCOPE'
  | 'DIRTY_REPO'
  | 'ADMISSION_FAILED'
  | 'MODEL_NOT_FOUND'
  | 'ASSEMBLE_FAILED'
  | 'ADAPTER_FAILED'
  | 'WSL2_EXEC_FAILED'
  | 'CLONE_FAILED'
  | 'DELIVERY_FAILED'
  | 'CAPTURE_FAILED'
  | 'PREFLIGHT_FAILED'
  | 'PIPELINE_FAILED'
  // --- v2 background dispatch (PLN-0004 S1) ---
  | 'ACTIVE_RUN_EXISTS'
  // --- v2 credential/registry gates (PLN-0004 S3) ---
  | 'EFFORT_UNSUPPORTED'
  | 'CREDENTIALS_WITH_WEB'
  | 'UNKNOWN_PROFILE'
  | 'CREDENTIAL_NOT_CONFIGURED'
  | 'CREDENTIAL_EXPIRES_DURING_RUN'
  // --- v2 full admission gate (PLN-0004 S4) ---
  | 'ENVELOPE_EXCEEDS_MODE'
  | 'STALE_WRITE_SCOPE'
  // --- v2 gitignored write_scope refusal (WK-0180) ---
  | 'WRITE_SCOPE_UNCAPTURABLE'
  | 'MISSING_READ_FIRST'
  | 'BAD_BASE_REF'
  | 'BASE_DRIFT'
  // --- v2 slice chain readiness (create-handoff) ---
  | 'SLICE_NOT_READY'
  // --- v2 one chain end per work item, fix-up limit ---
  | 'FIXUP_LIMIT'
  // --- v2 slice chain completeness (derive-review, merge-delivery) ---
  | 'SLICES_UNDELIVERED'
  // --- v2 uncommitted declared inputs (WK-0272, DEC-0047 A2 R9) ---
  | 'UNCOMMITTED_READ_FIRST'
  // --- v2 derived review bound to its head (WK-0294, HO-0220 F2) ---
  | 'REVIEWED_SHA_MISMATCH'
  | 'CONTEXT_BUDGET_EXCEEDED'
  | 'BAD_DATA_MOUNT'
  // --- v2 runtime env projection (WK-0201) ---
  | 'BAD_RUNTIME_ENV'
  | 'RUNTIME_EXPORT_OVERLAP'
  // --- v2 required enforcement (PLN-0004 S5) ---
  | 'NO_ISOLATION_ROUTE'
  // --- v2 work-item existence gate (IN-0006 WK-0116; narrowed by DEC-0036 WK-0121) ---
  | 'WORK_ITEM_NOT_FOUND'
  // --- v2 per-HO worker timeout cap (WK-0244) ---
  | 'WORKER_TIMEOUT_EXCEEDS_CAP'
  // --- v2 structured review response header (PLN-0004 S6a, ruling 3) ---
  | 'REVIEW_PARSE_FAILED'
  // --- v2 native spawn pipeline (PLN-0004 D6 — mid_project_review_rulings.md ruling 7) ---
  | 'BWRAP_SPAWN_FAILED'
  | 'CLI_PATH_NOT_MOUNTABLE'
  | 'EXEC_FAILED'
  // --- v2 claude permission probe (WK-0131) ---
  | 'CLAUDE_PERMISSION_PROBE_FAILED'
  // --- v2 stale kb-dispatch MCP server ---
  | 'SERVER_STALE'
  // --- v2 config-driven model defaults (WK-0070) ---
  | 'NO_MODEL_DEFAULT'
  | 'AMBIGUOUS_MODEL_DEFAULT'
  | 'AMBIGUOUS_BACKEND'
  // --- v2 empty validation registry refusal ---
  | 'NO_VALIDATION_REGISTRY'
  // --- v2 host-local config file ---
  | 'HOST_CONFIG_NOT_FOUND'
  | 'BACKEND_NOT_CONFIGURED'
  | 'PROFILE_NOT_CONFIGURED'
  | 'MOUNT_NOT_CONFIGURED';

/**
 * Discriminated union result type for dispatch-core operations.
 */
export type DispatchResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: DispatchErrorCode; message: string; detail?: unknown };

/**
 * Every v2 `DispatchErrorCode` that can be returned as a synchronous refusal: the codes
 * the MCP `dispatch` tool returns before a worker is spawned, plus the codes
 * `merge-delivery` returns as its own refusals. Single source for the MCP instructions'
 * refusal-code list and a pinning test (PLN-0004 S3 D7; extended at S4) — the codes
 * here are the hand-maintained ground truth; nothing else should hand-list them.
 */
export const V2_REFUSAL_CODES = [
  'BAD_RECORD',
  'MISSING_WRITE_SCOPE',
  'DIRTY_REPO',
  'ADMISSION_FAILED',
  'MODEL_NOT_FOUND',
  'PREFLIGHT_FAILED',
  'ACTIVE_RUN_EXISTS',
  'EFFORT_UNSUPPORTED',
  'CREDENTIALS_WITH_WEB',
  'UNKNOWN_PROFILE',
  'CREDENTIAL_NOT_CONFIGURED',
  'CREDENTIAL_EXPIRES_DURING_RUN',
  'ENVELOPE_EXCEEDS_MODE',
  'STALE_WRITE_SCOPE',
  'WRITE_SCOPE_UNCAPTURABLE',
  'MISSING_READ_FIRST',
  'BAD_BASE_REF',
  'CONTEXT_BUDGET_EXCEEDED',
  'BAD_DATA_MOUNT',
  'BAD_RUNTIME_ENV',
  'RUNTIME_EXPORT_OVERLAP',
  'NO_ISOLATION_ROUTE',
  'CLI_PATH_NOT_MOUNTABLE',
  'WORK_ITEM_NOT_FOUND',
  'WORKER_TIMEOUT_EXCEEDS_CAP',
  'CLAUDE_PERMISSION_PROBE_FAILED',
  'BASE_DRIFT',
  'SLICE_NOT_READY',
  'FIXUP_LIMIT',
  'SLICES_UNDELIVERED',
  'UNCOMMITTED_READ_FIRST',
  'REVIEWED_SHA_MISMATCH',
  'NO_MODEL_DEFAULT',
  'AMBIGUOUS_MODEL_DEFAULT',
  'AMBIGUOUS_BACKEND',
  'SERVER_STALE',
  'NO_VALIDATION_REGISTRY',
  'HOST_CONFIG_NOT_FOUND',
  'BACKEND_NOT_CONFIGURED',
  'PROFILE_NOT_CONFIGURED',
  'MOUNT_NOT_CONFIGURED',
] as const satisfies readonly DispatchErrorCode[];

/**
 * Create a success result.
 */
export function ok<T>(data: T): DispatchResult<T> {
  return { ok: true, data };
}

/**
 * Create a failure result.
 */
export function fail<T = never>(
  error: DispatchErrorCode,
  message: string,
  detail?: unknown,
): DispatchResult<T> {
  return { ok: false, error, message, detail };
}
