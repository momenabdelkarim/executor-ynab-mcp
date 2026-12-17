/**
 * Read-only analytics computed from YNAB data with exact integer milliunit math. Split
 * transactions are counted line by line; transfers between on-budget accounts are not spending;
 * tracking (off-budget) accounts are left out of category reports. Each tool says what it counts.
 */
import { boolean, object } from "apps";
import { InputError } from "../core/errors.ts";
import { formatMilliunits, sumMilliunits } from "../core/money.ts";
import { addDays, boundedInt, daysBetween, exactId, isoDate, monthOf, readBudgetId, readMonth, todayUtc } from "../core/validate.ts";
import type { ReadServices } from "../services.ts";
import * as api from "../ynab/api.ts";
import { money } from "../ynab/format.ts";
import { occurrences } from "../ynab/scheduled.ts";
import type { Account, CategoryGroupWithCategories, Transaction } from "../ynab/types.ts";
import { defineQuery, type ToolGroup } from "./define.ts";
import { budgetIdRead, date, enumOf, ids, integer, month } from "./schemas.ts";

const MAX_RANGE_DAYS = 3 * 366;
const STARTING_BALANCE = "Starting Balance";

/** One categorized line: a whole transaction, or one split line. */
export interface Line {
  transaction_id: string;
  date: string;
  amount: number;
  account_id: string;
  category_id: string | null;
  payee_id: string | null;
  payee_name: string | null;
  transfer_account_id: string | null;
}

/** Expand transactions into lines, splitting split transactions into their lines. */
export function expandLines(transactions: readonly Transaction[]): Line[] {
  const lines: Line[] = [];
  for (const t of transactions) {
    if (t.deleted) continue;
    const subs = (t.subtransactions ?? []).filter((s) => !s.deleted);
    if (subs.length > 0) {
      for (const sub of subs) {
        lines.push({
          transaction_id: t.id,
          date: t.date,
          amount: sub.amount,
          account_id: t.account_id,
          category_id: sub.category_id ?? null,
          payee_id: sub.payee_id ?? t.payee_id ?? null,
          payee_name: sub.payee_name ?? t.payee_name ?? null,
          transfer_account_id: sub.transfer_account_id ?? null,
        });
      }
    } else {
      lines.push({
        transaction_id: t.id,
        date: t.date,
        amount: t.amount,
        account_id: t.account_id,
        category_id: t.category_id ?? null,
        payee_id: t.payee_id ?? null,
        payee_name: t.payee_name ?? null,
        transfer_account_id: t.transfer_account_id ?? null,
      });
    }
  }
  return lines;
}

export interface CategoryIndex {
  info: Map<string, { name: string; group_id: string; group_name: string }>;
  /** "Inflow: Ready to Assign" and any other internal inflow categories. */
  income: Set<string>;
  /** Credit card payment categories (their activity is payments, not spending). */
  creditCardPayment: Set<string>;
}

export function indexCategories(groups: readonly CategoryGroupWithCategories[], extraIncome: readonly string[] = []): CategoryIndex {
  const info = new Map<string, { name: string; group_id: string; group_name: string }>();
  const income = new Set<string>(extraIncome);
  const creditCardPayment = new Set<string>();
  for (const g of groups) {
    for (const c of g.categories) {
      info.set(c.id, { name: c.name, group_id: g.id, group_name: g.name });
      if ((g.internal || g.name === "Internal Master Category") && /^Inflow/i.test(c.name)) income.add(c.id);
      if (g.name === "Credit Card Payments") creditCardPayment.add(c.id);
    }
  }
  return { info, income, creditCardPayment };
}

export type LineKind = "income" | "spending" | "transfer" | "off_budget" | "starting_balance";

/** How a line counts in reports. */
export function classifyLine(line: Line, accounts: ReadonlyMap<string, Account>, categories: CategoryIndex): LineKind {
  const account = accounts.get(line.account_id);
  if (account && !account.on_budget) return "off_budget";
  if (line.payee_name === STARTING_BALANCE) return "starting_balance";
  if (line.transfer_account_id && !line.category_id) return "transfer";
  if (line.category_id && categories.income.has(line.category_id)) return "income";
  return "spending";
}

interface RangeInput {
  since_date?: string | undefined;
  until_date?: string | undefined;
}

