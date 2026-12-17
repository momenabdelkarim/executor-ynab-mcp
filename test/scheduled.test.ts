import { describe, expect, it } from "vitest";
import { getEntry } from "../src/store/journal.ts";
import { createScheduledTransaction, deleteScheduledTransaction, getScheduledTransaction, listScheduledTransactions, updateScheduledTransaction } from "../src/tools/scheduled.ts";
import { addMonthsClamped, occurrences } from "../src/ynab/scheduled.ts";
import type { ScheduledTransaction } from "../src/ynab/types.ts";
import { IDS } from "./helpers/fake-ynab.ts";
import { harness, OWNER } from "./helpers/harness.ts";

const create = { budget_id: IDS.plan, account_id: IDS.checking, date: "2027-01-15", frequency: "monthly" as const, amount: "-9.99", payee_id: IDS.streaming, category_id: IDS.dining };

describe("scheduled transaction tools", () => {
  it("lists soonest first and filters by due date and account", async () => {
    const h = harness();
    const all = await h.query(listScheduledTransactions, { budget_id: IDS.plan });
    expect(all.scheduled_transactions.map((s: { id: string }) => s.id)).toEqual([IDS.schedTransfer, IDS.schedPay, IDS.schedSplit, IDS.schedRent]);
    const soon = await h.query(listScheduledTransactions, { budget_id: IDS.plan, due_within_days: 7 });
    expect(soon.scheduled_transactions).toHaveLength(2);
    const one = await h.query(getScheduledTransaction, { budget_id: IDS.plan, scheduled_transaction_id: IDS.schedSplit });
    expect(one.scheduled_transaction.subtransactions).toHaveLength(2);
  });

  it("creates with exact IDs and journals a delete-to-undo plan", async () => {
    const h = harness();
    const result = await h.mutate(createScheduledTransaction, create);
    expect(result.scheduled_transaction.amount).toBe("-9.99");
    expect(result.undo_tool).toBe("undo_create_by_delete");
    expect(h.ynab.writes()[0]?.body).toEqual({
      scheduled_transaction: { account_id: IDS.checking, date: "2027-01-15", frequency: "monthly", amount: -9990, payee_id: IDS.streaming, category_id: IDS.dining },
    });
    await expect(h.mutate(createScheduledTransaction, create)).rejects.toThrow(/likely duplicate/);
  });

  it("refuses past dates, aliases, closed accounts and bad frequencies", async () => {
    const h = harness();
    await expect(h.mutate(createScheduledTransaction, { ...create, date: "2026-11-01" })).rejects.toThrow(/today or later/);
    await expect(h.mutate(createScheduledTransaction, { ...create, budget_id: "last-used" })).rejects.toThrow(/exact plan UUID/);
    await expect(h.mutate(createScheduledTransaction, { ...create, account_id: IDS.closed })).rejects.toThrow(/closed/);
    await expect(h.mutate(createScheduledTransaction, { ...create, frequency: "fortnightly" as never })).rejects.toThrow(/frequency/);
    expect(h.ynab.writes()).toHaveLength(0);
  });

  it("schedules transfers by exact account ID", async () => {
    const h = harness();
    const { payee_id: _p, category_id: _c, ...rest } = create;
    const result = await h.mutate(createScheduledTransaction, { ...rest, transfer_account_id: IDS.savings });
    expect(result.scheduled_transaction.transfer_account_id).toBe(IDS.savings);
  });

  it("updates by merging into the full record (YNAB replaces it)", async () => {
    const h = harness();
    const result = await h.mutate(updateScheduledTransaction, { budget_id: IDS.plan, scheduled_transaction_id: IDS.schedRent, amount: "-1550.00" });
    expect(h.ynab.writes()[0]?.method).toBe("PUT");
    expect(h.ynab.writes()[0]?.body).toEqual({
      scheduled_transaction: { account_id: IDS.checking, date: "2027-01-01", amount: -1_550_000, payee_id: IDS.landlord, category_id: IDS.rent, memo: null, flag_color: null, frequency: "monthly" },
    });
    expect(result.verification.ok).toBe(true);
    const entry = getEntry(h.db, OWNER, result.undo_entry_id);
    expect(entry.undo).toMatchObject({ type: "restore_scheduled_transaction", restore: { amount: -1_500_000 } });
  });

  it("refuses split scheduled transactions and no-op updates", async () => {
    const h = harness();
    await expect(h.mutate(updateScheduledTransaction, { budget_id: IDS.plan, scheduled_transaction_id: IDS.schedSplit, memo: "x" })).rejects.toThrow(/split/);
    await expect(h.mutate(updateScheduledTransaction, { budget_id: IDS.plan, scheduled_transaction_id: IDS.schedRent, amount: "-1500.00" })).rejects.toThrow(/Nothing would change/);
    await expect(h.mutate(updateScheduledTransaction, { budget_id: IDS.plan, scheduled_transaction_id: IDS.schedRent })).rejects.toThrow(/at least one field/);
  });

  it("deletes and journals a recreate plan", async () => {
    const h = harness();
    const result = await h.mutate(deleteScheduledTransaction, { budget_id: IDS.plan, scheduled_transaction_id: IDS.schedPay });
    expect(h.ynab.plan().scheduled.find((s) => s.id === IDS.schedPay)?.deleted).toBe(true);
    expect(getEntry(h.db, OWNER, result.undo_entry_id).undo).toMatchObject({ type: "recreate_scheduled_transaction", body: { frequency: "everyOtherWeek", amount: 1_500_000 } });
    const split = await h.mutate(deleteScheduledTransaction, { budget_id: IDS.plan, scheduled_transaction_id: IDS.schedSplit });
    expect(split.undo_tool).toBeNull();
  });
});

