/**
 * Reconciliation helpers: where an account stands against a bank statement, which transactions
 * are still uncleared, which small sets of them would explain a difference, and clearing a
 * checked batch by exact ID. Marking transactions reconciled and creating balance adjustments are
 * left to YNAB's own reconcile flow.
 */
import { LIMITS } from "../config.ts";
import { InputError, SafetyError } from "../core/errors.ts";
import { formatMilliunits, sumMilliunits, toMilliunits } from "../core/money.ts";
import { boundedInt, daysBetween, exactId, isoDate, readBudgetId, todayUtc, writeBudgetId, writeTransactionIdList } from "../core/validate.ts";
import type { ReadServices } from "../services.ts";
import * as api from "../ynab/api.ts";
import { ynabPath } from "../ynab/client.ts";
import { describeAmount, formatAccount, money } from "../ynab/format.ts";
import { fetchByIds, fieldMismatches, guardFields, savedTransactions, snapshotFields } from "../ynab/transactions.ts";
import type { Account, Transaction } from "../ynab/types.ts";
import { defineMutation, defineQuery, type ToolGroup } from "./define.ts";
import { amount, budgetIdRead, budgetIdWrite, date, id, ids, integer, object, writeInput } from "./schemas.ts";
import { runWrite, stripRaw } from "./write.ts";

async function accountState(s: ReadServices, budgetId: string, accountId: string, untilDate?: string): Promise<{ account: Account; transactions: Transaction[]; digits: number; iso: string }> {
  const [account, { transactions }, currency] = await Promise.all([
    api.getAccount(s.ynab, budgetId, accountId),
    api.listTransactions(s.ynab, budgetId, { kind: "account", id: accountId }),
    s.currency(budgetId),
  ]);
  if (account.deleted) throw new InputError(`Account ${accountId} is deleted.`);
  const live = transactions.filter((t) => !t.deleted && (!untilDate || t.date <= untilDate));
  return { account, transactions: live, digits: currency.decimal_digits, iso: currency.iso_code };
}

function brief(t: Transaction, digits: number) {
  return { id: t.id, date: t.date, ...money("amount", t.amount, digits), payee_name: t.payee_name ?? null, memo: t.memo ?? null, cleared: t.cleared, approved: t.approved };
}

export const getReconciliationStatus = defineQuery({
  name: "get_reconciliation_status",
  title: "Reconciliation status",
  description:
    "Where an account stands for reconciliation: cleared, uncleared and working balances, last reconciled date, and counts of uncleared and cleared-but-unreconciled transactions. With statement_balance, the difference from the cleared balance.",
  input: object({
    budget_id: budgetIdRead(),
    account_id: id("Exact account UUID."),
    statement_balance: amount("Statement ending balance (negative for money owed on a card).").optional(),
  }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const accountId = exactId("account", input.account_id);
    const { account, transactions, digits, iso } = await accountState(s, budgetId, accountId);
    const uncleared = transactions.filter((t) => t.cleared === "uncleared");
    const cleared = transactions.filter((t) => t.cleared === "cleared");
    const statement = input.statement_balance === undefined ? undefined : toMilliunits(input.statement_balance, digits, { field: "statement_balance" });
    const difference = statement === undefined ? undefined : statement - account.cleared_balance;
    return {
      account: formatAccount(account, digits),
      currency: iso,
      last_reconciled_at: account.last_reconciled_at ?? null,
      uncleared: { count: uncleared.length, ...money("total", sumMilliunits(uncleared.map((t) => t.amount)), digits), oldest_date: uncleared.map((t) => t.date).sort()[0] ?? null },
      cleared_not_reconciled: { count: cleared.length, ...money("total", sumMilliunits(cleared.map((t) => t.amount)), digits) },
      unapproved_count: transactions.filter((t) => !t.approved).length,
      ...(statement === undefined
        ? {}
        : {
            ...money("statement_balance", statement, digits),
            ...money("difference_from_cleared", difference as number, digits),
            balanced: difference === 0,
            next_step:
              difference === 0
                ? "The cleared balance matches the statement. Finish with YNAB's Reconcile button."
                : "Use get_reconciliation_discrepancy to find transactions that explain the difference.",
          }),
    };
  },
});