function dateRange(input: RangeInput, now: number): { since: string; until: string } {
  const today = todayUtc(now);
  const since = input.since_date === undefined ? monthOf(today) : isoDate(input.since_date, "since_date");
  const until = input.until_date === undefined ? today : isoDate(input.until_date, "until_date");
  if (since > until) throw new InputError("since_date must be on or before until_date.");
  if (daysBetween(since, until) > MAX_RANGE_DAYS) throw new InputError(`The date range is limited to ${MAX_RANGE_DAYS} days.`);
  return { since, until };
}

async function loadReportData(s: ReadServices, budgetId: string, since: string, until: string, accountIds: readonly string[] | undefined, extraIncome: readonly string[]) {
  const [{ transactions }, { category_groups }, { accounts }, currency] = await Promise.all([
    api.listTransactions(s.ynab, budgetId, { kind: "plan" }, { since_date: since }),
    api.listCategories(s.ynab, budgetId),
    api.listAccounts(s.ynab, budgetId),
    s.currency(budgetId),
  ]);
  const accountMap = new Map(accounts.map((a) => [a.id, a] as const));
  const wanted = accountIds && accountIds.length > 0 ? new Set(accountIds) : undefined;
  const inRange = transactions.filter((t) => t.date >= since && t.date <= until && (!wanted || wanted.has(t.account_id)));
  return { lines: expandLines(inRange), categories: indexCategories(category_groups, extraIncome), accounts: accountMap, digits: currency.decimal_digits, iso: currency.iso_code };
}

const rangeFields = {
  since_date: date("Start date (default: first day of this month).").optional(),
  until_date: date("End date, inclusive (default: today).").optional(),
  account_ids: ids("Only these exact account UUIDs.", 50).optional(),
  income_category_ids: ids("Extra category UUIDs to treat as income (Inflow: Ready to Assign is always income).", 50).optional(),
};

function optionalIds(kind: "account" | "category", values: readonly string[] | undefined, field: string): string[] {
  return (values ?? []).map((value, index) => exactId(kind, value, `${field}[${index}]`));
}

export const spendingByCategory = defineQuery({
  name: "spending_by_category",
  title: "Spending by category",
  description:
    "Spending per category (or category group) over a date range, split-aware. Outflows count as spending, refunds reduce it. Excludes income, transfers between on-budget accounts, starting balances and tracking accounts.",
  input: object({
    budget_id: budgetIdRead(),
    ...rangeFields,
    group_by: enumOf(["category", "category_group"] as const, "Group rows by category (default) or category group.").optional(),
    top: integer("Rows to return (default 50, max 200).").optional(),
  }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const { since, until } = dateRange(input, s.now());
    const top = boundedInt(input.top, "top", 1, 200, 50);
    const data = await loadReportData(s, budgetId, since, until, optionalIds("account", input.account_ids, "account_ids"), optionalIds("category", input.income_category_ids, "income_category_ids"));
    const byGroup = input.group_by === "category_group";
    const rows = new Map<string, { id: string | null; name: string; group_name: string | null; outflow: number[]; inflow: number[]; count: number }>();
    for (const line of data.lines) {
      if (classifyLine(line, data.accounts, data.categories) !== "spending") continue;
      const info = line.category_id ? data.categories.info.get(line.category_id) : undefined;
      const key = byGroup ? (info?.group_id ?? "uncategorized") : (line.category_id ?? "uncategorized");
      const row = rows.get(key) ?? {
        id: byGroup ? (info?.group_id ?? null) : line.category_id,
        name: byGroup ? (info?.group_name ?? "Uncategorized") : (info?.name ?? "Uncategorized"),
        group_name: byGroup ? null : (info?.group_name ?? null),
        outflow: [],
        inflow: [],
        count: 0,
      };
      (line.amount < 0 ? row.outflow : row.inflow).push(line.amount);
      row.count += 1;
      rows.set(key, row);
    }
    const result = [...rows.values()]
      .map((r) => {
        const net = -sumMilliunits([...r.outflow, ...r.inflow]);
        return { id: r.id, name: r.name, group_name: r.group_name, net, outflow: -sumMilliunits(r.outflow), refunds: sumMilliunits(r.inflow), count: r.count };
      })
      .sort((a, b) => b.net - a.net);
    const total = sumMilliunits(result.map((r) => r.net));
    return {
      since_date: since,
      until_date: until,
      currency: data.iso,
      ...money("total_spending", total, data.digits),
      rows: result.slice(0, top).map((r) => ({
        [byGroup ? "category_group_id" : "category_id"]: r.id,
        name: r.name,
        ...(byGroup ? {} : { category_group_name: r.group_name }),
        ...money("spending", r.net, data.digits),
        ...money("outflows", r.outflow, data.digits),
        ...money("refunds", r.refunds, data.digits),
        transactions: r.count,
        share_percent: total > 0 ? Math.round((r.net / total) * 1000) / 10 : null,
      })),
      total_rows: result.length,
    };
  },
});

