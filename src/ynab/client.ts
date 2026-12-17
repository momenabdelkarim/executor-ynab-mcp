/**
 * The only way this app talks to YNAB. It sends requests to https://api.ynab.com/v1 only,
 * URL-encodes every path segment, never follows redirects, bounds time and response size, and
 * never retries a write: not on 429, not on 5xx, not on a network failure. GET requests are
 * retried once on 502/503/504 or a network failure. Error messages never include credentials or
 * YNAB's own error text.
 *
 * Response bodies are read as a byte stream with a hard UTF-8 byte cap, and the request's abort
 * timeout stays armed until the whole body has been read. Once a write has been sent, every
 * failure other than a definitive YNAB refusal (see `DEFINITIVE_REJECTION_STATUSES`) is reported as
 * an `UncertainOutcomeError`: an unreadable, oversized or non-JSON answer to a write means YNAB may
 * well have applied it.
 */
import { LIMITS } from "../config.ts";
import { InputError, RateLimitError, SafetyError, UncertainOutcomeError, YnabApiError, describeError } from "../core/errors.ts";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface YnabClientOptions {
  /** `ctx.fetch` from Executor, or a mock in tests. */
  fetch: FetchLike;
  /** Credential headers rendered from the account's declared placement (`account.headers()`). */
  headers: () => Record<string, string>;
  /** Host cancellation for this invocation. */
  signal?: AbortSignal;
  /** Override for tests. */
  timeoutMs?: number;
  /** Override for tests. */
  maxRequests?: number;
  /** Override for tests. */
  maxResponseBytes?: number;
  /** Delay before the single GET retry; tests pass 0. */
  retryDelayMs?: number;
}

export interface RateLimitInfo {
  used: number;
  limit: number;
}

export interface WriteRecord {
  method: HttpMethod;
  path: string;
  status: number | "network_error";
}

/** Build a YNAB API path from a template, encoding every interpolated segment. */
export function ynabPath(strings: TemplateStringsArray, ...segments: Array<string | number>): string {
  let out = strings[0] ?? "";
  segments.forEach((segment, index) => {
    const text = String(segment);
    if (text === "" || text === "." || text === ".." || /[\u0000-\u001f]/.test(text)) {
      throw new InputError("An ID in the request path is empty or invalid.");
    }
    out += encodeURIComponent(text) + (strings[index + 1] ?? "");
  });
  return out;
}

type Query = Record<string, string | number | boolean | undefined | null>;

/** The body was larger than the byte cap. */
class ResponseTooLarge extends Error {
  override readonly name = "ResponseTooLarge";
  constructor() {
    super("the response is larger than this app reads");
  }
}

/** The body did not finish arriving before the request timed out or was cancelled. */
class BodyTimeout extends Error {
  override readonly name = "BodyTimeout";
  constructor() {
    super("the response body did not finish arriving before the request timed out or was cancelled");
  }
}

type Exchange =
  | { sent: false; error: unknown }
  | { sent: true; response: Response; body: { ok: true; text: string } | { ok: false; error: unknown } };

/**
 * Read a response body as UTF-8 with a hard byte cap, giving up when `signal` aborts. The body is
 * consumed chunk by chunk, so an oversized answer is cut off at the cap instead of buffered whole.
 */
