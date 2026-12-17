/**
 * Output projections. Every amount is returned twice: as an exact decimal string in the plan's
 * currency (`amount: "-12.34"`) and as YNAB's integer milliunits (`amount_milliunits: -12340`).
 * Decimal strings are exact; never re-derive them with floating-point math.
 */
import { formatMilliunits, formatOptional } from "../core/money.ts";
import type {
  Account,
  Category,
  CategoryGroupWithCategories,
  MonthDetail,
  MonthSummary,
  MoneyMovement,
  Payee,
  ScheduledTransaction,
  SubTransaction,
  Transaction,
} from "./types.ts";

type Json = Record<string, unknown>;

/** `{ key: "12.34", key_milliunits: 12340 }` for one amount field. */
export function money(key: string, milliunits: number | null | undefined, digits: number): Json {
  return {
    [key]: formatOptional(milliunits ?? null, digits),
    [`${key}_milliunits`]: typeof milliunits === "number" ? milliunits : null,
  };
}

export function formatAccount(a: Account, digits: number): Json {
  return {
    id: a.id,
    name: a.name,
    type: a.type,
    on_budget: a.on_budget,
    closed: a.closed,
    note: a.note ?? null,
    ...money("balance", a.balance, digits),
    ...money("cleared_balance", a.cleared_balance, digits),
    ...money("uncleared_balance", a.uncleared_balance, digits),
    transfer_payee_id: a.transfer_payee_id ?? null,
    direct_import_linked: a.direct_import_linked ?? null,
    direct_import_in_error: a.direct_import_in_error ?? null,
    last_reconciled_at: a.last_reconciled_at ?? null,
    deleted: a.deleted,
  };
}

export function formatCategory(c: Category, digits: number): Json {
  return {
    id: c.id,
    name: c.name,
    category_group_id: c.category_group_id,
    category_group_name: c.category_group_name ?? null,
    hidden: c.hidden,
    internal: c.internal ?? null,
    note: c.note ?? null,
    ...money("budgeted", c.budgeted, digits),
    ...money("activity", c.activity, digits),
    ...money("balance", c.balance, digits),
    goal_type: c.goal_type ?? null,
    ...money("goal_target", c.goal_target, digits),
    goal_target_date: c.goal_target_date ?? null,
    goal_cadence: c.goal_cadence ?? null,
    goal_cadence_frequency: c.goal_cadence_frequency ?? null,
    goal_day: c.goal_day ?? null,
    goal_needs_whole_amount: c.goal_needs_whole_amount ?? null,
    goal_percentage_complete: c.goal_percentage_complete ?? null,
    goal_months_to_budget: c.goal_months_to_budget ?? null,
    ...money("goal_under_funded", c.goal_under_funded, digits),
    ...money("goal_overall_funded", c.goal_overall_funded, digits),
    ...money("goal_overall_left", c.goal_overall_left, digits),
    goal_snoozed_at: c.goal_snoozed_at ?? null,
    deleted: c.deleted,
  };
}

export function formatCategoryGroup(g: CategoryGroupWithCategories, digits: number, includeHidden: boolean): Json {
  return {
    id: g.id,
    name: g.name,
    hidden: g.hidden,
    internal: g.internal ?? null,
    deleted: g.deleted,
    categories: g.categories
      .filter((c) => includeHidden || (!c.hidden && !c.deleted))
      .map((c) => formatCategory(c, digits)),
  };
}

export function formatPayee(p: Payee): Json {
  return {
    id: p.id,
    name: p.name,
    transfer_account_id: p.transfer_account_id ?? null,
    hidden: p.hidden ?? null,
    categorization: p.categorization ?? null,
    default_category_id: p.default_category_id ?? null,
    deleted: p.deleted,
  };
}

export function formatSubtransaction(s: SubTransaction, digits: number): Json {
  return {
    id: s.id,
    transaction_id: s.transaction_id,
    ...money("amount", s.amount, digits),
    memo: s.memo ?? null,
    payee_id: s.payee_id ?? null,
    payee_name: s.payee_name ?? null,
    category_id: s.category_id ?? null,
    category_name: s.category_name ?? null,
    transfer_account_id: s.transfer_account_id ?? null,
    transfer_transaction_id: s.transfer_transaction_id ?? null,
    deleted: s.deleted,
  };
}

