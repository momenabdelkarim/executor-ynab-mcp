/** Transaction read tools: list with rich filters, text/amount search, and get by ID. */
import { boolean, object, string } from "apps";
import { LIMITS } from "../config.ts";
import { InputError } from "../core/errors.ts";
import { toMilliunits } from "../core/money.ts";
import {
  CLEARED_STATUSES,
  FLAG_COLORS,
  boundedInt,
  exactId,
  isoDate,
  oneOf,
  readBudgetId,
  readMonth,
  readTransactionId,
  serverKnowledge,
} from "../core/validate.ts";
import * as api from "../ynab/api.ts";
import { YnabApiError } from "../core/errors.ts";
import { formatScheduled, formatTransaction, page } from "../ynab/format.ts";
import type { Transaction } from "../ynab/types.ts";
import { defineQuery, type ToolGroup } from "./define.ts";
import { amount, budgetIdRead, date, enumOf, id, lastKnowledge, limit, month, offset } from "./schemas.ts";
import type { ReadServices } from "../services.ts";

const SORTS = ["date_desc", "date_asc", "amount_asc", "amount_desc"] as const;
const DIRECTIONS = ["inflow", "outflow"] as const;

export interface TransactionFilters {
  min_amount?: number;
  max_amount?: number;
  direction?: (typeof DIRECTIONS)[number];
  cleared?: (typeof CLEARED_STATUSES)[number];
  approved?: boolean;
  flag_color?: string;
  memo_contains?: string;
  text?: string;
  until_date?: string;
  include_deleted?: boolean;
}

function haystack(t: Transaction): string {
  const parts = [t.payee_name, t.memo, t.category_name, t.account_name, t.import_payee_name, t.import_payee_name_original];
  for (const sub of t.subtransactions ?? []) parts.push(sub.payee_name, sub.memo, sub.category_name);
  return parts.filter(Boolean).join("\n").toLowerCase();
}

/** Apply client-side filters YNAB's API does not offer. */
export function filterTransactions(rows: readonly Transaction[], f: TransactionFilters): Transaction[] {
  const memoNeedle = f.memo_contains?.toLowerCase();
  const textNeedle = f.text?.toLowerCase();
  return rows.filter((t) => {
    if (t.deleted && !f.include_deleted) return false;
    if (f.until_date && t.date > f.until_date) return false;
    if (f.min_amount !== undefined && t.amount < f.min_amount) return false;
    if (f.max_amount !== undefined && t.amount > f.max_amount) return false;
    if (f.direction === "inflow" && t.amount <= 0) return false;
    if (f.direction === "outflow" && t.amount >= 0) return false;
    if (f.cleared && t.cleared !== f.cleared) return false;
    if (f.approved !== undefined && t.approved !== f.approved) return false;
    if (f.flag_color !== undefined) {
      const flag = t.flag_color || "none";
      if (flag !== f.flag_color) return false;
    }
    if (memoNeedle && !(t.memo ?? "").toLowerCase().includes(memoNeedle)) return false;
    if (textNeedle && !haystack(t).includes(textNeedle)) return false;
    return true;
  });
}

export function sortTransactions(rows: Transaction[], sort: (typeof SORTS)[number]): Transaction[] {
  const byDate = (a: Transaction, b: Transaction) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id.localeCompare(b.id));
  switch (sort) {
    case "date_asc":
      return rows.sort(byDate);
    case "date_desc":
      return rows.sort((a, b) => byDate(b, a));
    case "amount_asc":
      return rows.sort((a, b) => a.amount - b.amount || byDate(b, a));
    case "amount_desc":
      return rows.sort((a, b) => b.amount - a.amount || byDate(b, a));
  }
}

