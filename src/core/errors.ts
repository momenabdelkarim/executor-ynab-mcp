/**
 * Error types. Every message is written by this app for the person or agent calling the tool. No
 * message ever carries a credential, and none carries YNAB's own error prose: an upstream error
 * body is reduced to its HTTP status and, when it is one YNAB documents, its error ID, and the
 * text shown is this app's own. So an upstream error cannot smuggle instructions to the agent.
 */

/** Invalid tool input. Nothing was sent to YNAB. */
export class InputError extends Error {
  override readonly name = "InputError";
}

/** A safety rule refused the call. Nothing was sent to YNAB. */
export class SafetyError extends Error {
  override readonly name = "SafetyError";
}

/** A preview token was missing, expired, used, or no longer matches fresh state. */
export class PreviewError extends Error {
  override readonly name = "PreviewError";
}

/**
 * YNAB error IDs from the API documentation, each with a message written here. Anything else YNAB
 * sends is reported as "unrecognized" and its text is dropped.
 */
const YNAB_ERRORS: Readonly<Record<string, string>> = {
  "400": "YNAB rejected the request as invalid (bad_request). Check the exact IDs, amounts and fields.",
  "401": "YNAB rejected the credential (not_authorized). Reconnect YNAB in Executor.",
  "403.1": "The YNAB subscription has lapsed (subscription_lapsed).",
  "403.2": "The YNAB trial has expired (trial_expired).",
  "403.3": "The YNAB credential is not allowed to do this (unauthorized_scope).",
  "403.4": "The request would exceed YNAB's data limit (data_limit_reached).",
  "404.1": "YNAB has no such endpoint (not_found).",
  "404.2": "YNAB has no such resource (resource_not_found). Check the exact IDs.",
  "409": "YNAB refused the request because it conflicts with existing data (conflict).",
  "429": "YNAB's rate limit was reached (too_many_requests).",
  "500": "YNAB had an internal error (internal_server_error).",
  "503": "YNAB is temporarily unavailable (service_unavailable).",
};

/** Statuses where YNAB refused a request before applying it. Any other failure of a write is uncertain. */
export const DEFINITIVE_REJECTION_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 409, 422, 429]);

function statusMessage(status: number): string {
  if (status === 422) return "YNAB could not process the request (unprocessable).";
  if (status >= 500) return `YNAB failed with a server error (${status}).`;
  return `YNAB answered with status ${status}.`;
}

/** YNAB answered with an error status. Only the status and an allowlisted error ID are kept. */
export class YnabApiError extends Error {
  override readonly name = "YnabApiError";
  readonly status: number;
  /** A documented YNAB error ID such as "404.2", or "unrecognized". */
  readonly errorId: string;
  readonly method: string;
  constructor(status: number, upstreamErrorId: unknown, method: string) {
    const known = typeof upstreamErrorId === "string" && Object.hasOwn(YNAB_ERRORS, upstreamErrorId) ? upstreamErrorId : null;
    const text = known ? (YNAB_ERRORS[known] as string) : statusMessage(status);
    const write = method !== "GET";
    const outcome = !write
      ? ""
      : DEFINITIVE_REJECTION_STATUSES.has(status)
        ? " YNAB refused the write, so nothing was changed. It was not retried."
        : " The write may or may not have been applied. It was not retried: check current state before trying again.";
    super(`YNAB API ${method} failed with HTTP ${status}${known ? ` (error ${known})` : ""}: ${text}${outcome}`);
    this.status = status;
    this.errorId = known ?? "unrecognized";
    this.method = method;
  }
}

/** YNAB's rolling 200 requests/hour limit was reached. */
export class RateLimitError extends Error {
  override readonly name = "RateLimitError";
  constructor(method: string) {
    super(
      "YNAB rate limit reached (200 requests per rolling hour per token). Wait before trying again." +
        (method !== "GET" ? " The write was refused by YNAB and was not sent again." : ""),
    );
  }
}

/** The request may or may not have been applied by YNAB (network failure, timeout, unreadable answer). */
export class UncertainOutcomeError extends Error {
  override readonly name = "UncertainOutcomeError";
}

/**
 * Whether a failed write is known not to have changed anything in YNAB: it was refused locally
 * before it was sent (input, safety and preview errors are only ever thrown before dispatch), or
 * YNAB refused it with a definitive 4xx status. Every other failure after dispatch is uncertain.
 */
export function isDefinitiveRejection(error: unknown): boolean {
  if (error instanceof InputError || error instanceof SafetyError || error instanceof PreviewError) return true;
  if (error instanceof RateLimitError) return true;
  return error instanceof YnabApiError && DEFINITIVE_REJECTION_STATUSES.has(error.status);
}

/** Whether a failure leaves the outcome of a write unknown. */
export function isUncertain(error: unknown): boolean {
  return !isDefinitiveRejection(error);
}

const REDACTIONS: Array<[RegExp, string]> = [
  [/bearer\s+[^\s"',;]+/gi, "Bearer [redacted]"],
  [/authorization["']?\s*[:=]\s*["']?[^\s"',;]+/gi, "authorization: [redacted]"],
  [/exsec2?_[A-Za-z0-9_\-.]+/g, "[redacted-handle]"],
];

/** YNAB IDs (UUIDs, optionally with a `_YYYY-MM-DD` occurrence suffix) are safe to show. */
const SAFE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(_\d{4}-\d{2}-\d{2})?$/i;

/** Remove anything that could be a credential from a message, and bound its length. */
export function sanitize(message: string): string {
  let out = message;
  for (const [pattern, replacement] of REDACTIONS) out = out.replace(pattern, replacement);
  // Any other long opaque run could be a token: redact it unless it is a plain YNAB ID.
  out = out.replace(/[A-Za-z0-9_\-]{32,}/g, (run) => (SAFE_ID.test(run) ? run : "[redacted]"));
  return out.length > 1500 ? `${out.slice(0, 1500)}…` : out;
}

/** A safe one-line description of any thrown value. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return sanitize(`${error.name}: ${error.message}`);
  return sanitize(String(error));
}
