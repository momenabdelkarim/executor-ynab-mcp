/**
 * Regression tests for the sign-off check of the write path. Every test runs against the fake YNAB
 * API and in-memory SQLite; nothing reaches the network.
 */
import { describe, expect, it } from "vitest";
import { UncertainOutcomeError } from "../src/core/errors.ts";
import { getEntry } from "../src/store/journal.ts";
import { createCategoryGroup, moveCategoryBudget } from "../src/tools/categories.ts";
import { clearTransactions } from "../src/tools/reconciliation.ts";
import { createTransactions, updateTransactions } from "../src/tools/transactions-write.ts";
import { IDS, uid } from "./helpers/fake-ynab.ts";
import { harness, OWNER } from "./helpers/harness.ts";
import type { TestSql } from "./helpers/sqlite.ts";

const MONTH = "2026-12-01";
const item = { account_id: IDS.checking, date: "2026-12-16", payee_id: IDS.grocer };
const move = { budget_id: IDS.plan, month: MONTH, from_category_id: IDS.groceries, to_category_id: IDS.dining, amount: "50.00" };

function receiptStatuses(db: TestSql): string[] {
  return db.exec<{ status: string }>("SELECT status FROM write_receipts ORDER BY created_at").toArray().map((r) => r.status);
}

function journalStatuses(db: TestSql): string[] {
  return db.exec<{ status: string }>("SELECT status FROM undo_journal ORDER BY seq").toArray().map((r) => r.status);
}

const EMPTY_2XX = [
  ['{"data":{}}', "an empty data object"],
  ['{"data":{"transactions":[]}}', "an empty transaction list"],
] as const;

describe("A: a 2xx that leaves out requested rows is an uncertain outcome, never a success", () => {
  for (const [raw, label] of EMPTY_2XX) {
    it(`create_transactions: 201 with ${label} keeps receipts uncertain and journals outcome_uncertain`, async () => {
      const h = harness();
      h.ynab.respondRaw("POST", /\/transactions$/, 201, raw, { apply: true });
      const transactions = [
        { ...item, amount: "-31.00" },
        { ...item, amount: "-32.00" },
      ];
      const error = await h.mutate(createTransactions, { budget_id: IDS.plan, transactions }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UncertainOutcomeError);
      expect((error as Error).message).toMatch(/accounts for 0 of 2 requested transactions/);
      expect(receiptStatuses(h.db)).toEqual(["uncertain", "uncertain"]);
      expect(journalStatuses(h.db)).toEqual(["outcome_uncertain"]);
      // A blind repeat is blocked, and nothing more is sent.
      await expect(h.mutate(createTransactions, { budget_id: IDS.plan, transactions })).rejects.toThrow(/outcome is unknown/);
      expect(h.ynab.writes()).toHaveLength(1);
    });

    it(`update_transactions: 200 with ${label} is uncertain, not "Updated 0"`, async () => {
      const h = harness();
      h.ynab.respondRaw("PATCH", /\/transactions$/, 200, raw, { apply: true });
      const error = await h
        .mutate(updateTransactions, { budget_id: IDS.plan, transaction_ids: [uid(601), uid(608)], changes: { approved: true } })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UncertainOutcomeError);
      expect(journalStatuses(h.db)).toEqual(["outcome_uncertain"]);
      expect(h.db.count("undo_journal", "status IN ('recorded', 'audit_only')")).toBe(0);
    });

    it(`clear_transactions: 200 with ${label} is uncertain, not an empty undoable entry`, async () => {
      const h = harness();
      const uncleared = h.ynab.plan().transactions.filter((t) => t.account_id === IDS.checking && t.cleared === "uncleared" && !t.deleted).slice(0, 2);
      expect(uncleared).toHaveLength(2);
      h.ynab.respondRaw("PATCH", /\/transactions$/, 200, raw, { apply: true });
      const error = await h
        .mutate(clearTransactions, { budget_id: IDS.plan, account_id: IDS.checking, transaction_ids: uncleared.map((t) => t.id) })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UncertainOutcomeError);
      expect(journalStatuses(h.db)).toEqual(["outcome_uncertain"]);
      expect(h.db.count("undo_journal", "status IN ('recorded', 'audit_only')")).toBe(0);
    });
  }

  for (const [raw, label] of [
    ['{"data":{}}', "an empty data object"],
    ['{"data":{"category_group":null}}', "a null category group"],
  ] as const) {
    it(`create_category_group: 201 with ${label} is uncertain, not verification.ok`, async () => {
      const h = harness();
      h.ynab.respondRaw("POST", /\/category_groups$/, 201, raw, { apply: true });
      const error = await h.mutate(createCategoryGroup, { budget_id: IDS.plan, name: "Fun" }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UncertainOutcomeError);
      expect(journalStatuses(h.db)).toEqual(["outcome_uncertain"]);
    });
  }

  it("create_transactions: a row reported in duplicate_import_ids is not missing", async () => {
    const h = harness();
    h.ynab.respondRaw("POST", /\/transactions$/, 201, '{"data":{"transaction_ids":[],"transactions":[],"duplicate_import_ids":["YNAB:-33000:2026-12-16:1"],"server_knowledge":1}}');
    const result = await h.mutate(createTransactions, { budget_id: IDS.plan, transactions: [{ ...item, amount: "-33.00", import_id: "YNAB:-33000:2026-12-16:1" }] });
    expect(result.duplicate_import_ids).toEqual(["YNAB:-33000:2026-12-16:1"]);
    expect(result.transactions).toEqual([]);
    expect(result.undo_entry_id).toBeNull();
    expect(journalStatuses(h.db)).toEqual([]);
  });

  it("create_transactions: a partial list with an unexplained missing row is uncertain", async () => {
    const h = harness();
    const realFetch = h.ynab.fetch;
    h.options.fetch = async (url, init) => {
      const response = await realFetch(url, init);
      if (init.method !== "POST" || !url.endsWith("/transactions")) return response;
      const body = (await response.json()) as { data: { transactions: unknown[] } };
      body.data.transactions = body.data.transactions.slice(0, 1);
      return new Response(JSON.stringify(body), { status: 201, headers: { "content-type": "application/json" } });
    };
    const error = await h
      .mutate(createTransactions, { budget_id: IDS.plan, transactions: [{ ...item, amount: "-34.00" }, { ...item, amount: "-35.00" }] })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UncertainOutcomeError);
    expect(receiptStatuses(h.db)).toEqual(["uncertain", "uncertain"]);
    expect(journalStatuses(h.db)).toEqual(["outcome_uncertain"]);
  });
});