describe("occurrence expansion", () => {
  const st = (frequency: string, date_first: string, date_next: string) => ({ id: "x", frequency, date_first, date_next, amount: -1, account_id: "a", deleted: false }) as ScheduledTransaction;

  it("keeps the anchor day across short months", () => {
    expect(addMonthsClamped("2026-01-31", 1, 31)).toBe("2026-02-28");
    expect(addMonthsClamped("2026-02-28", 1, 31)).toBe("2026-03-31");
    expect(addMonthsClamped("2026-12-15", 2, 15)).toBe("2027-02-15");
    expect(occurrences(st("monthly", "2026-01-31", "2026-12-31"), "2027-03-31").map((o) => o.date)).toEqual(["2026-12-31", "2027-01-31", "2027-02-28", "2027-03-31"]);
  });

  it("expands day-based, yearly, one-time and approximate frequencies", () => {
    expect(occurrences(st("everyOtherWeek", "2026-01-02", "2026-12-24"), "2027-01-31").map((o) => o.date)).toEqual(["2026-12-24", "2027-01-07", "2027-01-21"]);
    expect(occurrences(st("yearly", "2024-02-29", "2027-02-28"), "2029-03-01").map((o) => o.date)).toEqual(["2027-02-28", "2028-02-29", "2029-02-28"]);
    expect(occurrences(st("never", "2027-01-05", "2027-01-05"), "2027-12-31")).toEqual([{ date: "2027-01-05", approximate: false }]);
    const twice = occurrences(st("twiceAMonth", "2026-01-01", "2026-12-16"), "2027-01-31");
    expect(twice.map((o) => o.date)).toEqual(["2026-12-16", "2027-01-01", "2027-01-16"]);
    expect(twice.every((o) => o.approximate)).toBe(true);
    expect(occurrences(st("daily", "2026-12-01", "2026-12-20"), "2026-12-19")).toEqual([]);
    expect(occurrences(st("daily", "2026-12-01", "2026-12-01"), "2030-01-01", 10)).toHaveLength(10);
  });
});