export const spendingByPayee = defineQuery({
  name: "spending_by_payee",
  title: "Spending by payee",
  description: "Spending per payee over a date range, split-aware, with the same exclusions as spending_by_category. Shows where money goes by merchant.",
  input: object({ budget_id: budgetIdRead(), ...rangeFields, top: integer("Rows to return (default 50, max 200).").optional() }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const { since, until } = dateRange(input, s.now());
    const top = boundedInt(input.top, "top", 1, 200, 50);
    const data = await loadReportData(s, budgetId, since, until, optionalIds("account", input.account_ids, "account_ids"), optionalIds("category", input.income_category_ids, "income_category_ids"));
    const rows = new Map<string, { payee_id: string | null; payee_name: string; amounts: number[]; last_date: string }>();
    for (const line of data.lines) {
      if (classifyLine(line, data.accounts, data.categories) !== "spending") continue;
      const key = line.payee_id ?? `name:${line.payee_name ?? "(none)"}`;
      const row = rows.get(key) ?? { payee_id: line.payee_id, payee_name: line.payee_name ?? "(no payee)", amounts: [], last_date: line.date };
      row.amounts.push(line.amount);
      if (line.date > row.last_date) row.last_date = line.date;
      rows.set(key, row);
    }
    const result = [...rows.values()].map((r) => ({ ...r, net: -sumMilliunits(r.amounts) })).sort((a, b) => b.net - a.net);
    const total = sumMilliunits(result.map((r) => r.net));
    return {
      since_date: since,
      until_date: until,
      currency: data.iso,
      ...money("total_spending", total, data.digits),
      rows: result.slice(0, top).map((r) => ({
        payee_id: r.payee_id,
        payee_name: r.payee_name,
        ...money("spending", r.net, data.digits),
        transactions: r.amounts.length,
        ...money("average", r.amounts.length ? Math.round(r.net / r.amounts.length) : 0, data.digits),
        last_date: r.last_date,
      })),
      total_rows: result.length,
    };
  },
});

export const incomeVsExpense = defineQuery({
  name: "income_vs_expense",
  title: "Income vs expense by month",
  description:
    "Monthly income (money categorized to Inflow: Ready to Assign) against expenses (all other categorized activity, net of refunds), with net and savings rate, from YNAB's month summaries. The current month is partial.",
  input: object({
    budget_id: budgetIdRead(),
    from_month: month("First month (default: five months before to_month).").optional(),
    to_month: month('Last month (default: "current").').optional(),
  }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const current = monthOf(todayUtc(s.now()));
    const toMonth = input.to_month === undefined || input.to_month === "current" ? current : readMonth(input.to_month, "to_month");
    const [y, m] = toMonth.split("-").map(Number) as [number, number];
    const defaultFrom = new Date(Date.UTC(y, m - 1 - 5, 1)).toISOString().slice(0, 10);
    const fromMonth = input.from_month === undefined ? defaultFrom : readMonth(input.from_month, "from_month");
    if (fromMonth > toMonth) throw new InputError("from_month must be on or before to_month.");
    const [{ months }, currency] = await Promise.all([api.listMonths(s.ynab, budgetId), s.currency(budgetId)]);
    const digits = currency.decimal_digits;
    const rows = months.filter((mo) => !mo.deleted && mo.month >= fromMonth && mo.month <= toMonth).sort((a, b) => a.month.localeCompare(b.month));
    if (rows.length > 60) throw new InputError("At most 60 months per report.");
    const out = rows.map((mo) => {
      const expense = -mo.activity;
      const net = mo.income + mo.activity;
      return {
        month: mo.month,
        partial: mo.month === current,
        ...money("income", mo.income, digits),
        ...money("expense", expense, digits),
        ...money("net", net, digits),
        savings_rate_percent: mo.income > 0 ? Math.round((net / mo.income) * 1000) / 10 : null,
      };
    });
    const income = sumMilliunits(rows.map((mo) => mo.income));
    const activity = sumMilliunits(rows.map((mo) => mo.activity));
    const full = rows.filter((mo) => mo.month !== current);
    return {
      from_month: fromMonth,
      to_month: toMonth,
      currency: currency.iso_code,
      months: out,
      totals: { ...money("income", income, digits), ...money("expense", -activity, digits), ...money("net", income + activity, digits) },
      averages_excluding_current_month:
        full.length === 0
          ? null
          : {
              months: full.length,
              ...money("income", Math.round(sumMilliunits(full.map((mo) => mo.income)) / full.length), digits),
              ...money("expense", Math.round(-sumMilliunits(full.map((mo) => mo.activity)) / full.length), digits),
            },
    };
  },
});

