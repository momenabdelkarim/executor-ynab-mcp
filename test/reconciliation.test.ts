import { describe, expect, it } from "vitest";
import { getEntry } from "../src/store/journal.ts";
import { clearTransactions, findCombinations, getReconciliationDiscrepancy, getReconciliationStatus, listUnclearedTransactions } from "../src/tools/reconciliation.ts";
import { undoOperation } from "../src/tools/undo.ts";
import type { Transaction } from "../src/ynab/types.ts";
import { IDS, uid } from "./helpers/fake-ynab.ts";
import { harness, OWNER } from "./helpers/harness.ts";

const account = { budget_id: IDS.plan, account_id: IDS.checking };

describe("reconciliation", () => {
  it("reports balances, counts and the statement difference", async () => {
    const h = harness();
    const status = await h.query(getReconciliationStatus, { ...account, statement_balance: "2459.01" });
    expect(status.uncleared.count).toBe(4);
    expect(status.uncleared.total).toBe("-96.65");
    expect(status.difference_from_cleared).toBe("-40.99");
    expect(status.balanced).toBe(false);
    const balanced = await h.query(getReconciliationStatus, { ...account, statement_balance: "2500.00" });
    expect(balanced.balanced).toBe(true);
  });

  it("summarizes uncleared transactions by age", async () => {
    const h = harness();
    const summary = await h.query(listUnclearedTransactions, account);
    expect(summary.count).toBe(4);
    expect(summary.transactions[0].id).toBe(uid(601));
    expect(summary.age_buckets.find((b: { days: string }) => b.days === "8-30").count).toBe(1);
  });

  it("finds uncleared sets that explain a difference", async () => {
    const h = harness();
    const result = await h.query(getReconciliationDiscrepancy, { ...account, statement_balance: "2459.01" });
    expect(result.difference).toBe("-40.99");
    const sets = result.uncleared_sets_that_close_the_gap.map((s: { transactions: Array<{ id: string }> }) => s.transactions.map((t) => t.id).sort());
    expect(sets).toContainEqual([uid(606), uid(607)].sort());
  });

  it("bounds the subset search", () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ id: String(i), amount: -(i + 1) }) as Transaction);
    expect(findCombinations(rows, -3, 3, 50).map((set) => set.map((t) => t.amount))).toEqual([[-3], [-1, -2]]);
    expect(findCombinations(rows, -1000, 3)).toEqual([]); // only the first 60 rows are searched
    expect(findCombinations(rows, -6, 3, 2)).toHaveLength(2);
  });

  it("clears an exact batch after checking its total, and can be undone", async () => {
    const h = harness();
    const result = await h.mutate(clearTransactions, { ...account, transaction_ids: [uid(606), uid(607)], expected_total: "-40.99" });
    expect(result.cleared_count).toBe(2);
    expect(h.ynab.writes()[0]?.body).toEqual({ transactions: [{ id: uid(606), cleared: "cleared" }, { id: uid(607), cleared: "cleared" }] });
    expect(getEntry(h.db, OWNER, result.undo_entry_id).undo?.type).toBe("restore_transactions");
    await h.mutate(undoOperation, { entry_id: result.undo_entry_id });
    expect(h.ynab.transaction(uid(606))?.cleared).toBe("uncleared");
  });

  it("refuses wrong totals, other accounts and already-cleared rows", async () => {
    const h = harness();
    await expect(h.mutate(clearTransactions, { ...account, transaction_ids: [uid(606), uid(607)], expected_total: "-41.00" })).rejects.toThrow(/total -40.99/);
    await expect(h.mutate(clearTransactions, { ...account, transaction_ids: [uid(602)] })).rejects.toThrow(/different account/);
    await expect(h.mutate(clearTransactions, { ...account, transaction_ids: [uid(600)] })).rejects.toThrow(/already cleared/);
    expect(h.ynab.writes()).toHaveLength(0);
  });
});
