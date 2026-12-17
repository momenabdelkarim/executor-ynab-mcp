import { Effect, Schema } from "effect";
import { ProviderError } from "apps";
import { describe, expect, it } from "vitest";
import app from "../index.ts";
import { allTools, buildOperation, INSTRUCTIONS, toolGroups, tools } from "../src/app.ts";
import { ynab } from "../src/provider.ts";
import { FakeYnab, IDS } from "./helpers/fake-ynab.ts";
import { TestSql } from "./helpers/sqlite.ts";

type Native = {
  kind: "query" | "mutation";
  input: unknown;
  approval?: (ctx: unknown) => Effect.Effect<string>;
  annotations?: Record<string, unknown>;
  run: (ctx: unknown, input: unknown) => Effect.Effect<unknown, unknown>;
};

function native(op: object): Native {
  const value = Object.getOwnPropertySymbols(op)
    .map((s) => (op as Record<symbol, unknown>)[s])
    .find((v) => v && typeof v === "object" && "run" in (v as object));
  return value as Native;
}

async function approvalOf(name: string): Promise<string> {
  const spec = allTools.find((t) => t.name === name);
  if (!spec) throw new Error(`no tool ${name}`);
  const op = native(buildOperation(spec));
  return op.approval ? Effect.runPromise(op.approval({ toolName: name, input: {} })) : "none";
}

const DESTRUCTIVE = ["delete_transaction", "delete_scheduled_transaction", "undo_create_by_delete"];

describe("tool catalog", () => {
  it("has 59 uniquely named tools in 11 groups", () => {
    expect(allTools).toHaveLength(59);
    expect(new Set(allTools.map((t) => t.name)).size).toBe(59);
    expect(Object.fromEntries(toolGroups.map((g) => [g.key, g.tools.length]))).toEqual({
      user: 1,
      budgets: 4,
      accounts: 3,
      categories: 10,
      payees: 7,
      months: 4,
      transactions: 8,
      scheduled: 5,
      reconciliation: 4,
      analytics: 8,
      undo: 5,
    });
    for (const name of [...allTools.map((t) => t.name), ...toolGroups.map((g) => g.key)]) expect(name).toMatch(/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/);
  });

  it("covers the full capability set", () => {
    const names = new Set(allTools.map((t) => t.name));
    for (const required of [
      "get_user", "list_budgets", "get_budget_summary", "get_budget_details", "get_budget_settings",
      "list_accounts", "get_account", "create_account",
      "list_categories", "get_category", "get_month_category", "update_month_category", "move_category_budget", "create_category", "update_category", "create_category_group", "update_category_group",
      "list_payees", "get_payee", "update_payee", "list_payee_locations", "get_payee_location",
      "list_months", "get_month", "list_money_movements",
      "list_transactions", "search_transactions", "get_transaction", "create_transaction", "create_transactions", "update_transaction", "update_transactions", "delete_transaction",
      "list_scheduled_transactions", "get_scheduled_transaction", "create_scheduled_transaction", "update_scheduled_transaction", "delete_scheduled_transaction",
      "get_reconciliation_status", "list_uncleared_transactions", "get_reconciliation_discrepancy", "clear_transactions",
      "spending_by_category", "spending_by_payee", "income_vs_expense", "net_worth", "category_pacing", "budget_health", "cash_flow_forecast",
      "list_undo_history", "get_undo_entry", "preview_undo", "undo_operation", "undo_create_by_delete",
    ]) {
      expect(names, required).toContain(required);
    }
  });

  it("nests tools in routers with the safety instructions at the root", () => {
    const router = Object.getOwnPropertySymbols(tools).map((s) => (tools as unknown as Record<symbol, { meta: { instructions?: string }; children: Record<string, unknown> }>)[s])[0];
    expect(Object.keys(router?.children ?? {})).toEqual(toolGroups.map((g) => g.key));
    expect(router?.meta.instructions).toBe(INSTRUCTIONS);
    expect(INSTRUCTIONS).toMatch(/mode: "preview"/);
    expect(INSTRUCTIONS).not.toMatch(/dry_run/);
    expect(INSTRUCTIONS).toMatch(/never blindly repeat/);
  });
});

describe("approvals", () => {
  it("asks a person only for deletions", async () => {
    const asking: string[] = [];
    for (const spec of allTools) {
      const decision = await approvalOf(spec.name);
      if (decision !== "none") {
        expect(decision, spec.name).toBe("user-approval");
        asking.push(spec.name);
      }
    }
    expect(asking.sort()).toEqual([...DESTRUCTIVE].sort());
  });

  it("declares reads as queries and writes as mutations with matching hints", () => {
    for (const spec of allTools) {
      const op = native(buildOperation(spec));
      expect(op.kind, spec.name).toBe(spec.kind);
      expect(op.annotations?.["readOnlyHint"], spec.name).toBe(spec.kind === "query");
      expect(op.annotations?.["destructiveHint"] === true, spec.name).toBe(DESTRUCTIVE.includes(spec.name));
    }
    expect(allTools.filter((t) => t.kind === "query").map((t) => t.name)).not.toContain("undo_operation");
  });
});

