/**
 * The only way this app talks to YNAB. It sends requests to https://api.ynab.com/v1 only,
 * URL-encodes every path segment, never follows redirects, bounds time and response size, and
 * never retries a write: not on 429, not on 5xx, not on a network failure. GET requests are
 * retried once on 502/503/504 or a network failure. Error messages never include credentials.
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
    const attempts = method === "GET" ? 2 : 1;
    for (let attempt = 1; ; attempt++) {
      const maxRequests = this.options.maxRequests ?? LIMITS.maxRequestsPerCall;
      if (this.requestCount >= maxRequests) {
        throw new SafetyError(
          `This call would need more than ${maxRequests} YNAB requests; narrow it (fewer IDs, a shorter date range) to protect the 200 requests/hour limit.`,
        );
      }
      this.requestCount++;
      let response: Response;
      try {
        response = await this.send(method, url, body);
      } catch (error) {
        if (method !== "GET") {
          this.writes.push({ method, path, status: "network_error" });
          throw new UncertainOutcomeError(
            `The ${method} request to YNAB failed before a response arrived (${describeError(error)}). ` +
              "It may or may not have been applied. It was not retried: check current state before trying again.",
          );
        }
        if (attempt < attempts && !this.options.signal?.aborted) {
          await this.pause();
          continue;
        }
        throw new Error(`YNAB request failed: ${describeError(error)}`);
      }
      this.readRateLimit(response);
      if (method !== "GET") this.writes.push({ method, path, status: response.status });

      if (response.status >= 300 && response.status < 400) {
        throw new SafetyError(`YNAB answered with an unexpected redirect (${response.status}); it was not followed.`);
      }
      if (response.status === 429) throw new RateLimitError(method);
      if (!response.ok) {
        if (method === "GET" && attempt < attempts && [502, 503, 504].includes(response.status)) {
          await this.pause();
          continue;
        }
        const detail = await this.readError(response);
        throw new YnabApiError(response.status, detail.id, detail.name, detail.detail, method);
      }
      return (await this.readJson(response)) as T;
    }
  }

  private async send(method: HttpMethod, url: string, body: unknown): Promise<Response> {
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
      return await this.options.fetch(url, init);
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

  private async readText(response: Response): Promise<string> {
    const length = Number(response.headers.get("content-length") ?? "0");
    if (length > LIMITS.maxResponseBytes) {
      throw new SafetyError("YNAB returned a response larger than this app reads; narrow the request.");
    }
    const text = await response.text();
    if (text.length > LIMITS.maxResponseBytes) {
      throw new SafetyError("YNAB returned a response larger than this app reads; narrow the request.");
    }
    return text;
  }

  private async readJson(response: Response): Promise<unknown> {
    const text = await this.readText(response);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`YNAB returned a response that is not JSON (status ${response.status}).`);
    }
  }

  private async readError(response: Response): Promise<{ id: string; name: string; detail: string }> {
    try {
      const parsed = JSON.parse(await this.readText(response)) as { error?: { id?: unknown; name?: unknown; detail?: unknown } };
      const error = parsed?.error ?? {};
      return {
        id: typeof error.id === "string" ? error.id : String(response.status),
        name: typeof error.name === "string" ? error.name : "",
        detail: typeof error.detail === "string" ? error.detail : "",
      };
    } catch {
      return { id: String(response.status), name: "", detail: "" };
    }
  }
}