export const listUnclearedTransactions = defineQuery({
  name: "list_uncleared_transactions",
  title: "Uncleared transactions summary",
  description: "Uncleared transactions for an account, oldest first, with totals and age buckets (0-7, 8-30, 31-90, 90+ days). Old uncleared items are the usual cause of reconciliation gaps.",
  input: object({ budget_id: budgetIdRead(), account_id: id("Exact account UUID."), limit: integer(`Rows to return (default ${LIMITS.defaultRows}, max ${LIMITS.maxRows}).`).optional() }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const accountId = exactId("account", input.account_id);
    const rowLimit = boundedInt(input.limit, "limit", 1, LIMITS.maxRows, LIMITS.defaultRows);
    const { account, transactions, digits, iso } = await accountState(s, budgetId, accountId);
    const today = todayUtc(s.now());
    const uncleared = transactions.filter((t) => t.cleared === "uncleared").sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
    const buckets = { "0-7": [] as number[], "8-30": [] as number[], "31-90": [] as number[], "90+": [] as number[] };
    for (const t of uncleared) {
      const age = daysBetween(t.date, today);
      const key = age <= 7 ? "0-7" : age <= 30 ? "8-30" : age <= 90 ? "31-90" : "90+";
      buckets[key].push(t.amount);
    }
    return {
      account_id: account.id,
      account_name: account.name,
      currency: iso,
      count: uncleared.length,
      ...money("total", sumMilliunits(uncleared.map((t) => t.amount)), digits),
      ...money("inflows", sumMilliunits(uncleared.filter((t) => t.amount > 0).map((t) => t.amount)), digits),
      ...money("outflows", sumMilliunits(uncleared.filter((t) => t.amount < 0).map((t) => t.amount)), digits),
      age_buckets: Object.entries(buckets).map(([days, amounts]) => ({ days, count: amounts.length, ...money("total", sumMilliunits(amounts), digits) })),
      transactions: uncleared.slice(0, rowLimit).map((t) => ({ ...brief(t, digits), age_days: daysBetween(t.date, today) })),
      truncated: uncleared.length > rowLimit,
    };
  },
});

/** Subsets of up to `maxSize` items whose amounts sum exactly to `target`. Bounded work. */
export function findCombinations(items: readonly Transaction[], target: number, maxSize = 3, maxResults = 10, maxItems = 60): Transaction[][] {
  const pool = items.slice(0, maxItems);
  const results: Transaction[][] = [];
  const n = pool.length;
  for (let i = 0; i < n && results.length < maxResults; i++) {
    const a = pool[i] as Transaction;
    if (a.amount === target) results.push([a]);
  }
  if (maxSize >= 2) {
    for (let i = 0; i < n && results.length < maxResults; i++) {
      for (let j = i + 1; j < n && results.length < maxResults; j++) {
        const a = pool[i] as Transaction;
        const b = pool[j] as Transaction;
        if (a.amount + b.amount === target) results.push([a, b]);
      }
    }
  }
  if (maxSize >= 3) {
    for (let i = 0; i < n && results.length < maxResults; i++) {
      for (let j = i + 1; j < n && results.length < maxResults; j++) {
        for (let k = j + 1; k < n && results.length < maxResults; k++) {
          const a = pool[i] as Transaction;
          const b = pool[j] as Transaction;
          const c = pool[k] as Transaction;
          if (a.amount + b.amount + c.amount === target) results.push([a, b, c]);
        }
      }
    }
  }
  return results;
}

