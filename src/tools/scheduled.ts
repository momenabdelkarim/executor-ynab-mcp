/**
 * Scheduled transaction tools. YNAB replaces a scheduled transaction on update (PUT), so updates
 * merge the change into the full current record. Split scheduled transactions are read-only here
 * because YNAB's API cannot write their split lines. Only the delete needs approval.
 */
import { InputError, SafetyError } from "../core/errors.ts";
import { formatMilliunits, toMilliunits } from "../core/money.ts";
import {
  FLAG_COLORS,
  FREQUENCIES,
  addDays,
  boundedInt,
  boundedText,
  exactId,
  flagColor,
  oneOf,
  optionalExactId,
  refusePayeeName,
  strictBoolean,
  readBudgetId,
  scheduledDate,
  serverKnowledge,
  todayUtc,
  writeBudgetId,
} from "../core/validate.ts";
import { LIMITS } from "../config.ts";
import type { WriteServices } from "../services.ts";
import { receiptKey, recentReceiptStatus } from "../store/receipts.ts";
import * as api from "../ynab/api.ts";
import { ynabPath } from "../ynab/client.ts";
import { describeAmount, formatScheduled, page } from "../ynab/format.ts";
import { scheduledBody, scheduledMismatches } from "../ynab/scheduled.ts";
import type { Account, SaveScheduledTransactionBody, ScheduledTransaction } from "../ynab/types.ts";
import { defineMutation, defineQuery, type ToolGroup } from "./define.ts";
import { amount, boolean, budgetIdRead, budgetIdWrite, date, enumOf, id, integer, lastKnowledge, limit, nullableEnum, nullableId, nullableText, object, offset, text, writeInput } from "./schemas.ts";
import { runApprovedWrite, runWrite, stripRaw } from "./write.ts";

function scheduledFromResponse(response: unknown): ScheduledTransaction {
  return (response as { data: { scheduled_transaction: ScheduledTransaction } }).data.scheduled_transaction;
}

function isSplit(st: ScheduledTransaction): boolean {
  return (st.subtransactions ?? []).some((sub) => !sub.deleted);
}

export const listScheduledTransactions = defineQuery({
  name: "list_scheduled_transactions",
  title: "List scheduled transactions",
  description: "Scheduled (recurring and future) transactions, soonest first. Filter by exact account_id or by due within N days. Supports delta sync.",
  input: object({
    budget_id: budgetIdRead(),
    account_id: id("Only this exact account UUID.").optional(),
    due_within_days: integer("Only those due within this many days from today.").optional(),
    include_deleted: boolean({ description: "Include deleted ones (delta responses always include them)." }).optional(),
    last_knowledge_of_server: lastKnowledge().optional(),
    limit: limit().optional(),
    offset: offset().optional(),
  }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const knowledge = serverKnowledge(input.last_knowledge_of_server);
    const accountId = input.account_id === undefined ? undefined : exactId("account", input.account_id);
    const within = input.due_within_days === undefined ? undefined : boundedInt(input.due_within_days, "due_within_days", 0, 3660, 0);
    const rowLimit = boundedInt(input.limit, "limit", 1, LIMITS.maxRows, LIMITS.defaultRows);
    const rowOffset = boundedInt(input.offset, "offset", 0, 1_000_000, 0);
    const [{ scheduled_transactions, server_knowledge }, currency] = await Promise.all([api.listScheduled(s.ynab, budgetId, knowledge), s.currency(budgetId)]);
    const until = within === undefined ? undefined : addDays(todayUtc(s.now()), within);
    const rows = scheduled_transactions
      .filter((st) => knowledge !== undefined || input.include_deleted || !st.deleted)
      .filter((st) => !accountId || st.account_id === accountId)
      .filter((st) => !until || st.date_next <= until)
      .sort((a, b) => a.date_next.localeCompare(b.date_next) || a.id.localeCompare(b.id));
    const { rows: pageRows, ...pageInfo } = page(rows, rowLimit, rowOffset);
    return { ...pageInfo, scheduled_transactions: pageRows.map((st) => formatScheduled(st, currency.decimal_digits)), server_knowledge, currency: currency.iso_code };
  },
});