const LIABILITY_TYPES = new Set(["creditCard", "lineOfCredit", "otherLiability", "mortgage", "autoLoan", "studentLoan", "personalLoan", "medicalDebt", "otherDebt"]);

export const netWorth = defineQuery({
  name: "net_worth",
  title: "Net worth and balances",
  description:
    "Net worth from all open accounts: assets, liabilities, on-budget vs tracking, and per account type. With months_back, also the net worth at each of the last N month ends (rebuilt from transactions).",
  input: object({
    budget_id: budgetIdRead(),
    include_closed: boolean({ description: "Include closed accounts (normally zero balance)." }).optional(),
    months_back: integer("Also show net worth at the end of each of the last N months (0-24, default 0).").optional(),
  }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const monthsBack = boundedInt(input.months_back, "months_back", 0, 24, 0);
    const [{ accounts }, currency] = await Promise.all([api.listAccounts(s.ynab, budgetId), s.currency(budgetId)]);
    const digits = currency.decimal_digits;
    const live = accounts.filter((a) => !a.deleted && (input.include_closed || !a.closed));
    const assets = live.filter((a) => a.balance > 0 || (!LIABILITY_TYPES.has(a.type) && a.balance >= 0));
    const liabilities = live.filter((a) => !assets.includes(a));
    const total = sumMilliunits(live.map((a) => a.balance));
    const byType = new Map<string, number[]>();
    for (const a of live) byType.set(a.type, [...(byType.get(a.type) ?? []), a.balance]);
    let history: Array<Record<string, unknown>> | undefined;
    if (monthsBack > 0) {
      const today = todayUtc(s.now());
      const [y, m] = today.split("-").map(Number) as [number, number];
      const ends = Array.from({ length: monthsBack }, (_, i) => new Date(Date.UTC(y, m - 1 - i, 0)).toISOString().slice(0, 10));
      const earliest = ends[ends.length - 1] as string;
      const { transactions } = await api.listTransactions(s.ynab, budgetId, { kind: "plan" }, { since_date: addDays(earliest, 1) });
      const liveIds = new Set(live.map((a) => a.id));
      const relevant = transactions.filter((t) => !t.deleted && liveIds.has(t.account_id));
      history = ends.map((end) => {
        const after = sumMilliunits(relevant.filter((t) => t.date > end).map((t) => t.amount));
        return { month_end: end, ...money("net_worth", total - after, digits) };
      });
    }
    return {
      currency: currency.iso_code,
      ...money("net_worth", total, digits),
      ...money("assets", sumMilliunits(assets.map((a) => a.balance)), digits),
      ...money("liabilities", sumMilliunits(liabilities.map((a) => a.balance)), digits),
      ...money("on_budget", sumMilliunits(live.filter((a) => a.on_budget).map((a) => a.balance)), digits),
      ...money("tracking", sumMilliunits(live.filter((a) => !a.on_budget).map((a) => a.balance)), digits),
      by_type: [...byType.entries()].map(([type, balances]) => ({ type, accounts: balances.length, ...money("balance", sumMilliunits(balances), digits) })),
      accounts: live
        .sort((a, b) => b.balance - a.balance)
        .map((a) => ({ id: a.id, name: a.name, type: a.type, on_budget: a.on_budget, closed: a.closed, ...money("balance", a.balance, digits) })),
      ...(history ? { history } : {}),
    };
  },
});