export const getReconciliationDiscrepancy = defineQuery({
  name: "get_reconciliation_discrepancy",
  title: "Reconciliation discrepancy breakdown",
  description:
    "Explain the gap between a statement balance and the account's cleared balance: the difference, uncleared transactions up to the statement date that would close it (single items and sets of up to 3), cleared ones that may not belong, and exact-amount duplicates. Read-only.",
  input: object({
    budget_id: budgetIdRead(),
    account_id: id("Exact account UUID."),
    statement_balance: amount("Statement ending balance."),
    statement_date: date("Statement end date; later transactions are ignored.").optional(),
  }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const accountId = exactId("account", input.account_id);
    const statementDate = input.statement_date === undefined ? undefined : isoDate(input.statement_date, "statement_date");
    const { account, transactions, digits, iso } = await accountState(s, budgetId, accountId);
    const statement = toMilliunits(input.statement_balance, digits, { field: "statement_balance" });
    const inPeriod = transactions.filter((t) => !statementDate || t.date <= statementDate);
    // The cleared balance as of the statement date: cleared/reconciled transactions up to that date.
    const clearedAsOf = statementDate
      ? sumMilliunits(inPeriod.filter((t) => t.cleared !== "uncleared").map((t) => t.amount))
      : account.cleared_balance;
    const difference = statement - clearedAsOf;
    const uncleared = inPeriod.filter((t) => t.cleared === "uncleared").sort((a, b) => b.date.localeCompare(a.date));
    const clearedOnly = inPeriod.filter((t) => t.cleared === "cleared").sort((a, b) => b.date.localeCompare(a.date));
    const toClear = difference === 0 ? [] : findCombinations(uncleared, difference);
    const toUnclear = difference === 0 ? [] : findCombinations(clearedOnly, -difference, 2, 5);
    const seen = new Map<string, Transaction[]>();
    for (const t of inPeriod) {
      const key = `${t.date}|${t.amount}`;
      seen.set(key, [...(seen.get(key) ?? []), t]);
    }
    const duplicates = [...seen.values()].filter((group) => group.length > 1).slice(0, 10);
    return {
      account_id: account.id,
      account_name: account.name,
      currency: iso,
      statement_date: statementDate ?? null,
      ...money("statement_balance", statement, digits),
      ...money("cleared_balance", clearedAsOf, digits),
      ...money("difference", difference, digits),
      balanced: difference === 0,
      explanation:
        difference === 0
          ? "Cleared balance matches the statement."
          : `The statement is ${describeAmount(Math.abs(difference), digits, iso)} ${difference > 0 ? "higher" : "lower"} than YNAB's cleared balance.`,
      uncleared_sets_that_close_the_gap: toClear.map((set) => ({ transactions: set.map((t) => brief(t, digits)), ...money("total", sumMilliunits(set.map((t) => t.amount)), digits) })),
      cleared_sets_that_may_not_belong: toUnclear.map((set) => ({ transactions: set.map((t) => brief(t, digits)), ...money("total", sumMilliunits(set.map((t) => t.amount)), digits) })),
      possible_duplicates: duplicates.map((group) => group.map((t) => brief(t, digits))),
      uncleared_count: uncleared.length,
      note:
        uncleared.length > 60
          ? "Only the 60 most recent uncleared transactions were searched for matching sets."
          : "Matching sets are suggestions; compare them with the statement before clearing anything.",
      next_step: "After checking against the statement, clear_transactions can mark the right ones cleared (preview first).",
    };
  },
});