export async function readBoundedText(response: Response, signal: AbortSignal, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ResponseTooLarge();
  }
  const stream = response.body;
  if (!stream) return "";
  const reader = stream.getReader();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new BodyTimeout());
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => undefined);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new ResponseTooLarge();
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export class YnabClient {
  private requestCount = 0;
  /** The most recent `X-Rate-Limit` reading, such as 36/200. */
  rateLimit: RateLimitInfo | undefined;
  /** Every write this client sent, in order, with its outcome. */
  readonly writes: WriteRecord[] = [];

  private readonly options: YnabClientOptions;

  constructor(options: YnabClientOptions) {
    this.options = options;
  }

  /** How many requests this client has sent. */
  get requestsMade(): number {
    return this.requestCount;
  }

  /** The most requests this client may send in one tool call. */
  get maxRequests(): number {
    return this.options.maxRequests ?? LIMITS.maxRequestsPerCall;
  }

  /** How many more requests this tool call may send. */
  get remainingRequests(): number {
    return Math.max(0, this.maxRequests - this.requestCount);
  }

  get<T>(path: string, query?: Query): Promise<T> {
    return this.request<T>("GET", path, undefined, query);
  }

  post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  put<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("PUT", path, body);
  }

  patch<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("PATCH", path, body);
  }

  delete<T>(path: string): Promise<T> {
    return this.request<T>("DELETE", path);
  }

  private buildUrl(path: string, query?: Query): string {
    if (!path.startsWith("/") || path.includes("..") || path.includes("//") || /[?#\s]/.test(path)) {
      throw new InputError("Refusing a malformed YNAB API path.");
    }
    const url = new URL(LIMITS.apiBase + path);
    if (url.protocol !== "https:" || url.host !== LIMITS.apiHost) {
      throw new SafetyError("Refusing to send a request anywhere but https://api.ynab.com.");
    }
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  private async request<T>(method: HttpMethod, path: string, body?: unknown, query?: Query): Promise<T> {
    const url = this.buildUrl(path, query);
    const write = method !== "GET";
    const attempts = write ? 1 : 2;
    for (let attempt = 1; ; attempt++) {
      if (this.requestCount >= this.maxRequests) {
        throw new SafetyError(
          `This call would need more than ${this.maxRequests} YNAB requests; narrow it (fewer IDs, a shorter date range) to protect the 200 requests/hour limit.`,
        );
      }
      this.requestCount++;
      const exchange = await this.exchange(method, url, body);
      if (!exchange.sent) {
        if (write) {
          this.writes.push({ method, path, status: "network_error" });
          throw new UncertainOutcomeError(
            `The ${method} request to YNAB failed before a response arrived (${describeError(exchange.error)}). ` +
              "It may or may not have been applied. It was not retried: check current state before trying again.",
          );
        }
        if (attempt < attempts && !this.options.signal?.aborted) {
          await this.pause();
          continue;
        }
        throw new Error(`YNAB request failed: ${describeError(exchange.error)}`);
      }
      const { response } = exchange;
      this.readRateLimit(response);
      if (write) this.writes.push({ method, path, status: response.status });

      if (response.status >= 300 && response.status < 400) {
        if (write) {
          throw new UncertainOutcomeError(
            `YNAB answered the ${method} with a redirect (${response.status}). It was not followed, and the write may or may not have been applied: check current state before trying again.`,
          );
        }
        throw new SafetyError(`YNAB answered with an unexpected redirect (${response.status}); it was not followed.`);
      }
      if (response.status === 429) throw new RateLimitError(method);
      if (!response.ok) {
        if (!write && attempt < attempts && [502, 503, 504].includes(response.status)) {
          await this.pause();
          continue;
        }
        throw new YnabApiError(response.status, exchange.body.ok ? errorIdOf(exchange.body.text) : undefined, method);
      }
      if (!exchange.body.ok) {
        const reason = describeBodyFailure(exchange.body.error);
        if (write) throw this.unreadableWrite(method, response.status, reason);
        if (exchange.body.error instanceof ResponseTooLarge) throw new SafetyError("YNAB returned a response larger than this app reads; narrow the request.");
        throw new Error(`YNAB's response could not be read (${reason}).`);
      }
      try {
        return JSON.parse(exchange.body.text) as T;
      } catch {
        if (write) throw this.unreadableWrite(method, response.status, "it is not JSON");
        throw new Error(`YNAB returned a response that is not JSON (status ${response.status}).`);
      }
    }
  }

  private unreadableWrite(method: HttpMethod, status: number, reason: string): UncertainOutcomeError {
    return new UncertainOutcomeError(
      `YNAB answered the ${method} with status ${status}, but its response could not be read (${reason}). ` +
        "The write was probably applied. It was not retried: check current state before trying again.",
    );
  }

  /**
   * Send one request and read its whole body under one abort timer, so a body that never finishes
   * arriving still times out.
   */
  private async exchange(method: HttpMethod, url: string, body: unknown): Promise<Exchange> {
    const controller = new AbortController();
    const outer = this.options.signal;
    const onAbort = () => controller.abort();
    if (outer?.aborted) controller.abort();
    outer?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? LIMITS.requestTimeoutMs);
    try {
      const headers: Record<string, string> = { accept: "application/json", ...this.options.headers() };
      const init: RequestInit = { method, headers, redirect: "manual", signal: controller.signal };
      if (body !== undefined) {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      let response: Response;
      try {
        response = await this.options.fetch(url, init);
      } catch (error) {
        return { sent: false, error };
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        return { sent: true, response, body: { ok: true, text: "" } };
      }
      try {
        const text = await readBoundedText(response, controller.signal, this.options.maxResponseBytes ?? LIMITS.maxResponseBytes);
        return { sent: true, response, body: { ok: true, text } };
      } catch (error) {
        return { sent: true, response, body: { ok: false, error } };
      }
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onAbort);
    }
  }

  private pause(): Promise<void> {
    const ms = this.options.retryDelayMs ?? 500;
    return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
  }

  private readRateLimit(response: Response): void {
    const header = response.headers.get("x-rate-limit");
    const match = header ? /^(\d+)\/(\d+)$/.exec(header.trim()) : null;
    if (match) this.rateLimit = { used: Number(match[1]), limit: Number(match[2]) };
  }
}

function describeBodyFailure(error: unknown): string {
  if (error instanceof ResponseTooLarge || error instanceof BodyTimeout) return error.message;
  if (error instanceof TypeError) return "it is not valid UTF-8 or the connection dropped while it was read";
  return "reading it failed";
}

/** The `error.id` of a YNAB error body, and nothing else from it. */
function errorIdOf(text: string): unknown {
  try {
    const parsed = JSON.parse(text) as { error?: { id?: unknown } } | null;
    return parsed?.error?.id;
  } catch {
    return undefined;
  }
}