export const categoryPacing = defineQuery({
  name: "category_pacing",
  title: "Category pacing and overspending alerts",
  description:
    "For a month, each category's spending against its assigned amount and how far through the month it is: overspent (negative available), ahead of pace, or on track. Credit card payment and internal categories are left out.",
  input: object({
    budget_id: budgetIdRead(),
    month: month('Month (default "current").').optional(),
    tolerance_percent: integer("How far ahead of an even pace counts as ahead (default 10).").optional(),
    include_on_track: boolean({ description: "Also list on-track categories (default: only alerts)." }).optional(),
  }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const monthValue = input.month === undefined ? "current" : readMonth(input.month);
    const tolerance = boundedInt(input.tolerance_percent, "tolerance_percent", 0, 100, 10);
    const [detail, { category_groups }, currency] = await Promise.all([api.getMonth(s.ynab, budgetId, monthValue), api.listCategories(s.ynab, budgetId), s.currency(budgetId)]);
    const digits = currency.decimal_digits;
    const index = indexCategories(category_groups);
    const today = todayUtc(s.now());
    const start = detail.month;
    const [y, m] = start.split("-").map(Number) as [number, number];
    const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const elapsedDays = today < start ? 0 : monthOf(today) > start ? days : Number(today.slice(8, 10));
    const elapsed = elapsedDays / days;
    const rows = detail.categories
      .filter((c) => !c.deleted && !c.hidden && !c.internal && !index.creditCardPayment.has(c.id) && !index.income.has(c.id))
      .filter((c) => (index.info.get(c.id)?.group_name ?? c.category_group_name) !== "Internal Master Category")
      .map((c) => {
        const spent = -c.activity;
        const available = c.balance;
        const funds = c.balance - c.activity; // carried over plus assigned this month
        const expected = Math.round(Math.max(funds, 0) * elapsed);
        let status: "overspent" | "ahead_of_pace" | "on_track" | "no_spending";
        if (available < 0) status = "overspent";
        else if (spent <= 0) status = "no_spending";
        else if (funds > 0 && spent > expected + Math.round((funds * tolerance) / 100)) status = "ahead_of_pace";
        else if (funds <= 0 && spent > 0) status = "ahead_of_pace";
        else status = "on_track";
        return {
          category_id: c.id,
          name: c.name,
          category_group_name: index.info.get(c.id)?.group_name ?? c.category_group_name ?? null,
          status,
          ...money("assigned", c.budgeted, digits),
          ...money("available_at_start", funds, digits),
          ...money("spent", spent, digits),
          ...money("available", available, digits),
          ...money("expected_spent_by_now", expected, digits),
          spent_percent: funds > 0 ? Math.round((spent / funds) * 1000) / 10 : null,
          goal_under_funded: c.goal_under_funded == null ? null : formatMilliunits(c.goal_under_funded, digits),
        };
      });
    const order = { overspent: 0, ahead_of_pace: 1, on_track: 2, no_spending: 3 } as const;
    const alerts = rows.filter((r) => r.status === "overspent" || r.status === "ahead_of_pace");
    const overspent = detail.categories.filter((c) => !c.deleted && c.balance < 0 && !index.creditCardPayment.has(c.id));
    return {
      month: detail.month,
      currency: currency.iso_code,
      month_elapsed_percent: Math.round(elapsed * 1000) / 10,
      overspent_count: overspent.length,
      ...money("overspent_total", -sumMilliunits(overspent.map((c) => c.balance)), digits),
      ahead_of_pace_count: rows.filter((r) => r.status === "ahead_of_pace").length,
      categories: (input.include_on_track ? rows : alerts).sort((a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name)),
    };
  },
});