export const listTransactions = defineQuery({
  name: "list_transactions",
  title: "List and filter transactions",
  description:
    "Transactions with exact IDs, newest first, with splits. Scope to at most one of account_id, category_id, payee_id or month. YNAB filters: since_date (YNAB's default is one year ago), until_date, type (unapproved/uncategorized), last_knowledge_of_server (delta). Extra filters: min_amount/max_amount (signed), direction, cleared, approved, flag_color ('none' for unflagged), memo_contains, text (payee, memo, category, account, bank text). Paged with limit/offset.",
  input: object({
    budget_id: budgetIdRead(),
    account_id: id("Only this exact account.").optional(),
    category_id: id("Only this exact category (split lines appear as subtransaction rows).").optional(),
    payee_id: id("Only this exact payee.").optional(),
    month: month('Only this plan month, or "current".').optional(),
    since_date: date("On or after this date.").optional(),
    until_date: date("On or before this date.").optional(),
    type: enumOf(["unapproved", "uncategorized"] as const, "Only unapproved or only uncategorized transactions.").optional(),
    last_knowledge_of_server: lastKnowledge().optional(),
    min_amount: amount("Smallest signed amount (outflows are negative).").optional(),
    max_amount: amount("Largest signed amount.").optional(),
    direction: enumOf(DIRECTIONS, "Only inflows or only outflows.").optional(),
    cleared: enumOf(CLEARED_STATUSES, "Only this cleared status.").optional(),
    approved: boolean({ description: "Only approved (true) or unapproved (false)." }).optional(),
    flag_color: enumOf([...FLAG_COLORS, "none"] as const, "Only this flag color, or 'none' for unflagged.").optional(),
    memo_contains: string({ description: "Memo contains this text (case-insensitive)." }).optional(),
    text: string({ description: "Payee, memo, category, account or bank text contains this (case-insensitive)." }).optional(),
    include_deleted: boolean({ description: "Include deleted rows (delta responses)." }).optional(),
    sort: enumOf(SORTS, "Sort order (default date_desc).").optional(),
    limit: limit().optional(),
    offset: offset().optional(),
  }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const scopes = [input.account_id, input.category_id, input.payee_id, input.month].filter((v) => v !== undefined);
    if (scopes.length > 1) throw new InputError("Use at most one of account_id, category_id, payee_id or month.");
    const scope: api.TransactionScope =
      input.account_id !== undefined
        ? { kind: "account", id: exactId("account", input.account_id) }
        : input.category_id !== undefined
          ? { kind: "category", id: exactId("category", input.category_id) }
          : input.payee_id !== undefined
            ? { kind: "payee", id: exactId("payee", input.payee_id) }
            : input.month !== undefined
              ? { kind: "month", month: readMonth(input.month) }
              : { kind: "plan" };
    const since = input.since_date === undefined ? undefined : isoDate(input.since_date, "since_date");
    const until = input.until_date === undefined ? undefined : isoDate(input.until_date, "until_date");
    if (since && until && since > until) throw new InputError("since_date must not be after until_date.");
    const knowledge = serverKnowledge(input.last_knowledge_of_server);
    const rows = boundedInt(input.limit, "limit", 1, LIMITS.maxRows, LIMITS.defaultRows);
    const skip = boundedInt(input.offset, "offset", 0, 1_000_000, 0);
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const filters: TransactionFilters = {
      ...(input.min_amount !== undefined ? { min_amount: toMilliunits(input.min_amount, digits, { field: "min_amount" }) } : {}),
      ...(input.max_amount !== undefined ? { max_amount: toMilliunits(input.max_amount, digits, { field: "max_amount" }) } : {}),
      ...(input.direction ? { direction: oneOf(DIRECTIONS, input.direction, "direction") } : {}),
      ...(input.cleared ? { cleared: oneOf(CLEARED_STATUSES, input.cleared, "cleared") } : {}),
      ...(input.approved !== undefined ? { approved: input.approved } : {}),
      ...(input.flag_color ? { flag_color: oneOf([...FLAG_COLORS, "none"] as const, input.flag_color, "flag_color") } : {}),
      ...(input.memo_contains ? { memo_contains: input.memo_contains } : {}),
      ...(input.text ? { text: input.text } : {}),
      ...(until ? { until_date: until } : {}),
      ...(input.include_deleted || knowledge !== undefined ? { include_deleted: true } : {}),
    };
    const { transactions, server_knowledge } = await api.listTransactions(s.ynab, budgetId, scope, {
      ...(since ? { since_date: since } : {}),
      ...(until ? { until_date: until } : {}),
      ...(input.type ? { type: input.type } : {}),
      ...(knowledge !== undefined ? { last_knowledge_of_server: knowledge } : {}),
    });
    const filtered = sortTransactions(filterTransactions(transactions, filters), input.sort ? oneOf(SORTS, input.sort, "sort") : "date_desc");
    const p = page(filtered, rows, skip);
    return {
      transactions: p.rows.map((t) => formatTransaction(t, digits)),
      total: p.total,
      returned: p.returned,
      offset: p.offset,
      has_more: p.has_more,
      next_offset: p.next_offset,
      scanned: transactions.length,
      server_knowledge,
      currency: currency.iso_code,
    };
  },
});