export const getScheduledTransaction = defineQuery({
  name: "get_scheduled_transaction",
  title: "Get scheduled transaction",
  description: "One scheduled transaction by exact ID.",
  input: object({ budget_id: budgetIdRead(), scheduled_transaction_id: id("Exact scheduled transaction UUID.") }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const scheduledId = exactId("scheduled_transaction", input.scheduled_transaction_id);
    const [st, currency] = await Promise.all([api.getScheduled(s.ynab, budgetId, scheduledId), s.currency(budgetId)]);
    return { scheduled_transaction: formatScheduled(st, currency.decimal_digits) };
  },
});

interface ScheduledFields {
  account_id?: string | undefined;
  date?: string | undefined;
  frequency?: string | undefined;
  amount?: string | number | undefined;
  payee_id?: string | undefined;
  transfer_account_id?: string | undefined;
  category_id?: string | null | undefined;
  memo?: string | null | undefined;
  flag_color?: string | null | undefined;
}

/** Validate scheduled fields into a partial body; `transferAccountId` still needs resolving. */
function prepareScheduled(fields: ScheduledFields, digits: number, now: number): { body: Partial<SaveScheduledTransactionBody>; transferAccountId: string | null } {
  const body: Partial<SaveScheduledTransactionBody> = {};
  if (fields.account_id !== undefined) body.account_id = exactId("account", fields.account_id);
  if (fields.date !== undefined) body.date = scheduledDate(fields.date, now);
  if (fields.frequency !== undefined) body.frequency = oneOf(FREQUENCIES, fields.frequency, "frequency");
  if (fields.amount !== undefined) body.amount = toMilliunits(fields.amount, digits, { field: "amount" });
  refusePayeeName(fields, "scheduled transaction");
  const payeeId = optionalExactId("payee", fields.payee_id);
  const transferAccountId = optionalExactId("transfer account", fields.transfer_account_id) ?? null;
  if (payeeId && transferAccountId) throw new InputError("Give only one of payee_id or transfer_account_id.");
  if (payeeId) body.payee_id = payeeId;
  if (fields.category_id !== undefined) body.category_id = optionalExactId("category", fields.category_id) ?? null;
  if (fields.memo !== undefined) body.memo = boundedText(fields.memo, "memo", 500) ?? null;
  const flag = flagColor(fields.flag_color);
  if (flag !== undefined) body.flag_color = flag;
  return { body, transferAccountId };
}

/** Check the account is open and resolve a transfer target to its transfer payee. */
async function checkScheduledAccounts(s: WriteServices, budgetId: string, accountId: string, transferAccountId: string | null): Promise<{ account: Account; transferPayeeId: string | null }> {
  const { accounts } = await api.listAccounts(s.ynab, budgetId);
  const byId = new Map(accounts.map((a) => [a.id, a] as const));
  const account = byId.get(accountId);
  if (!account || account.deleted) throw new InputError(`account_id ${accountId} is not an account in this plan.`);
  if (account.closed) throw new SafetyError(`Account "${account.name}" is closed.`);
  if (!transferAccountId) return { account, transferPayeeId: null };
  if (transferAccountId === accountId) throw new InputError("An account cannot transfer to itself.");
  const target = byId.get(transferAccountId);
  if (!target || target.deleted || !target.transfer_payee_id) throw new InputError(`transfer_account_id ${transferAccountId} is not an account in this plan.`);
  if (target.closed) throw new SafetyError(`Transfer target "${target.name}" is closed.`);
  return { account, transferPayeeId: target.transfer_payee_id };
}

const scheduledFieldSchemas = {
  date: date("Next date it is due: today or later, at most five years ahead."),
  frequency: enumOf(FREQUENCIES, "How often it repeats (never = once)."),
  amount: amount("Signed amount: negative for an outflow, positive for an inflow."),
  payee_id: id("Exact payee UUID (find it with search_payees; create a new one with create_payee). Names are not accepted.").optional(),
  transfer_account_id: id("Exact UUID of the account on the other side of a scheduled transfer.").optional(),
  memo: text(500, "Memo.").optional(),
  flag_color: enumOf(FLAG_COLORS, "Flag color.").optional(),
};