describe("Executor wiring", () => {
  function context(fake: FakeYnab, db: TestSql) {
    return {
      user: { accounts: { ynab: { id: "acc_1", headers: () => ({ authorization: "Bearer exsec2_handle" }) } } },
      fetch: (input: string, init?: RequestInit) => fake.fetch(input, init ?? {}),
      signal: new AbortController().signal,
      cache: {
        forAccount: () => ({
          get: async ({ load }: { load: (ctx: { fetch: typeof fetch; signal: AbortSignal }) => Promise<unknown> }) =>
            load({ fetch: ((input: string, init: RequestInit) => fake.fetch(input, init)) as unknown as typeof fetch, signal: new AbortController().signal }),
        }),
      },
      sql: db,
    };
  }

  /** Like the Executor host: decode the input with the tool's own schema, then run it. */
  function call(name: string, input: unknown, fake = new FakeYnab(), db = new TestSql()) {
    const spec = allTools.find((t) => t.name === name);
    if (!spec) throw new Error(name);
    const op = native(buildOperation(spec));
    const decode = (Schema as unknown as { decodeUnknownEffect: (s: unknown) => (i: unknown) => Effect.Effect<unknown, unknown> }).decodeUnknownEffect(op.input);
    return Effect.runPromise(Effect.flatMap(decode(input), (decoded) => op.run(context(fake, db), decoded)));
  }

  it("default-exports a defineApp app needing one YNAB account", () => {
    expect(Object.keys(app.accounts.user)).toEqual(["ynab"]);
    expect(typeof app.evaluate).toBe("function");
    expect(ynab.hosts).toEqual(["api.ynab.com"]);
    expect(Object.keys(ynab.auth)).toEqual(["token"]);
  });

  it("runs a query end to end with the account's headers and returns plain JSON", async () => {
    const fake = new FakeYnab();
    const result = (await call("list_accounts", { budget_id: IDS.plan }, fake)) as { accounts: unknown[] };
    expect(result.accounts.length).toBeGreaterThan(0);
    expect(fake.log.every((r) => r.authorization === "Bearer exsec2_handle" && r.redirect === "manual")).toBe(true);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it("runs a mutation end to end and journals it in app SQLite", async () => {
    const fake = new FakeYnab();
    const db = new TestSql();
    const input = { budget_id: IDS.plan, account_id: IDS.checking, date: "2026-12-01", amount: "-1.00", payee_id: IDS.grocer };
    const preview = (await call("create_transaction", { ...input, mode: "preview" }, fake, db)) as { preview_token: string };
    expect(fake.writes()).toHaveLength(0);
    const result = (await call("create_transaction", { ...input, mode: "execute", preview_token: preview.preview_token }, fake, db)) as { undo_entry_id: string };
    expect(result.undo_entry_id).toBeTruthy();
    expect(fake.writes()).toHaveLength(1);
    expect(db.count("undo_journal", "owner = ?", "acc_1")).toBe(1);
  });

  it("reports a revoked token as a provider error and sanitizes other errors", async () => {
    const fake = new FakeYnab();
    fake.fail("GET", /accounts$/, 401);
    const error = await call("list_accounts", { budget_id: IDS.plan }, fake).catch((e: unknown) => e);
    expect(JSON.stringify(error)).toMatch(/unauthorized/);
    const fake2 = new FakeYnab();
    fake2.fail("GET", /accounts$/, 400, 1, { error: { id: "400", name: "upstream_name_zq", detail: `Bearer ${"s".repeat(40)} payee "Secret Grocer" in ${IDS.plan}` } });
    const other = await call("list_accounts", { budget_id: IDS.plan }, fake2).then(
      () => null,
      (e: unknown) => e,
    );
    expect(other).not.toBeNull();
    const text = `${(other as Error).message} ${JSON.stringify(other)}`;
    expect(text).toContain("YnabApiError");
    expect(text).toContain("400");
    // Only the app's own allowlisted message: no upstream prose, names or IDs.
    expect(text).not.toContain("s".repeat(40));
    expect(text).not.toContain("Secret Grocer");
    expect(text).not.toContain("upstream_name_zq");
    expect(text).not.toContain(IDS.plan);
  });
});

describe("provider health check", () => {
  const run = (fetchImpl: (url: string, init: RequestInit) => Promise<Response>) =>
    Effect.runPromise(
      (ynab.health as unknown as { run: (ctx: unknown) => Effect.Effect<unknown, unknown> }).run({
        account: { headers: () => ({ authorization: "Bearer exsec2_handle" }) },
        fetch: fetchImpl,
        signal: new AbortController().signal,
        deadline: Date.now() + 10_000,
      }),
    );

  it("reads GET /v1/user and names the account", async () => {
    const calls: string[] = [];
    const result = await run(async (url, init) => {
      calls.push(`${init.method} ${url} ${init.redirect}`);
      return new Response(JSON.stringify({ data: { user: { id: IDS.user } } }), { status: 200 });
    });
    expect(calls).toEqual(["GET https://api.ynab.com/v1/user manual"]);
    expect(result).toEqual({ accountInfo: { externalId: IDS.user, displayName: "YNAB user 00000000" } });
  });

  it("maps failures to provider errors", async () => {
    for (const [status, reason] of [[401, "unauthorized"], [403, "rejected"], [429, "rate_limited"], [500, "unavailable"]] as const) {
      const error = await run(async () => new Response("{}", { status })).catch((e: unknown) => e);
      expect(JSON.stringify(error), String(status)).toContain(reason);
    }
    expect(ProviderError).toBeDefined();
  });
});
