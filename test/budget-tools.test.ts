import { describe, expect, it } from "vitest";
import { createAccount, getAccount, listAccounts } from "../src/tools/accounts.ts";
import {
  createCategory,
  createCategoryGroup,
  getMonthCategory,
  listCategories,
  moveCategoryBudget,
  searchCategories,
  updateCategory,
  updateCategoryGroup,
  updateMonthCategory,
} from "../src/tools/categories.ts";
import { getMonth, listMoneyMovements, listMonths } from "../src/tools/months.ts";
import { createPayee, listPayeeLocations, listPayees, searchPayees, updatePayee } from "../src/tools/payees.ts";
import { getBudgetDetails, getBudgetSettings, getBudgetSummary, getUser, listBudgets } from "../src/tools/plans.ts";
import { IDS } from "./helpers/fake-ynab.ts";
import { harness } from "./helpers/harness.ts";

describe("plans", () => {
  it("lists budgets with exact IDs and currency", async () => {
    const h = harness();
    expect((await h.query(getUser, {})).user.id).toBe(IDS.user);
    const result = await h.query(listBudgets, {});
    expect(result.budgets.map((b: { id: string }) => b.id)).toContain(IDS.plan);
    expect(result.default_budget_id).toBe(IDS.plan);
    const settings = await h.query(getBudgetSettings, { budget_id: IDS.planJpy });
    expect(JSON.stringify(settings)).toContain("JPY");
  });

  it("summarizes a budget and reads details by section", async () => {
    const h = harness();
    const summary = await h.query(getBudgetSummary, { budget_id: "default" });
    expect(JSON.stringify(summary)).toContain("Checking");
    const details = await h.query(getBudgetDetails, { budget_id: IDS.plan });
    expect(details).toBeDefined();
  });
});

describe("accounts", () => {
  it("lists open accounts and reads one", async () => {
    const h = harness();
    const result = await h.query(listAccounts, { budget_id: IDS.plan });
    expect(result.accounts.map((a: { id: string }) => a.id)).not.toContain(IDS.closed);
    const all = await h.query(listAccounts, { budget_id: IDS.plan, include_closed: true });
    expect(all.accounts.map((a: { id: string }) => a.id)).toContain(IDS.closed);
    const one = await h.query(getAccount, { budget_id: IDS.plan, account_id: IDS.visa });
    expect(one.account.balance).toBe("-450.00");
  });

  it("creates an account with an exact opening balance", async () => {
    const h = harness();
    const result = await h.mutate(createAccount, { budget_id: IDS.plan, name: "Wallet", type: "cash", balance: "40.00" });
    expect(result.account.balance_milliunits ?? result.account.balance).toBeDefined();
    expect(h.ynab.writes()[0]?.body).toEqual({ account: { name: "Wallet", type: "cash", balance: 40_000 } });
    await expect(h.mutate(createAccount, { budget_id: "last-used", name: "X", type: "cash", balance: "0" })).rejects.toThrow(/exact plan UUID/);
  });
});