export const budgetHealth = defineQuery({
  name: "budget_health",
  title: "Budget health check",
  description:
    "One-call health check: Ready to Assign (or overassigned), age of money, overspent categories, underfunded goals, uncategorized and unapproved transactions, accounts with import errors, and accounts not reconciled in 30+ days, with suggested next steps.",
  input: object({ budget_id: budgetIdRead(), month: month('Month (default "current").').optional() }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const monthValue = input.month === undefined ? "current" : readMonth(input.month);
    const [detail, { accounts }, uncategorized, unapproved, currency] = await Promise.all([
      api.getMonth(s.ynab, budgetId, monthValue),
      api.listAccounts(s.ynab, budgetId),
      api.listTransactions(s.ynab, budgetId, { kind: "plan" }, { type: "uncategorized" }),
      api.listTransactions(s.ynab, budgetId, { kind: "plan" }, { type: "unapproved" }),
      s.currency(budgetId),
    ]);
    const digits = currency.decimal_digits;
    const today = todayUtc(s.now());
    const live = detail.categories.filter((c) => !c.deleted && !c.hidden);
    const overspent = live.filter((c) => c.balance < 0);
    const underfunded = live.filter((c) => (c.goal_under_funded ?? 0) > 0);
    const openAccounts = accounts.filter((a) => !a.deleted && !a.closed);
    const importErrors = openAccounts.filter((a) => a.direct_import_in_error);
    const stale = openAccounts.filter((a) => a.on_budget && (!a.last_reconciled_at || daysBetween(a.last_reconciled_at.slice(0, 10), today) > 30));
    const uncategorizedLive = uncategorized.transactions.filter((t) => !t.deleted && !t.transfer_account_id);
    const unapprovedLive = unapproved.transactions.filter((t) => !t.deleted);
    const issues: Array<{ severity: "high" | "medium" | "low"; issue: string; next_step: string }> = [];
    if (detail.to_be_budgeted < 0) issues.push({ severity: "high", issue: `Overassigned by ${formatMilliunits(-detail.to_be_budgeted, digits)}.`, next_step: "Reduce assignments (move_category_budget or update_month_category)." });
    else if (detail.to_be_budgeted > 0) issues.push({ severity: "low", issue: `${formatMilliunits(detail.to_be_budgeted, digits)} is ready to assign.`, next_step: "Assign it to categories." });
    if (overspent.length > 0) issues.push({ severity: "high", issue: `${overspent.length} overspent categories.`, next_step: "Cover them with move_category_budget from categories with money available." });
    if (uncategorizedLive.length > 0) issues.push({ severity: "medium", issue: `${uncategorizedLive.length} uncategorized transactions.`, next_step: 'list_transactions with type "uncategorized", then update_transactions.' });
    if (unapprovedLive.length > 0) issues.push({ severity: "medium", issue: `${unapprovedLive.length} unapproved transactions.`, next_step: 'list_transactions with type "unapproved", review, then update_transactions with approved: true.' });
    if (importErrors.length > 0) issues.push({ severity: "medium", issue: `${importErrors.length} accounts have bank import errors.`, next_step: "Reconnect them in YNAB." });
    if (stale.length > 0) issues.push({ severity: "low", issue: `${stale.length} on-budget accounts not reconciled in 30+ days.`, next_step: "Use get_reconciliation_status with a statement balance." });
    if (underfunded.length > 0) issues.push({ severity: "low", issue: `${underfunded.length} categories are behind on their targets.`, next_step: "See category_pacing or list_categories goal fields." });
    return {
      month: detail.month,
      currency: currency.iso_code,
      ...money("ready_to_assign", detail.to_be_budgeted, digits),
      age_of_money: detail.age_of_money ?? null,
      ...money("income", detail.income, digits),
      ...money("assigned", detail.budgeted, digits),
      ...money("activity", detail.activity, digits),
      overspent: overspent.map((c) => ({ category_id: c.id, name: c.name, ...money("available", c.balance, digits) })),
      ...money("underfunded_total", sumMilliunits(underfunded.map((c) => c.goal_under_funded ?? 0)), digits),
      underfunded_count: underfunded.length,
      uncategorized_count: uncategorizedLive.length,
      unapproved_count: unapprovedLive.length,
      accounts_with_import_errors: importErrors.map((a) => ({ id: a.id, name: a.name })),
      accounts_needing_reconciliation: stale.map((a) => ({ id: a.id, name: a.name, last_reconciled_at: a.last_reconciled_at ?? null })),
      status: issues.some((i) => i.severity === "high") ? "needs_attention" : issues.some((i) => i.severity === "medium") ? "fair" : "healthy",
      issues,
    };
  },
});