export const createScheduledTransaction = defineMutation({
  name: "create_scheduled_transaction",
  title: "Create scheduled transaction",
  description:
    "Create a scheduled (future or recurring) transaction with exact IDs: payee_id or transfer_account_id is required (payee names are not accepted). YNAB's API cannot create split scheduled transactions or use Credit Card Payment categories. An identical create within 15 minutes is refused unless allow_duplicate. Journaled: undo_create_by_delete removes it. Preview first (mode: \"preview\"), then execute with the preview_token.",
  input: writeInput({
    budget_id: budgetIdWrite(),
    account_id: id("Exact account UUID."),
    ...scheduledFieldSchemas,
    category_id: id("Exact category UUID.").optional(),
    allow_duplicate: boolean({ description: "Create even if an identical one was created in the last 15 minutes." }).optional(),
  }),
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const allowDuplicate = strictBoolean(input.allow_duplicate, "allow_duplicate") === true;
    const { body: partial, transferAccountId } = prepareScheduled(input, digits, s.now());
    if (!partial.account_id || !partial.date || !partial.frequency || partial.amount === undefined) {
      throw new InputError("account_id, date, frequency and amount are required.");
    }
    if (!partial.payee_id && !transferAccountId) {
      throw new InputError("payee_id or transfer_account_id is required: find the payee with search_payees, or create it with create_payee and use its payee_id.");
    }
    const body = partial as SaveScheduledTransactionBody;
    const { account, transferPayeeId } = await checkScheduledAccounts(s, budgetId, body.account_id, transferAccountId);
    if (transferPayeeId) body.payee_id = transferPayeeId;
    const receipt = await receiptKey(s.owner, budgetId, { scheduled: true, ...body });
    const label = describeAmount(body.amount as number, digits, currency.iso_code);
    return runWrite(s, input, {
      tool: "create_scheduled_transaction",
      budget_id: budgetId,
      summary: `Schedule ${label} in "${account.name}" from ${body.date}, ${body.frequency}.`,
      requests: [{ method: "POST", path: ynabPath`/plans/${budgetId}/scheduled_transactions`, body: { scheduled_transaction: body } }],
      state: { recent_receipts: recentReceiptStatus(s.sql, s.owner, s.now(), [receipt]) },
      safety: { allow_duplicate: allowDuplicate },
      details: { account_name: account.name, amount: formatMilliunits(body.amount as number, digits), currency: currency.iso_code },
      receipts: [receipt],
      finish: ([response]) => {
        const st = scheduledFromResponse(response);
        return { scheduled_transaction: formatScheduled(st, digits), raw: st };
      },
      verify: (result) => scheduledMismatches(body, result.raw),
      journal: (result) => ({
        budget_id: budgetId,
        tool: "create_scheduled_transaction",
        summary: `Scheduled ${label} in "${account.name}" from ${body.date}, ${body.frequency} (${result.raw.id}).`,
        undo: { type: "delete_scheduled_transaction", id: result.raw.id, expected: scheduledBody(result.raw) },
        after: result.scheduled_transaction,
      }),
    }).then(stripRaw);
  },
});

export const updateScheduledTransaction = defineMutation({
  name: "update_scheduled_transaction",
  title: "Update scheduled transaction",
  description:
    "Change a scheduled transaction by exact ID: account, next date, frequency, amount, payee, category, memo or flag. Unchanged fields keep their current values (YNAB replaces the whole record). Split scheduled transactions are refused. Journaled for undo_operation. Preview first (mode: \"preview\"), then execute with the preview_token.",
  input: writeInput({
    budget_id: budgetIdWrite(),
    scheduled_transaction_id: id("Exact scheduled transaction UUID."),
    account_id: id("Move to this exact account UUID.").optional(),
    date: scheduledFieldSchemas.date.optional(),
    frequency: scheduledFieldSchemas.frequency.optional(),
    amount: scheduledFieldSchemas.amount.optional(),
    payee_id: scheduledFieldSchemas.payee_id,
    transfer_account_id: scheduledFieldSchemas.transfer_account_id,
    category_id: nullableId("Exact category UUID (null to clear).").optional(),
    memo: nullableText(500, "Memo (null clears it).").optional(),
    flag_color: nullableEnum(FLAG_COLORS, "Flag color (null or empty clears it).").optional(),
  }),
  idempotent: true,
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const scheduledId = exactId("scheduled_transaction", input.scheduled_transaction_id);
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const { body: changes, transferAccountId } = prepareScheduled(input, digits, s.now());
    if (Object.keys(changes).length === 0 && !transferAccountId) throw new InputError("Give at least one field to change.");
    const before = await api.getScheduled(s.ynab, budgetId, scheduledId);
    if (before.deleted) throw new SafetyError(`Scheduled transaction ${scheduledId} is deleted.`);
    if (isSplit(before)) throw new SafetyError("This scheduled transaction is a split; YNAB's API cannot rewrite its split lines. Change it in YNAB.");
    const current = scheduledBody(before);
    const body: SaveScheduledTransactionBody = { ...current, ...changes };
    if (changes.account_id !== undefined || transferAccountId) {
      const { transferPayeeId } = await checkScheduledAccounts(s, budgetId, body.account_id, transferAccountId);
      if (transferPayeeId) body.payee_id = transferPayeeId;
    }
    const changed = (Object.keys(body) as Array<keyof SaveScheduledTransactionBody>).filter((key) => (body[key] ?? null) !== (current[key] ?? null));
    if (changed.length === 0) throw new InputError("Nothing would change: the scheduled transaction already has these values.");
    return runWrite(s, input, {
      tool: "update_scheduled_transaction",
      budget_id: budgetId,
      summary: `Update scheduled ${describeAmount(before.amount, digits, currency.iso_code)} (${before.payee_name ?? "no payee"}, next ${before.date_next}): ${changed.join(", ")}.`,
      requests: [{ method: "PUT", path: ynabPath`/plans/${budgetId}/scheduled_transactions/${scheduledId}`, body: { scheduled_transaction: body } }],
      state: current,
      details: { before: formatScheduled(before, digits) },
      finish: ([response]) => {
        const st = scheduledFromResponse(response);
        return { scheduled_transaction: formatScheduled(st, digits), raw: st };
      },
      verify: (result) => [...(result.raw.id === scheduledId ? [] : [`YNAB returned ${result.raw.id}, expected ${scheduledId}`]), ...scheduledMismatches(body, result.raw)],
      journal: (result) => ({
        budget_id: budgetId,
        tool: "update_scheduled_transaction",
        summary: `Updated scheduled transaction ${scheduledId} (${changed.join(", ")}).`,
        undo: { type: "restore_scheduled_transaction", id: scheduledId, restore: current, expected: scheduledBody(result.raw) },
        before: formatScheduled(before, digits),
        after: result.scheduled_transaction,
      }),
    }).then(stripRaw);
  },
});