describe("categories", () => {
  it("lists grouped categories and reads a month's amounts", async () => {
    const h = harness();
    const result = await h.query(listCategories, { budget_id: IDS.plan });
    expect(result.category_groups.length).toBeGreaterThan(2);
    const month = await h.query(getMonthCategory, { budget_id: IDS.plan, month: "current", category_id: IDS.dining });
    expect(month.category.balance).toBe("-50.00");
    const found = await h.query(searchCategories, { budget_id: IDS.plan, query: "groc" });
    expect(found.matches[0].id).toBe(IDS.groceries);
  });

  it("sets an absolute assigned amount, with an overspend warning", async () => {
    const h = harness();
    const result = await h.mutate(updateMonthCategory, { budget_id: IDS.plan, month: "2026-12-01", category_id: IDS.groceries, budgeted: "400.00" });
    expect(result.category.budgeted).toBe("400.00");
    expect(result.warnings.join(" ")).toMatch(/overspent/);
    await expect(h.mutate(updateMonthCategory, { budget_id: IDS.plan, month: "2026-12-01", category_id: IDS.groceries, budgeted: "400.00" })).rejects.toThrow(/nothing to change/);
    await expect(h.mutate(updateMonthCategory, { budget_id: IDS.plan, month: "current", category_id: IDS.groceries, budgeted: "1.00" })).rejects.toThrow(/current/);
    await expect(h.mutate(updateMonthCategory, { budget_id: IDS.plan, month: "2026-12-01", category_id: IDS.rta, budgeted: "1.00" })).rejects.toThrow(/internal/);
  });

  it("moves money between categories in two writes", async () => {
    const h = harness();
    const result = await h.mutate(moveCategoryBudget, { budget_id: IDS.plan, month: "2026-12-01", from_category_id: IDS.groceries, to_category_id: IDS.dining, amount: "50.00" });
    expect(result.verification.ok).toBe(true);
    expect(h.ynab.writes().map((w) => w.body)).toEqual([{ category: { budgeted: 550_000 } }, { category: { budgeted: 150_000 } }]);
  });

  it("refuses to overspend the source unless allowed, and refuses odd amounts", async () => {
    const h = harness();
    const input = { budget_id: IDS.plan, month: "2026-12-01", from_category_id: IDS.dining, to_category_id: IDS.groceries, amount: "10.00" };
    await expect(h.mutate(moveCategoryBudget, input)).rejects.toThrow(/overspend/);
    await expect(h.mutate(moveCategoryBudget, { ...input, allow_overspend: true })).resolves.toBeDefined();
    await expect(h.mutate(moveCategoryBudget, { ...input, amount: "-5.00" })).rejects.toThrow(/negative/);
    await expect(h.mutate(moveCategoryBudget, { ...input, amount: "0" })).rejects.toThrow(/zero/);
    await expect(h.mutate(moveCategoryBudget, { ...input, to_category_id: IDS.dining })).rejects.toThrow(/differ/);
  });

  it("reverses the first step when the second write fails", async () => {
    const h = harness();
    h.ynab.fail("PATCH", new RegExp(`/categories/${IDS.dining}$`), 400);
    await expect(
      h.mutate(moveCategoryBudget, { budget_id: IDS.plan, month: "2026-12-01", from_category_id: IDS.groceries, to_category_id: IDS.dining, amount: "50.00" }),
    ).rejects.toThrow(/put back.*Net effect: nothing moved/);
    expect(h.ynab.monthAmounts(h.ynab.plan(), "2026-12-01", IDS.groceries).budgeted).toBe(600_000);
    expect(h.ynab.writes()).toHaveLength(3);
  });

  it("journals a partial move when the reversal also fails", async () => {
    const h = harness();
    h.ynab.fail("PATCH", new RegExp(`/categories/${IDS.dining}$`), 400);
    // The first PATCH to groceries succeeds; the reversal (the second one) fails in transit.
    const originalFetch = h.ynab.fetch;
    let groceryPatches = 0;
    h.options.fetch = async (url, init) => {
      if (init.method === "PATCH" && url.endsWith(IDS.groceries) && ++groceryPatches === 2) throw new TypeError("connection reset");
      return originalFetch(url, init);
    };
    await expect(
      h.mutate(moveCategoryBudget, { budget_id: IDS.plan, month: "2026-12-01", from_category_id: IDS.groceries, to_category_id: IDS.dining, amount: "50.00" }),
    ).rejects.toThrow(/PARTIAL MOVE.*Undo journal entry/);
    expect(h.db.count("undo_journal", "summary LIKE 'PARTIAL move%' AND status = 'recorded'")).toBe(1);
  });

  it("creates and updates categories and groups", async () => {
    const h = harness();
    const group = await h.mutate(createCategoryGroup, { budget_id: IDS.plan, name: "Fun" });
    const created = await h.mutate(createCategory, { budget_id: IDS.plan, category_group_id: group.category_group.id, name: "Games", goal_target: "25.00" });
    expect(created.category.name).toBe("Games");
    expect(h.ynab.writes()[1]?.body).toMatchObject({ category: { name: "Games", goal_target: 25_000 } });
    const renamed = await h.mutate(updateCategory, { budget_id: IDS.plan, category_id: IDS.dining, name: "Eating out", note: "restaurants" });
    expect(renamed.undo_tool).toBe("undo_operation");
    const regroup = await h.mutate(updateCategoryGroup, { budget_id: IDS.plan, category_group_id: IDS.groupEveryday, name: "Daily" });
    expect(regroup.undo_tool).toBe("undo_operation");
    await expect(h.mutate(updateCategoryGroup, { budget_id: IDS.plan, category_group_id: IDS.groupInternal, name: "Mine" })).rejects.toThrow(/Internal/);
    await expect(h.mutate(createCategoryGroup, { budget_id: IDS.plan, name: "x".repeat(51) })).rejects.toThrow();
  });
});

describe("payees", () => {
  it("lists, searches and updates payees by exact ID", async () => {
    const h = harness();
    const list = await h.query(listPayees, { budget_id: IDS.plan });
    expect(list.total).toBeGreaterThan(5);
    const found = await h.query(searchPayees, { budget_id: IDS.plan, query: "grocer" });
    expect(found.matches[0].exact_name_match).toBe(true);
    const updated = await h.mutate(updatePayee, { budget_id: IDS.plan, payee_id: IDS.grocer, name: "Grocer Ltd", categorization: "fixed", default_category_id: IDS.groceries });
    expect(updated.verification.ok).toBe(true);
    await expect(h.mutate(updatePayee, { budget_id: IDS.plan, payee_id: IDS.tpSavings, name: "Nope" })).rejects.toThrow(/Transfer payees/);
    await expect(h.mutate(createPayee, { budget_id: IDS.plan, name: "Transfer : Fake" })).rejects.toThrow(/may not start/);
    const locations = await h.query(listPayeeLocations, { budget_id: IDS.plan });
    expect(locations.payee_locations).toHaveLength(1);
  });
});

describe("months", () => {
  it("lists months and reads one with its categories", async () => {
    const h = harness();
    const months = await h.query(listMonths, { budget_id: IDS.plan });
    expect(months.months).toHaveLength(3);
    const month = await h.query(getMonth, { budget_id: IDS.plan, month: "current" });
    expect(month.month.to_be_budgeted).toBe("250.00");
    const moves = await h.query(listMoneyMovements, { budget_id: IDS.plan });
    expect(moves.money_movements).toEqual([]);
  });
});