export const searchTransactions = defineQuery({
  name: "search_transactions",
  title: "Search transactions",
  description:
    "Find transactions by text (payee, memo, category, account, bank text, split lines) and/or exact amount (matches the absolute value, so 12.34 finds -12.34 and 12.34). Newest first. Defaults to the last year.",
  input: object({
    budget_id: budgetIdRead(),
    query: string({ description: "Text to find (case-insensitive)." }).optional(),
    amount: amount("Exact amount to match on absolute value.").optional(),
    account_id: id("Only this exact account.").optional(),
    since_date: date("On or after this date.").optional(),
    until_date: date("On or before this date.").optional(),
    limit: limit().optional(),
    offset: offset().optional(),
  }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const query = input.query?.trim();
    if (!query && input.amount === undefined) throw new InputError("Give query, amount, or both.");
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const target = input.amount === undefined ? undefined : Math.abs(toMilliunits(input.amount, digits, { field: "amount" }));
    const since = input.since_date === undefined ? undefined : isoDate(input.since_date, "since_date");
    const until = input.until_date === undefined ? undefined : isoDate(input.until_date, "until_date");
    const scope: api.TransactionScope = input.account_id === undefined ? { kind: "plan" } : { kind: "account", id: exactId("account", input.account_id) };
    const { transactions } = await api.listTransactions(s.ynab, budgetId, scope, { ...(since ? { since_date: since } : {}), ...(until ? { until_date: until } : {}) });
    let matches = filterTransactions(transactions, { ...(query ? { text: query } : {}), ...(until ? { until_date: until } : {}) });
    if (target !== undefined) {
      matches = matches.filter((t) => Math.abs(t.amount) === target || (t.subtransactions ?? []).some((sub) => !sub.deleted && Math.abs(sub.amount) === target));
    }
    const p = page(sortTransactions(matches, "date_desc"), boundedInt(input.limit, "limit", 1, LIMITS.maxRows, 50), boundedInt(input.offset, "offset", 0, 1_000_000, 0));
    return { transactions: p.rows.map((t) => formatTransaction(t, digits)), total: p.total, returned: p.returned, has_more: p.has_more, next_offset: p.next_offset, scanned: transactions.length };
  },
});

async function getTransactionOrOccurrence(s: ReadServices, budgetId: string, transactionId: string, digits: number): Promise<Record<string, unknown>> {
  try {
    return { transaction: formatTransaction(await api.getTransaction(s.ynab, budgetId, transactionId), digits) };
  } catch (error) {
    const composite = /_\d{4}-\d{2}-\d{2}$/.test(transactionId);
    if (!composite || !(error instanceof YnabApiError) || error.status !== 404) throw error;
    const scheduledId = transactionId.slice(0, 36);
    const scheduled = await api.getScheduled(s.ynab, budgetId, scheduledId);
    return {
      transaction: null,
      scheduled_occurrence: { occurrence_date: transactionId.slice(37), scheduled_transaction: formatScheduled(scheduled, digits) },
    };
  }
}

export const getTransaction = defineQuery({
  name: "get_transaction",
  title: "Get transaction",
  description: "One transaction by exact ID, with its split lines. An upcoming scheduled occurrence ID (<uuid>_YYYY-MM-DD) returns its scheduled transaction.",
  input: object({ budget_id: budgetIdRead(), transaction_id: id("Exact transaction ID.") }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const transactionId = readTransactionId(input.transaction_id);
    const currency = await s.currency(budgetId);
    return getTransactionOrOccurrence(s, budgetId, transactionId, currency.decimal_digits);
  },
});

export const transactionReadTools = [listTransactions, searchTransactions, getTransaction];

export const transactionReadGroup: ToolGroup = {
  key: "transactions_read",
  title: "Transactions (read)",
  description: "List, filter, search and read transactions.",
  tools: transactionReadTools,
};