export const cashFlowForecast = defineQuery({
  name: "cash_flow_forecast",
  title: "Upcoming cash flow forecast",
  description:
    "Project balances forward from scheduled transactions: every occurrence in the horizon (recurring ones expanded), running balance, lowest point and end balance. Defaults to open on-budget accounts; transfers between included accounts net out. Twice-a-month dates are approximate.",
  input: object({
    budget_id: budgetIdRead(),
    horizon_days: integer("Days ahead (default 30, max 366).").optional(),
    account_ids: ids("Only these exact account UUIDs (default: all open on-budget accounts).", 50).optional(),
    max_events: integer("Events to list (default 100, max 500).").optional(),
  }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const horizon = boundedInt(input.horizon_days, "horizon_days", 1, 366, 30);
    const maxEvents = boundedInt(input.max_events, "max_events", 1, 500, 100);
    const chosen = optionalIds("account", input.account_ids, "account_ids");
    const [{ accounts }, { scheduled_transactions }, currency] = await Promise.all([api.listAccounts(s.ynab, budgetId), api.listScheduled(s.ynab, budgetId), s.currency(budgetId)]);
    const digits = currency.decimal_digits;
    const selected = chosen.length > 0 ? accounts.filter((a) => chosen.includes(a.id) && !a.deleted) : accounts.filter((a) => !a.deleted && !a.closed && a.on_budget);
    if (chosen.length > 0 && selected.length !== chosen.length) throw new InputError("One or more account_ids are not accounts in this plan.");
    const ids = new Set(selected.map((a) => a.id));
    const names = new Map(accounts.map((a) => [a.id, a.name] as const));
    const today = todayUtc(s.now());
    const until = addDays(today, horizon);
    const events: Array<{ date: string; amount: number; account_id: string; scheduled_transaction_id: string; payee_name: string | null; approximate: boolean; transfer: boolean }> = [];
    for (const st of scheduled_transactions) {
      if (st.deleted) continue;
      const fromSelected = ids.has(st.account_id);
      const toSelected = st.transfer_account_id ? ids.has(st.transfer_account_id) : false;
      if (!fromSelected && !toSelected) continue;
      for (const occ of occurrences(st, until)) {
        if (occ.date < today) continue;
        if (fromSelected) events.push({ date: occ.date, amount: st.amount, account_id: st.account_id, scheduled_transaction_id: st.id, payee_name: st.payee_name ?? null, approximate: occ.approximate, transfer: !!st.transfer_account_id });
        if (toSelected && st.transfer_account_id) {
          events.push({ date: occ.date, amount: -st.amount, account_id: st.transfer_account_id, scheduled_transaction_id: st.id, payee_name: `Transfer : ${names.get(st.account_id) ?? st.account_id}`, approximate: occ.approximate, transfer: true });
        }
      }
    }
    events.sort((a, b) => a.date.localeCompare(b.date) || a.amount - b.amount);
    const start = sumMilliunits(selected.map((a) => a.balance));
    let running = start;
    let lowest = { balance: start, date: today };
    const timeline = events.map((e) => {
      running += e.amount;
      if (running < lowest.balance) lowest = { balance: running, date: e.date };
      return { ...e, running };
    });
    const perAccount = selected.map((a) => {
      let bal = a.balance;
      let low = { balance: bal, date: today };
      for (const e of events) {
        if (e.account_id !== a.id) continue;
        bal += e.amount;
        if (bal < low.balance) low = { balance: bal, date: e.date };
      }
      return { account_id: a.id, name: a.name, ...money("start_balance", a.balance, digits), ...money("end_balance", bal, digits), ...money("lowest_balance", low.balance, digits), lowest_date: low.date, goes_negative: low.balance < 0 };
    });
    return {
      from_date: today,
      until_date: until,
      currency: currency.iso_code,
      accounts: perAccount,
      ...money("start_balance", start, digits),
      ...money("end_balance", running, digits),
      ...money("lowest_balance", lowest.balance, digits),
      lowest_date: lowest.date,
      ...money("scheduled_inflows", sumMilliunits(events.filter((e) => e.amount > 0).map((e) => e.amount)), digits),
      ...money("scheduled_outflows", sumMilliunits(events.filter((e) => e.amount < 0).map((e) => e.amount)), digits),
      event_count: events.length,
      events: timeline.slice(0, maxEvents).map((e) => ({
        date: e.date,
        account_id: e.account_id,
        account_name: names.get(e.account_id) ?? null,
        payee_name: e.payee_name,
        scheduled_transaction_id: e.scheduled_transaction_id,
        ...money("amount", e.amount, digits),
        ...money("running_balance", e.running, digits),
        transfer: e.transfer,
        ...(e.approximate ? { approximate_date: true } : {}),
      })),
      note: "Only scheduled transactions are projected; income or spending that is not scheduled in YNAB is not included.",
    };
  },
});

