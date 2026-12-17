/**
 * Error types. Every message is written for the person or agent calling the tool, and none ever
 * carries a credential: YNAB error details pass through `sanitize` first.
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

/** YNAB answered with an error status. */
export class YnabApiError extends Error {
  override readonly name = "YnabApiError";
  readonly status: number;
  readonly errorId: string;
  readonly errorName: string;
  readonly method: string;
  constructor(status: number, errorId: string, errorName: string, detail: string, method: string) {
    super(
      `YNAB API ${method} failed with ${status} ${errorName || "error"}: ${sanitize(detail || "no detail")}` +
        (method !== "GET" ? " The write was not retried." : ""),
    );
    this.status = status;
    this.errorId = errorId;
    this.errorName = errorName;
    this.method = method;
  }
}

/** YNAB's rolling 200 requests/hour limit was reached. */
export class RateLimitError extends Error {
  override readonly name = "RateLimitError";
  constructor(method: string) {
    super(
      "YNAB rate limit reached (200 requests per rolling hour per token). Wait before trying again." +
        (method !== "GET" ? " The write was not sent again." : ""),
    );
  }
}

/** The request may or may not have reached YNAB (network failure or timeout). */
export class UncertainOutcomeError extends Error {
  override readonly name = "UncertainOutcomeError";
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