describe("B: a money move is claimed only when its second PATCH was actually sent", () => {
  const amounts = (h: ReturnType<typeof harness>) => [
    h.ynab.monthAmounts(h.ynab.plan(), MONTH, IDS.groceries).budgeted,
    h.ynab.monthAmounts(h.ynab.plan(), MONTH, IDS.dining).budgeted,
  ];

  it("an ambiguous first PATCH plus a concurrent edit matching the target is outcome_uncertain, with no undo", async () => {
    const h = harness();
    const realFetch = h.ynab.fetch;
    h.options.fetch = async (url, init) => {
      if (init.method === "PATCH" && url.endsWith(IDS.groceries)) {
        await realFetch(url, init); // YNAB applied the first write, but its answer was lost...
        h.ynab.monthAmounts(h.ynab.plan(), MONTH, IDS.dining).budgeted = 150_000; // ...and someone else set the destination.
        throw new TypeError("connection reset");
      }
      return realFetch(url, init);
    };
    const error = await h.mutate(moveCategoryBudget, move).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UncertainOutcomeError);
    expect((error as Error).message).toMatch(/Nothing was reversed/);
    expect(amounts(h)).toEqual([550_000, 150_000]);
    // Only the first PATCH was sent: no second write, no compensation.
    expect(h.ynab.writes().map((w) => w.path)).toEqual([expect.stringMatching(new RegExp(`${IDS.groceries}$`))]);
    const rows = h.db.exec<{ id: string }>("SELECT id FROM undo_journal").toArray();
    expect(rows).toHaveLength(1);
    const entry = getEntry(h.db, OWNER, rows[0]?.id as string);
    expect(entry.status).toBe("outcome_uncertain");
    expect(entry.undoable).toBe(false);
    expect(entry.undo).toBeNull();
    expect(entry.before).toMatchObject({ from: { budgeted: 600_000 }, to: { budgeted: 100_000 } });
    expect(entry.after).toMatchObject({ from: { budgeted: 550_000 }, to: { budgeted: 150_000 } });
    expect(entry.note).toMatch(/second was never sent/);
  });

  it("keeps the before balances when the recovery re-read also fails", async () => {
    const h = harness();
    const realFetch = h.ynab.fetch;
    let failed = false;
    h.options.fetch = async (url, init) => {
      if (init.method === "PATCH" && url.endsWith(IDS.dining)) {
        failed = true;
        throw new TypeError("connection reset");
      }
      if (failed && (init.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({ error: { id: "429", name: "too_many_requests", detail: "slow down" } }), { status: 429, headers: { "content-type": "application/json" } });
      }
      return realFetch(url, init);
    };
    await expect(h.mutate(moveCategoryBudget, move)).rejects.toBeInstanceOf(UncertainOutcomeError);
    const rows = h.db.exec<{ id: string }>("SELECT id FROM undo_journal").toArray();
    expect(rows).toHaveLength(1);
    const entry = getEntry(h.db, OWNER, rows[0]?.id as string);
    expect(entry.status).toBe("outcome_uncertain");
    expect(entry.undo).toBeNull();
    expect(entry.before).toMatchObject({ month: MONTH, from: { id: IDS.groceries, budgeted: 600_000 }, to: { id: IDS.dining, budgeted: 100_000 } });
    expect(entry.note).toMatch(/Recovery read failed/);
  });
});

describe("polish: an undo plan too large to keep is reported as audit-only", () => {
  it("returns undo_tool null when the stored entry dropped its undo plan", async () => {
    const h = harness();
    const memo = "m".repeat(500);
    const transactions = Array.from({ length: 25 }, (_, i) => ({
      ...item,
      amount: "-50.00",
      memo: `split ${i}`,
      subtransactions: Array.from({ length: 50 }, () => ({ amount: "-1.00", category_id: IDS.groceries, memo })),
    }));
    const result = await h.mutate(createTransactions, { budget_id: IDS.plan, transactions });
    expect(result.transactions).toHaveLength(25);
    expect(result.undo_entry_id).toEqual(expect.any(String));
    expect(result.undo_tool).toBeNull();
    const entry = getEntry(h.db, OWNER, result.undo_entry_id);
    expect(entry.status).toBe("audit_only");
    expect(entry.undo_tool).toBeNull();
    expect(entry.note).toMatch(/too large to keep/);
  });

  it("still returns the undo tool for an ordinary entry", async () => {
    const h = harness();
    const result = await h.mutate(createTransactions, { budget_id: IDS.plan, transactions: [{ ...item, amount: "-36.00" }] });
    expect(result.undo_tool).toBe("undo_create_by_delete");
    expect(getEntry(h.db, OWNER, result.undo_entry_id).status).toBe("recorded");
  });
});