export const detectRecurringCharges = defineQuery({
  name: "detect_recurring_charges",
  title: "Detect recurring charges",
  description:
    "Find likely subscriptions and bills: payees charged at a regular interval (weekly, monthly, yearly...) with similar amounts over the last N months, the next expected date, and whether a scheduled transaction already covers each.",
  input: object({
    budget_id: budgetIdRead(),
    months: integer("Months of history to scan (default 6, max 24).").optional(),
    min_occurrences: integer("Minimum charges to count as recurring (default 3).").optional(),
  }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const monthsBack = boundedInt(input.months, "months", 2, 24, 6);
    const minCount = boundedInt(input.min_occurrences, "min_occurrences", 2, 50, 3);
    const today = todayUtc(s.now());
    const since = addDays(today, -Math.round(monthsBack * 30.5));
    const [{ transactions }, { scheduled_transactions }, { accounts }, currency] = await Promise.all([
      api.listTransactions(s.ynab, budgetId, { kind: "plan" }, { since_date: since }),
      api.listScheduled(s.ynab, budgetId),
      api.listAccounts(s.ynab, budgetId),
      s.currency(budgetId),
    ]);
    const digits = currency.decimal_digits;
    const onBudget = new Set(accounts.filter((a) => a.on_budget).map((a) => a.id));
    const byPayee = new Map<string, Transaction[]>();
    for (const t of transactions) {
      if (t.deleted || t.amount >= 0 || t.transfer_account_id || !t.payee_id || !onBudget.has(t.account_id)) continue;
      byPayee.set(t.payee_id, [...(byPayee.get(t.payee_id) ?? []), t]);
    }
    const scheduledPayees = new Set(scheduled_transactions.filter((st) => !st.deleted && st.payee_id).map((st) => st.payee_id as string));
    const cadences: Array<{ name: string; min: number; max: number; days: number }> = [
      { name: "weekly", min: 6, max: 8, days: 7 },
      { name: "every other week", min: 13, max: 15, days: 14 },
      { name: "monthly", min: 27, max: 33, days: 30 },
      { name: "quarterly", min: 85, max: 97, days: 91 },
      { name: "yearly", min: 355, max: 375, days: 365 },
    ];
    const found = [];
    for (const [payeeId, rows] of byPayee) {
      if (rows.length < minCount) continue;
      const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
      const gaps = sorted.slice(1).map((t, i) => daysBetween((sorted[i] as Transaction).date, t.date));
      const median = [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)] as number;
      const cadence = cadences.find((c) => median >= c.min && median <= c.max);
      if (!cadence) continue;
      const regular = gaps.filter((g) => g >= cadence.min && g <= cadence.max).length / gaps.length;
      if (regular < 0.6) continue;
      const amounts = sorted.map((t) => -t.amount).sort((a, b) => a - b);
      const typical = amounts[Math.floor(amounts.length / 2)] as number;
      const stable = amounts.every((a) => Math.abs(a - typical) <= Math.max(typical * 0.2, 1000));
      const last = sorted[sorted.length - 1] as Transaction;
      found.push({
        payee_id: payeeId,
        payee_name: last.payee_name ?? null,
        cadence: cadence.name,
        occurrences: sorted.length,
        ...money("typical_amount", typical, digits),
        amount_varies: !stable,
        ...money("estimated_monthly_cost", Math.round((typical * 30) / cadence.days), digits),
        last_date: last.date,
        next_expected_date: addDays(last.date, cadence.days),
        category_name: last.category_name ?? null,
        has_scheduled_transaction: scheduledPayees.has(payeeId),
        _monthly: Math.round((typical * 30) / cadence.days),
      });
    }
    found.sort((a, b) => b._monthly - a._monthly);
    return {
      since_date: since,
      currency: currency.iso_code,
      ...money("estimated_monthly_total", sumMilliunits(found.map((f) => f._monthly)), digits),
      recurring: found.map(({ _monthly, ...rest }) => rest),
      note: "Heuristic: regular intervals and similar amounts from the same payee. Check before acting.",
    };
  },
});

export const analyticsGroup: ToolGroup = {
  key: "analytics",
  title: "Analytics",
  description: "Read-only reports: spending, income vs expense, net worth, pacing, budget health, cash flow forecast and recurring charges.",
  tools: [spendingByCategory, spendingByPayee, incomeVsExpense, netWorth, categoryPacing, budgetHealth, cashFlowForecast, detectRecurringCharges],
};
