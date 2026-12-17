import { describe, expect, it } from "vitest";
import {
  budgetHealth,
  cashFlowForecast,
  categoryPacing,
  detectRecurringCharges,
  expandLines,
  incomeVsExpense,
  netWorth,
  spendingByCategory,
  spendingByPayee,
} from "../src/tools/analytics.ts";
import { IDS } from "./helpers/fake-ynab.ts";
import { harness } from "./helpers/harness.ts";

describe("spending reports", () => {
  it("counts split lines, refunds and uncategorized; excludes income, transfers and tracking accounts", async () => {
    const h = harness();
    const result = await h.query(spendingByCategory, { budget_id: IDS.plan });
    expect(result.since_date).toBe("2026-12-01");
    expect(result.total_spending).toBe("1716.65");
    const byName = Object.fromEntries(result.rows.map((r: { name: string; spending: string }) => [r.name, r.spending]));
    expect(byName).toEqual({ Rent: "1500.00", Groceries: "170.67", Dining: "35.99", Uncategorized: "9.99" });
  });

  it("groups by category group", async () => {
    const h = harness();
    const result = await h.query(spendingByCategory, { budget_id: IDS.plan, group_by: "category_group" });
    const byName = Object.fromEntries(result.rows.map((r: { name: string; spending: string }) => [r.name, r.spending]));
    expect(byName).toEqual({ Bills: "1500.00", Everyday: "206.66", Uncategorized: "9.99" });
  });

  it("reports spending by payee, split lines included", async () => {
    const h = harness();
    const result = await h.query(spendingByPayee, { budget_id: IDS.plan });
    const byName = Object.fromEntries(result.rows.map((r: { payee_name: string; spending: string }) => [r.payee_name, r.spending]));
    expect(byName).toEqual({ Landlord: "1500.00", Grocer: "190.67", StreamCo: "15.99", "(no payee)": "9.99" });
  });

  it("limits the range and validates dates", async () => {
    const h = harness();
    await expect(h.query(spendingByCategory, { budget_id: IDS.plan, since_date: "2020-01-01" })).rejects.toThrow(/limited/);
    await expect(h.query(spendingByCategory, { budget_id: IDS.plan, since_date: "2026-12-10", until_date: "2026-12-01" })).rejects.toThrow(/on or before/);
  });

  it("expands split transactions into lines", () => {
    const lines = expandLines([
      { id: "t", date: "2026-12-01", amount: -30, cleared: "cleared", approved: true, account_id: "a", payee_id: "p", deleted: false, subtransactions: [
        { id: "s1", transaction_id: "t", amount: -20, category_id: "c1", deleted: false },
        { id: "s2", transaction_id: "t", amount: -10, category_id: "c2", deleted: true },
      ] },
    ]);
    expect(lines).toEqual([expect.objectContaining({ amount: -20, category_id: "c1", payee_id: "p" })]);
  });
});

describe("income, net worth and pacing", () => {
  it("compares income and expense by month", async () => {
    const h = harness();
    const result = await h.query(incomeVsExpense, { budget_id: IDS.plan });
    expect(result.months.map((m: { month: string }) => m.month)).toEqual(["2026-10-01", "2026-11-01", "2026-12-01"]);
    expect(result.months[0]).toMatchObject({ income: "6000.00", expense: "3800.00", net: "2200.00", savings_rate_percent: 36.7, partial: false });
    expect(result.months[2].partial).toBe(true);
    expect(result.totals).toMatchObject({ income: "15000.00", expense: "10530.00" });
    expect(result.averages_excluding_current_month).toMatchObject({ months: 2, income: "6000.00", expense: "4150.00" });
  });

  it("computes net worth now and at past month ends", async () => {
    const h = harness();
    const result = await h.query(netWorth, { budget_id: IDS.plan, months_back: 1 });
    expect(result).toMatchObject({ net_worth: "62050.00", assets: "62500.00", liabilities: "-450.00", tracking: "50000.00" });
    expect(result.history).toEqual([{ month_end: "2026-11-30", net_worth: "60516.65", net_worth_milliunits: 60_516_650 }]);
  });

  it("flags overspent and fast-spending categories", async () => {
    const h = harness();
    const result = await h.query(categoryPacing, { budget_id: IDS.plan });
    expect(result.month_elapsed_percent).toBe(54.8);
    const status = Object.fromEntries(result.categories.map((c: { name: string; status: string }) => [c.name, c.status]));
    expect(status).toEqual({ Dining: "overspent", Groceries: "ahead_of_pace", Rent: "ahead_of_pace" });
    expect(result.overspent_total).toBe("50.00");
    const all = await h.query(categoryPacing, { budget_id: IDS.plan, include_on_track: true });
    expect(all.categories.map((c: { name: string }) => c.name)).toContain("Utilities");
    expect(all.categories.map((c: { name: string }) => c.name)).not.toContain("Visa");
  });

  it("checks budget health", async () => {
    const h = harness();
    const result = await h.query(budgetHealth, { budget_id: IDS.plan });
    expect(result.ready_to_assign).toBe("250.00");
    expect(result.status).toBe("needs_attention");
    expect(result.uncategorized_count).toBe(1);
    expect(result.unapproved_count).toBe(2);
    expect(result.overspent.map((c: { name: string }) => c.name)).toEqual(["Dining"]);
  });
});

describe("cash flow forecast", () => {
  it("projects scheduled transactions, netting transfers between included accounts", async () => {
    const h = harness();
    const result = await h.query(cashFlowForecast, { budget_id: IDS.plan });
    expect(result).toMatchObject({ from_date: "2026-12-17", until_date: "2027-01-16", start_balance: "12050.00", end_balance: "13450.00", lowest_balance: "11850.00", lowest_date: "2026-12-20" });
    expect(result.events.map((e: { date: string; amount: string }) => `${e.date} ${e.amount}`)).toEqual([
      "2026-12-20 -200.00",
      "2026-12-20 200.00",
      "2026-12-24 1500.00",
      "2026-12-28 -100.00",
      "2027-01-01 -1500.00",
      "2027-01-07 1500.00",
    ]);
    const checking = result.accounts.find((a: { account_id: string }) => a.account_id === IDS.checking);
    expect(checking).toMatchObject({ end_balance: "3700.00", lowest_balance: "2200.00", lowest_date: "2027-01-01", goes_negative: false });
  });

  it("can focus on one account", async () => {
    const h = harness();
    const result = await h.query(cashFlowForecast, { budget_id: IDS.plan, account_ids: [IDS.savings], horizon_days: 10 });
    expect(result.events).toHaveLength(1);
    expect(result.end_balance).toBe("10200.00");
    await expect(h.query(cashFlowForecast, { budget_id: IDS.plan, horizon_days: 400 })).rejects.toThrow(/horizon_days/);
  });
});

describe("recurring charges", () => {
  it("detects a monthly subscription", async () => {
    const h = harness();
    const result = await h.query(detectRecurringCharges, { budget_id: IDS.plan });
    expect(result.recurring).toHaveLength(1);
    expect(result.recurring[0]).toMatchObject({ payee_id: IDS.streaming, cadence: "monthly", occurrences: 4, typical_amount: "15.99", next_expected_date: "2027-01-11", has_scheduled_transaction: false });
    expect(result.estimated_monthly_total).toBe("15.99");
  });
});
