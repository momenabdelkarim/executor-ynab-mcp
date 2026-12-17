import { describe, expect, it } from "vitest";
import { RateLimitError, SafetyError, UncertainOutcomeError, YnabApiError } from "../src/core/errors.ts";
import { YnabClient, ynabPath } from "../src/ynab/client.ts";

type Call = { url: string; init: RequestInit };

function client(responses: Array<Response | Error>, options: { maxRequests?: number } = {}) {
  const calls: Call[] = [];
  const c = new YnabClient({
    fetch: async (url, init) => {
      calls.push({ url, init });
      const next = responses.shift();
      if (!next) throw new Error("no more responses");
      if (next instanceof Error) throw next;
      return next;
    },
    headers: () => ({ authorization: "Bearer exsec2_handle" }),
    retryDelayMs: 0,
    ...options,
  });
  return { c, calls };
}

const ok = (body: unknown = { data: {} }, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status: 200, headers });
const status = (code: number) => new Response(JSON.stringify({ error: { id: String(code), name: "err", detail: "failed" } }), { status: code });

describe("YnabClient", () => {
  it("never retries a write on 429", async () => {
    for (const method of ["post", "patch", "put"] as const) {
      const { c, calls } = client([status(429), ok()]);
      await expect(c[method]("/plans/x/transactions", {})).rejects.toBeInstanceOf(RateLimitError);
      expect(calls).toHaveLength(1);
    }
    const { c, calls } = client([status(429), ok()]);
    await expect(c.delete("/plans/x/transactions/y")).rejects.toThrow(/not sent again/);
    expect(calls).toHaveLength(1);
  });

  it("never retries a write on 5xx and says so", async () => {
    for (const code of [500, 502, 503, 504]) {
      const { c, calls } = client([status(code), ok()]);
      const error = await c.post("/plans/x/transactions", {}).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(YnabApiError);
      expect((error as Error).message).toMatch(/not retried/);
      expect(calls).toHaveLength(1);
    }
  });

  it("reports a write that failed in transit as uncertain, without retrying", async () => {
    const { c, calls } = client([new TypeError("socket hang up"), ok()]);
    await expect(c.patch("/plans/x/transactions", {})).rejects.toBeInstanceOf(UncertainOutcomeError);
    expect(calls).toHaveLength(1);
    expect(c.writes).toEqual([{ method: "PATCH", path: "/plans/x/transactions", status: "network_error" }]);
  });

  it("retries a read once on 502/503/504 or a network error, never on 429", async () => {
    const a = client([status(503), ok({ data: { ok: 1 } })]);
    await expect(a.c.get("/user")).resolves.toEqual({ data: { ok: 1 } });
    expect(a.calls).toHaveLength(2);
    const b = client([new TypeError("reset"), ok()]);
    await expect(b.c.get("/user")).resolves.toBeDefined();
    expect(b.calls).toHaveLength(2);
    const d = client([status(503), status(503), ok()]);
    await expect(d.c.get("/user")).rejects.toBeInstanceOf(YnabApiError);
    expect(d.calls).toHaveLength(2);
    const e = client([status(429), ok()]);
    await expect(e.c.get("/user")).rejects.toBeInstanceOf(RateLimitError);
    expect(e.calls).toHaveLength(1);
  });

  it("does not follow redirects", async () => {
    const { c, calls } = client([new Response(null, { status: 302, headers: { location: "https://evil.example/" } })]);
    await expect(c.get("/user")).rejects.toBeInstanceOf(SafetyError);
    expect(calls[0]?.init.redirect).toBe("manual");
  });

  it("only talks to https://api.ynab.com/v1 and sends the account's headers", async () => {
    const { c, calls } = client([ok()]);
    await c.get("/plans", { include_accounts: true, skipped: undefined });
    expect(calls[0]?.url).toBe("https://api.ynab.com/v1/plans?include_accounts=true");
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe("Bearer exsec2_handle");
    await expect(c.get("//evil.example/x")).rejects.toThrow(/malformed/);
    await expect(c.get("/plans/../user")).rejects.toThrow(/malformed/);
  });

  it("reads the rate limit header", async () => {
    const { c } = client([ok({ data: {} }, { "x-rate-limit": "37/200" })]);
    await c.get("/user");
    expect(c.rateLimit).toEqual({ used: 37, limit: 200 });
  });

  it("caps requests per call", async () => {
    const { c } = client([ok(), ok(), ok()], { maxRequests: 2 });
    await c.get("/user");
    await c.get("/user");
    await expect(c.get("/user")).rejects.toThrow(/more than 2 YNAB requests/);
  });

  it("sanitizes YNAB error details", async () => {
    const { c } = client([new Response(JSON.stringify({ error: { id: "400", name: "bad_request", detail: `Bearer leaked-token ${"k".repeat(45)}` } }), { status: 400 })]);
    const error = (await c.post("/plans/x/transactions", {}).catch((e: unknown) => e)) as Error;
    expect(error.message).not.toContain("leaked-token");
    expect(error.message).not.toContain("k".repeat(45));
  });
});

describe("ynabPath", () => {
  it("URL-encodes each path segment", () => {
    expect(ynabPath`/plans/${"a/b?c"}/accounts`).toBe("/plans/a%2Fb%3Fc/accounts");
  });

  it("refuses empty, dot and control-character segments", () => {
    expect(() => ynabPath`/plans/${""}/x`).toThrow();
    expect(() => ynabPath`/plans/${".."}/x`).toThrow();
    expect(() => ynabPath`/plans/${"."}/x`).toThrow();
    expect(() => ynabPath`/plans/${"a\nb"}/x`).toThrow();
  });
});