export function formatTransaction(t: Transaction, digits: number): Json {
  return {
    id: t.id,
    date: t.date,
    ...money("amount", t.amount, digits),
    memo: t.memo ?? null,
    cleared: t.cleared,
    approved: t.approved,
    flag_color: t.flag_color ?? null,
    flag_name: t.flag_name ?? null,
    account_id: t.account_id,
    account_name: t.account_name ?? null,
    payee_id: t.payee_id ?? null,
    payee_name: t.payee_name ?? null,
    category_id: t.category_id ?? null,
    category_name: t.category_name ?? null,
    transfer_account_id: t.transfer_account_id ?? null,
    transfer_transaction_id: t.transfer_transaction_id ?? null,
    matched_transaction_id: t.matched_transaction_id ?? null,
    import_id: t.import_id ?? null,
    import_payee_name: t.import_payee_name ?? null,
    import_payee_name_original: t.import_payee_name_original ?? null,
    debt_transaction_type: t.debt_transaction_type ?? null,
    deleted: t.deleted,
    ...(t.type ? { type: t.type, parent_transaction_id: t.parent_transaction_id ?? null } : {}),
    subtransactions: (t.subtransactions ?? []).filter((s) => !s.deleted).map((s) => formatSubtransaction(s, digits)),
  };
}

export function formatScheduled(s: ScheduledTransaction, digits: number): Json {
  return {
    id: s.id,
    date_first: s.date_first,
    date_next: s.date_next,
    frequency: s.frequency,
    ...money("amount", s.amount, digits),
    memo: s.memo ?? null,
    flag_color: s.flag_color ?? null,
    flag_name: s.flag_name ?? null,
    account_id: s.account_id,
    account_name: s.account_name ?? null,
    payee_id: s.payee_id ?? null,
    payee_name: s.payee_name ?? null,
    category_id: s.category_id ?? null,
    category_name: s.category_name ?? null,
    transfer_account_id: s.transfer_account_id ?? null,
    deleted: s.deleted,
    subtransactions: (s.subtransactions ?? [])
      .filter((sub) => !sub.deleted)
      .map((sub) => ({
        id: sub.id,
        ...money("amount", sub.amount, digits),
        memo: sub.memo ?? null,
        payee_id: sub.payee_id ?? null,
        payee_name: sub.payee_name ?? null,
        category_id: sub.category_id ?? null,
        category_name: sub.category_name ?? null,
        transfer_account_id: sub.transfer_account_id ?? null,
      })),
  };
}

export function formatMonthSummary(m: MonthSummary, digits: number): Json {
  return {
    month: m.month,
    note: m.note ?? null,
    ...money("income", m.income, digits),
    ...money("budgeted", m.budgeted, digits),
    ...money("activity", m.activity, digits),
    ...money("to_be_budgeted", m.to_be_budgeted, digits),
    age_of_money: m.age_of_money ?? null,
    deleted: m.deleted,
  };
}

export function formatMonthDetail(m: MonthDetail, digits: number, includeHidden: boolean): Json {
  return {
    ...formatMonthSummary(m, digits),
    categories: m.categories
      .filter((c) => includeHidden || (!c.hidden && !c.deleted))
      .map((c) => formatCategory(c, digits)),
  };
}

export function formatMoneyMovement(m: MoneyMovement, digits: number): Json {
  return {
    id: m.id,
    month: m.month ?? null,
    moved_at: m.moved_at ?? null,
    note: m.note ?? null,
    money_movement_group_id: m.money_movement_group_id ?? null,
    performed_by_user_id: m.performed_by_user_id ?? null,
    from_category_id: m.from_category_id ?? null,
    to_category_id: m.to_category_id ?? null,
    ...money("amount", m.amount, digits),
  };
}

/** Format a currency amount for a human sentence, such as "-12.34 USD". */
export function describeAmount(milliunits: number, digits: number, isoCode: string): string {
  return `${formatMilliunits(milliunits, digits)}${isoCode && isoCode !== "UNKNOWN" ? ` ${isoCode}` : ""}`;
}

/** Cap a list and describe the page. */
export function page<T>(rows: readonly T[], limit: number, offset: number): { rows: T[]; total: number; returned: number; offset: number; has_more: boolean; next_offset: number | null } {
  const slice = rows.slice(offset, offset + limit);
  const hasMore = offset + slice.length < rows.length;
  return { rows: slice, total: rows.length, returned: slice.length, offset, has_more: hasMore, next_offset: hasMore ? offset + slice.length : null };
}