export const clearTransactions = defineMutation({
  name: "clear_transactions",
  title: "Clear transactions (batch)",
  description: `Mark up to ${LIMITS.maxBatchSize} uncleared transactions in one account as cleared, by exact ID, after checking them against a statement. IDs are UUIDs, or dated <uuid>_YYYY-MM-DD IDs of transactions a schedule has posted (sent verbatim); an upcoming scheduled occurrence is refused (see the scheduled-transaction tools). Refuses IDs from another account or that are not uncleared. With expected_total, refuses unless the selected amounts add up to it exactly. Journaled for undo_operation. Preview first (mode: "preview"), then execute with the preview_token.`,
  input: writeInput({
    budget_id: budgetIdWrite(),
    account_id: id("Exact account UUID the transactions belong to."),
    transaction_ids: ids("Exact transaction IDs to mark cleared: UUIDs, or dated <uuid>_YYYY-MM-DD IDs of transactions a schedule has already posted."),
    expected_total: amount("Optional check: the selected transactions must sum to exactly this.").optional(),
  }),
  idempotent: true,
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const accountId = exactId("account", input.account_id);
    const transactionIds = writeTransactionIdList(input.transaction_ids, "transaction_ids");
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const before = await fetchByIds(s.ynab, budgetId, transactionIds, s.now());
    const rows = transactionIds.map((tid) => before.get(tid) as Transaction);
    for (const t of rows) {
      if (t.account_id !== accountId) throw new SafetyError(`Transaction ${t.id} belongs to a different account.`);
      if (t.cleared !== "uncleared") throw new SafetyError(`Transaction ${t.id} is already ${t.cleared}.`);
    }
    const total = sumMilliunits(rows.map((t) => t.amount));
    if (input.expected_total !== undefined) {
      const expected = toMilliunits(input.expected_total, digits, { field: "expected_total" });
      if (expected !== total) {
        throw new SafetyError(`The selected transactions total ${formatMilliunits(total, digits)}, not ${formatMilliunits(expected, digits)}. Nothing was changed.`);
      }
    }
    const requests = rows.map((t) => ({ id: t.id, cleared: "cleared" as const }));
    return runWrite(s, input, {
      tool: "clear_transactions",
      budget_id: budgetId,
      summary: `Mark ${rows.length} transactions totalling ${describeAmount(total, digits, currency.iso_code)} as cleared.`,
      requests: [{ method: "PATCH", path: ynabPath`/plans/${budgetId}/transactions`, body: { transactions: requests } }],
      state: { transactions: rows.map(snapshotFields), expected_total: input.expected_total === undefined ? null : total },
      details: { transactions: rows.map((t) => brief(t, digits)) },
      finish: ([response]) => {
        // Every requested row must come back, or the outcome is uncertain.
        const { transactions: updated } = savedTransactions(response, { count: rows.length, ids: transactionIds });
        return { cleared_count: updated.length, ...money("total", total, digits), raws: updated };
      },
      verify: (result) => {
        const byId = new Map(result.raws.map((t) => [t.id, t] as const));
        return rows.flatMap((t) => {
          const after = byId.get(t.id);
          return after ? fieldMismatches({ cleared: "cleared" }, after) : [`${t.id}: missing from YNAB's response`];
        });
      },
      journal: (result) => {
        const byId = new Map(result.raws.map((t) => [t.id, t] as const));
        const undoRows = rows.flatMap((t) => {
          const after = byId.get(t.id);
          return after ? [{ id: t.id, restore: { cleared: "uncleared" as const }, expected: { cleared: after.cleared, ...guardFields(after) } }] : [];
        });
        return {
          budget_id: budgetId,
          tool: "clear_transactions",
          summary: `Cleared ${undoRows.length} transactions totalling ${describeAmount(total, digits, currency.iso_code)}.`,
          undo: undoRows.length > 0 ? { type: "restore_transactions", rows: undoRows } : null,
          before: rows.map((t) => ({ id: t.id, ...snapshotFields(t) })),
          after: rows.flatMap((t) => {
            const after = byId.get(t.id);
            return after ? [{ id: after.id, ...snapshotFields(after) }] : [];
          }),
        };
      },
    }).then(stripRaw);
  },
});

export const reconciliationGroup: ToolGroup = {
  key: "reconciliation",
  title: "Reconciliation",
  description: "Compare accounts with statements, find what explains a difference, and clear checked transactions.",
  tools: [getReconciliationStatus, listUnclearedTransactions, getReconciliationDiscrepancy, clearTransactions],
};