export const deleteScheduledTransaction = defineMutation({
  name: "delete_scheduled_transaction",
  title: "Delete scheduled transaction (needs approval)",
  description:
    "Delete a scheduled transaction by exact ID. Always asks a person to approve; show it (get_scheduled_transaction) first. Journaled so undo_operation can recreate it with a new ID (non-split only).",
  input: object({ budget_id: budgetIdWrite(), scheduled_transaction_id: id("Exact scheduled transaction UUID.") }),
  destructive: true,
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const scheduledId = exactId("scheduled_transaction", input.scheduled_transaction_id);
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const before = await api.getScheduled(s.ynab, budgetId, scheduledId);
    if (before.deleted) throw new SafetyError(`Scheduled transaction ${scheduledId} is already deleted.`);
    const label = `${describeAmount(before.amount, digits, currency.iso_code)} ${before.frequency} (${before.payee_name ?? "no payee"}, next ${before.date_next})`;
    const split = isSplit(before);
    return runApprovedWrite(s, {
      tool: "delete_scheduled_transaction",
      budget_id: budgetId,
      summary: `Delete scheduled transaction ${scheduledId}: ${label}.`,
      requests: [{ method: "DELETE", path: ynabPath`/plans/${budgetId}/scheduled_transactions/${scheduledId}` }],
      finish: ([response]) => ({
        deleted_scheduled_transaction: formatScheduled(before, digits),
        raw: (response as { data?: { scheduled_transaction?: ScheduledTransaction } } | null)?.data?.scheduled_transaction ?? null,
      }),
      verify: (result) =>
        result.raw && result.raw.id === scheduledId && result.raw.deleted === true ? [] : [`YNAB's response does not confirm that ${scheduledId} was deleted`],
      journal: () => ({
        budget_id: budgetId,
        tool: "delete_scheduled_transaction",
        summary: `Deleted scheduled transaction ${scheduledId}: ${label}.`,
        undo: split ? null : { type: "recreate_scheduled_transaction", original_id: scheduledId, body: scheduledBody(before) },
        before: formatScheduled(before, digits),
        ...(split ? { note: "A split scheduled transaction cannot be recreated through YNAB's API; this entry is a record only." } : {}),
      }),
    }).then(stripRaw);
  },
});

export const scheduledGroup: ToolGroup = {
  key: "scheduled",
  title: "Scheduled transactions",
  description: "Read, create, update and delete scheduled (recurring and future) transactions.",
  tools: [listScheduledTransactions, getScheduledTransaction, createScheduledTransaction, updateScheduledTransaction, deleteScheduledTransaction],
};
