/**
 * Transaction write tools. Exact IDs only; amounts are exact decimals in the plan's currency;
 * `import_id` is never generated (omit it for manual entries so they match a later bank import)
 * and is validated to YNAB's 36-character limit when given. Creates without an import_id are
 * protected against accidental repeats by duplicate receipts. Only delete_transaction needs
 * approval.
 */
import { boolean, object } from "apps";
import { LIMITS } from "../config.ts";
import { InputError, SafetyError } from "../core/errors.ts";
import { assertBatchTotal, formatMilliunits, toMilliunits } from "../core/money.ts";
import {
  CLEARED_STATUSES,
  FLAG_COLORS,
  addDays,
  boundedText,
  exactId,
  flagColor,
  oneOf,
  optionalExactId,
  payeeName,
  transactionDate,
  writeBudgetId,
} from "../core/validate.ts";
import type { WriteServices } from "../services.ts";
import { receiptKey } from "../store/receipts.ts";
import type { TransactionFields } from "../undo/types.ts";
import * as api from "../ynab/api.ts";
import { ynabPath } from "../ynab/client.ts";
import { describeAmount, formatTransaction } from "../ynab/format.ts";
import {
  assertKnownKeys,
  checkAccounts,
  fetchByIds,
  fieldMismatches,
  prepareNewTransaction,
  receiptFields,
  recreateBody,
  resolveTransfers,
  snapshotFields,
  validateSubtransactions,
  type NewTransactionInput,
  type PreparedTransaction,
} from "../ynab/transactions.ts";
import type { Account, SaveTransactionBody, Transaction } from "../ynab/types.ts";
import { defineMutation } from "./define.ts";
import { amount, budgetIdWrite, date, enumOf, id, nullableEnum, nullableId, nullableText, previewFields, subtransactionItems, text, typed } from "./schemas.ts";
import { runWrite, stripRaw } from "./write.ts";

const newTransactionFields = {
  account_id: id("Exact account UUID."),
  date: date("Transaction date (not in the future; use create_scheduled_transaction for that)."),
  amount: amount("Signed amount: negative for an outflow, positive for an inflow."),
  payee_id: id("Exact payee UUID.").optional(),
  payee_name: text(200, "Payee name for a payee without an ID: YNAB uses the payee with exactly this name or creates one. Never a transfer name.").optional(),
  transfer_account_id: id("Exact UUID of the account on the other side of a transfer (instead of a payee).").optional(),
  category_id: id("Exact category UUID. Omit for transfers between on-budget accounts and for splits.").optional(),
  memo: text(500, "Memo.").optional(),
  cleared: enumOf(CLEARED_STATUSES, "Default uncleared, so a later bank import can match it.").optional(),
  approved: boolean({ description: "Defaults to unapproved (YNAB's default), so it shows for review in YNAB." }).optional(),
  flag_color: enumOf(FLAG_COLORS, "Flag color.").optional(),
  import_id: text(
    36,
    "Optional, max 36 characters (letters, digits, : - _ .). Omit for manual entries that should match a later bank import; a set import_id marks the transaction as imported.",
  ).optional(),
  subtransactions: subtransactionItems.optional(),
};

const NEW_TRANSACTION_KEYS = Object.keys(newTransactionFields);

const allowDuplicate = boolean({
  description: "Create even if an identical transaction was created in the last 15 minutes (only after checking it is really a separate transaction).",
}).optional();

type TxnItem = NewTransactionInput;

function transactionFromResponse(response: unknown): Transaction {
  const data = (response as { data: { transaction?: Transaction; transactions?: Transaction[] } }).data;
  const txn = data.transaction ?? data.transactions?.[0];
  if (!txn) throw new Error("YNAB returned no transaction in a successful response.");
  return txn;
}

function requestedFields(body: SaveTransactionBody): TransactionFields {
  const out: TransactionFields = {};
  if (body.account_id !== undefined) out.account_id = body.account_id;
  if (body.date !== undefined) out.date = body.date;
  if (body.amount !== undefined) out.amount = body.amount;
  if (body.payee_id) out.payee_id = body.payee_id;
  if (body.category_id !== undefined && !body.subtransactions) out.category_id = body.category_id;
  if (body.memo !== undefined) out.memo = body.memo;
  if (body.cleared !== undefined) out.cleared = body.cleared;
  if (body.approved !== undefined) out.approved = body.approved;
  if (body.flag_color !== undefined) out.flag_color = body.flag_color;
  return out;
}

/** Refuse a category on a transfer between two on-budget accounts (YNAB would silently drop it). */
function checkTransferCategories(prepared: PreparedTransaction[], accounts: Map<string, Account>): void {
  for (const p of prepared) {
    if (!p.transferAccountId) continue;
    const from = accounts.get(p.body.account_id as string);
    const to = accounts.get(p.transferAccountId);
    if (from?.on_budget && to?.on_budget) {
      if (p.body.category_id) throw new InputError("Transfers between on-budget accounts have no category; omit category_id.");
      if (p.body.subtransactions) throw new InputError("Splits are not allowed on transfers between on-budget accounts.");
    }
  }
}

async function possibleDuplicates(s: WriteServices, budgetId: string, body: SaveTransactionBody, digits: number): Promise<string[]> {
  const since = addDays(body.date as string, -3);
  const { transactions } = await api.listTransactions(s.ynab, budgetId, { kind: "account", id: body.account_id as string }, { since_date: since });
  return transactions
    .filter((t) => !t.deleted && t.amount === body.amount && t.date <= addDays(body.date as string, 3))
    .slice(0, 5)
    .map((t) => `Possible duplicate: ${t.id} on ${t.date} for ${formatMilliunits(t.amount, digits)} (${t.payee_name ?? "no payee"}).`);
}

async function prepareCreates(s: WriteServices, budgetId: string, items: readonly TxnItem[], digits: number, field: string): Promise<{ prepared: PreparedTransaction[]; accounts: Map<string, Account> }> {
  const prepared = items.map((item, index) => prepareNewTransaction(item, digits, s.now(), items.length === 1 ? field : `${field}[${index}]`));
  const transfers = await resolveTransfers(s.ynab, budgetId, prepared);
  const accounts = await checkAccounts(s.ynab, budgetId, prepared, transfers);
  checkTransferCategories(prepared, accounts);
  return { prepared, accounts };
}

export const createTransaction = defineMutation({
  name: "create_transaction",
  title: "Create transaction",
  description:
    "Create one transaction (or a split with subtransactions, or a transfer with transfer_account_id) using exact IDs. Amount is a signed decimal in the plan's currency. Omit import_id for manual entries. An identical create within 15 minutes is refused unless allow_duplicate. Journaled: undo_create_by_delete can remove it. Supports dry_run/preview_token.",
  input: object({ budget_id: budgetIdWrite(), ...newTransactionFields, allow_duplicate: allowDuplicate, ...previewFields }),
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const { prepared, accounts } = await prepareCreates(s, budgetId, [input], digits, "transaction");
    const body = (prepared[0] as PreparedTransaction).body;
    const account = accounts.get(body.account_id as string);
    const receipts = body.import_id ? [] : [await receiptKey(s.owner, budgetId, receiptFields(body))];
    const warnings = input.dry_run ? await possibleDuplicates(s, budgetId, body, digits) : [];
    const label = describeAmount(body.amount as number, digits, currency.iso_code);
    return runWrite(s, input, {
      tool: "create_transaction",
      budget_id: budgetId,
      summary: `Create ${label} in "${account?.name ?? body.account_id}" on ${body.date}${body.subtransactions ? ` split into ${body.subtransactions.length} lines` : ""}.`,
      requests: [{ method: "POST", path: ynabPath`/plans/${budgetId}/transactions`, body: { transaction: body } }],
      details: { account_name: account?.name ?? null, amount: formatMilliunits(body.amount as number, digits), currency: currency.iso_code, import_id: body.import_id ?? null },
      warnings,
      receipts,
      finish: ([response]) => {
        const txn = transactionFromResponse(response);
        return { transaction: formatTransaction(txn, digits), raw: txn };
      },
      verify: (result) => fieldMismatches(requestedFields(body), result.raw),
      journal: (result) => ({
        budget_id: budgetId,
        tool: "create_transaction",
        summary: `Created ${label} on ${body.date} in "${account?.name ?? body.account_id}" (${result.raw.id}).`,
        undo: { type: "delete_transactions", rows: [{ id: result.raw.id, expected: snapshotFields(result.raw) }] },
        after: result.transaction,
      }),
    }).then(stripRaw);
  },
});

export const createTransactions = defineMutation({
  name: "create_transactions",
  title: "Create transactions (bulk)",
  description: `Create up to ${LIMITS.maxBatchSize} transactions in one request, each validated like create_transaction. The batch's total is capped. Duplicate import_ids are reported, not created. Journaled as one entry: undo_create_by_delete removes them all. Supports dry_run/preview_token.`,
  input: object({
    budget_id: budgetIdWrite(),
    transactions: typed<TxnItem[]>({
      type: "array",
      minItems: 1,
      maxItems: LIMITS.maxBatchSize,
      description: "Transactions, each with the fields of create_transaction (account_id, date, amount, payee_id | payee_name | transfer_account_id, category_id, memo, cleared, approved, flag_color, import_id, subtransactions).",
      items: { type: "object", required: ["account_id", "date", "amount"] },
    }),
    allow_duplicate: allowDuplicate,
    ...previewFields,
  }),
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    if (!Array.isArray(input.transactions) || input.transactions.length === 0) throw new InputError("transactions must list at least one transaction.");
    if (input.transactions.length > LIMITS.maxBatchSize) throw new SafetyError(`At most ${LIMITS.maxBatchSize} transactions per call.`);
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    input.transactions.forEach((item, index) => assertKnownKeys(item, NEW_TRANSACTION_KEYS, `transactions[${index}]`));
    const { prepared } = await prepareCreates(s, budgetId, input.transactions, digits, "transactions");
    const bodies = prepared.map((p) => p.body);
    assertBatchTotal(bodies.map((b) => b.amount as number), digits);
    const importIds = bodies.map((b) => b.import_id).filter((x): x is string => !!x);
    if (new Set(importIds).size !== importIds.length) throw new InputError("Two transactions in the batch share an import_id.");
    const receipts = await Promise.all(bodies.filter((b) => !b.import_id).map((b) => receiptKey(s.owner, budgetId, receiptFields(b))));
    if (new Set(receipts).size !== receipts.length && input.allow_duplicate !== true) {
      throw new SafetyError("The batch contains identical transactions. If they really are separate, pass allow_duplicate: true.");
    }
    const total = bodies.reduce((sum, b) => sum + (b.amount as number), 0);
    return runWrite(s, input, {
      tool: "create_transactions",
      budget_id: budgetId,
      summary: `Create ${bodies.length} transactions totalling ${describeAmount(total, digits, currency.iso_code)}.`,
      requests: [{ method: "POST", path: ynabPath`/plans/${budgetId}/transactions`, body: { transactions: bodies } }],
      receipts: [...new Set(receipts)],
      finish: ([response]) => {
        const data = (response as { data: api.SaveTransactionsResult }).data;
        const created = data.transactions ?? (data.transaction ? [data.transaction] : []);
        return { transactions: created.map((t) => formatTransaction(t, digits)), duplicate_import_ids: data.duplicate_import_ids ?? [], raws: created };
      },
      verify: (result) => {
        const expectedCount = bodies.length - result.duplicate_import_ids.length;
        return result.raws.length === expectedCount ? [] : [`YNAB created ${result.raws.length} transactions; expected ${expectedCount}`];
      },
      journal: (result) =>
        result.raws.length === 0
          ? null
          : {
              budget_id: budgetId,
              tool: "create_transactions",
              summary: `Created ${result.raws.length} transactions totalling ${describeAmount(result.raws.reduce((sum, t) => sum + t.amount, 0), digits, currency.iso_code)}.`,
              undo: { type: "delete_transactions", rows: result.raws.map((t) => ({ id: t.id, expected: snapshotFields(t) })) },
              after: result.transactions,
            },
    }).then(stripRaw);
  },
});

/** Fields an update may change. */
interface UpdateFields {
  account_id?: string | undefined;
  date?: string | undefined;
  amount?: string | number | undefined;
  payee_id?: string | undefined;
  payee_name?: string | undefined;
  transfer_account_id?: string | undefined;
  category_id?: string | null | undefined;
  memo?: string | null | undefined;
  cleared?: string | undefined;
  approved?: boolean | undefined;
  flag_color?: string | null | undefined;
}

const updateFieldSchemas = {
  account_id: id("Move to this exact account UUID.").optional(),
  date: date("New date (not in the future).").optional(),
  amount: amount("New signed amount.").optional(),
  payee_id: id("New exact payee UUID.").optional(),
  payee_name: text(200, "New payee by exact name (YNAB matches or creates it). Never a transfer name.").optional(),
  transfer_account_id: id("Make it a transfer to this exact account UUID.").optional(),
  category_id: nullableId("New exact category UUID (null to uncategorize).").optional(),
  memo: nullableText(500, "New memo (null clears it).").optional(),
  cleared: enumOf(CLEARED_STATUSES, "New cleared status.").optional(),
  approved: boolean({ description: "Approve (true) or unapprove (false)." }).optional(),
  flag_color: nullableEnum(FLAG_COLORS, "New flag color (null or empty clears the flag).").optional(),
};

/** Validate update fields into a sparse PATCH body. Transfers are resolved later. */
function prepareUpdate(fields: UpdateFields, digits: number, now: number, at: string, allowEmpty = false): { body: SaveTransactionBody; transferAccountId: string | null; changed: string[] } {
  const body: SaveTransactionBody = {};
  if (fields.account_id !== undefined) body.account_id = exactId("account", fields.account_id, `${at}.account_id`);
  if (fields.date !== undefined) body.date = transactionDate(fields.date, now, `${at}.date`);
  if (fields.amount !== undefined) body.amount = toMilliunits(fields.amount, digits, { field: `${at}.amount` });
  const payeeId = optionalExactId("payee", fields.payee_id, `${at}.payee_id`);
  const name = payeeName(fields.payee_name, `${at}.payee_name`);
  const transferAccountId = optionalExactId("transfer account", fields.transfer_account_id, `${at}.transfer_account_id`) ?? null;
  if ([payeeId, name, transferAccountId].filter((v) => v !== undefined && v !== null).length > 1) {
    throw new InputError(`${at}: give only one of payee_id, payee_name or transfer_account_id.`);
  }
  if (payeeId) body.payee_id = payeeId;
  if (name !== undefined) {
    body.payee_id = null;
    body.payee_name = name;
  }
  if (fields.category_id !== undefined) body.category_id = optionalExactId("category", fields.category_id, `${at}.category_id`) ?? null;
  if (fields.memo !== undefined) body.memo = boundedText(fields.memo, `${at}.memo`, 500) ?? null;
  if (fields.cleared !== undefined) body.cleared = oneOf(CLEARED_STATUSES, fields.cleared, `${at}.cleared`);
  if (fields.approved !== undefined) body.approved = fields.approved;
  const flag = flagColor(fields.flag_color);
  if (flag !== undefined) body.flag_color = flag;
  const changed = Object.keys(body).filter((k) => k !== "payee_name");
  if (transferAccountId) changed.push("payee_id");
  if (!allowEmpty && changed.length === 0 && body.payee_name === undefined) throw new InputError(`${at}: give at least one field to change.`);
  return { body, transferAccountId, changed: [...new Set(changed)] };
}

/** Refuse changes YNAB would silently ignore on a split. */
function checkSplitRules(before: Transaction, body: SaveTransactionBody, at: string): void {
  const isSplit = (before.subtransactions ?? []).some((s) => !s.deleted);
  if (!isSplit) return;
  for (const key of ["amount", "date", "category_id", "subtransactions"] as const) {
    if (body[key] !== undefined) {
      throw new SafetyError(`${at}: ${before.id} is a split; YNAB ignores changes to its ${key}. Delete and recreate it to change that.`);
    }
  }
}

function restoreFor(before: Transaction, changed: string[]): TransactionFields {
  const snapshot = snapshotFields(before);
  const restore: TransactionFields = {};
  for (const key of changed) {
    if (key in snapshot) (restore as Record<string, unknown>)[key] = (snapshot as Record<string, unknown>)[key];
  }
  return restore;
}

function expectedFor(after: Transaction, changed: string[]): TransactionFields {
  const snapshot = snapshotFields(after);
  const expected: TransactionFields = {};
  for (const key of changed) {
    if (key in snapshot) (expected as Record<string, unknown>)[key] = (snapshot as Record<string, unknown>)[key];
  }
  return expected;
}

async function resolveUpdateTransfers(s: WriteServices, budgetId: string, items: Array<{ body: SaveTransactionBody; transferAccountId: string | null; before: Transaction }>): Promise<void> {
  if (!items.some((i) => i.transferAccountId)) return;
  const { accounts } = await api.listAccounts(s.ynab, budgetId);
  const byId = new Map(accounts.map((a) => [a.id, a] as const));
  for (const item of items) {
    if (!item.transferAccountId) continue;
    const target = byId.get(item.transferAccountId);
    const sourceId = item.body.account_id ?? item.before.account_id;
    if (!target || target.deleted || target.closed || !target.transfer_payee_id) throw new InputError(`transfer_account_id ${item.transferAccountId} is not an open account in this plan.`);
    if (target.id === sourceId) throw new InputError("An account cannot transfer to itself.");
    item.body.payee_id = target.transfer_payee_id;
  }
}

export const updateTransaction = defineMutation({
  name: "update_transaction",
  title: "Update transaction",
  description:
    "Change fields of one transaction by exact ID (account, date, amount, payee, category, memo, cleared, approved, flag), or turn a non-split transaction into a split with subtransactions. Changes YNAB ignores on existing splits are refused. Previous values are journaled for undo_operation. Supports dry_run/preview_token.",
  input: object({
    budget_id: budgetIdWrite(),
    transaction_id: id("Exact transaction UUID."),
    ...updateFieldSchemas,
    subtransactions: subtransactionItems.optional(),
    ...previewFields,
  }),
  idempotent: true,
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const transactionId = exactId("transaction", input.transaction_id);
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const hasSplit = input.subtransactions !== undefined;
    const { body, transferAccountId, changed } = prepareUpdate(input, digits, s.now(), "transaction", hasSplit);
    const before = await api.getTransaction(s.ynab, budgetId, transactionId);
    if (before.deleted) throw new SafetyError(`Transaction ${transactionId} is deleted.`);
    if (hasSplit) {
      if (body.category_id) throw new InputError("A split has no category of its own; put category_id on each split line.");
      const account = await api.getAccount(s.ynab, budgetId, body.account_id ?? before.account_id);
      if (!account.on_budget) throw new SafetyError(`Splits are not allowed on tracking account "${account.name}".`);
      if (before.transfer_account_id || transferAccountId) throw new SafetyError("A transfer cannot be turned into a split here; split lines would lose the transfer.");
      checkSplitRules(before, { subtransactions: [] }, "transaction");
      body.subtransactions = validateSubtransactions(input.subtransactions ?? [], body.amount ?? before.amount, digits, "transaction.subtransactions");
      body.category_id = null;
      changed.push("category_id", "subtransactions");
    }
    if (!hasSplit) checkSplitRules(before, body, "transaction");
    await resolveUpdateTransfers(s, budgetId, [{ body, transferAccountId, before }]);
    const request = { id: transactionId, ...body };
    const canUndo = !hasSplit;
    return runWrite(s, input, {
      tool: "update_transaction",
      budget_id: budgetId,
      summary: `Update transaction ${transactionId} (${describeAmount(before.amount, digits, currency.iso_code)} on ${before.date}, ${before.payee_name ?? "no payee"}): ${[...changed, ...(body.payee_name ? ["payee_name"] : [])].join(", ")}.`,
      requests: [{ method: "PATCH", path: ynabPath`/plans/${budgetId}/transactions`, body: { transactions: [request] } }],
      state: snapshotFields(before),
      details: { before: formatTransaction(before, digits) },
      finish: ([response]) => {
        const txn = transactionFromResponse(response);
        return { transaction: formatTransaction(txn, digits), raw: txn };
      },
      verify: (result) => fieldMismatches(requestedFields(body), result.raw),
      journal: (result) => ({
        budget_id: budgetId,
        tool: "update_transaction",
        summary: `Updated transaction ${transactionId} (${changed.join(", ")}).`,
        undo: canUndo ? { type: "restore_transactions", rows: [{ id: transactionId, restore: restoreFor(before, changed), expected: expectedFor(result.raw, changed) }] } : null,
        before: formatTransaction(before, digits),
        after: result.transaction,
        ...(canUndo ? {} : { note: "Turning a transaction into a split cannot be reversed through YNAB's API." }),
      }),
    }).then(stripRaw);
  },
});

const sharedChangeFields = {
  category_id: updateFieldSchemas.category_id,
  memo: updateFieldSchemas.memo,
  cleared: updateFieldSchemas.cleared,
  approved: updateFieldSchemas.approved,
  flag_color: updateFieldSchemas.flag_color,
  payee_id: updateFieldSchemas.payee_id,
  date: updateFieldSchemas.date,
};

type BulkItem = UpdateFields & { transaction_id: string };

export const updateTransactions = defineMutation({
  name: "update_transactions",
  title: "Update transactions (bulk)",
  description: `Update up to ${LIMITS.maxBatchSize} transactions by exact ID in one request. Either give transaction_ids plus one set of changes for all (batch approve, clear, categorize, flag, memo, payee, date), or items with per-transaction changes. Previous values are journaled for undo_operation. Supports dry_run/preview_token.`,
  input: object({
    budget_id: budgetIdWrite(),
    transaction_ids: typed<string[]>({ type: "array", items: { type: "string" }, minItems: 1, maxItems: LIMITS.maxBatchSize, description: "Exact transaction UUIDs to apply `changes` to." }).optional(),
    changes: object(sharedChangeFields).optional(),
    items: typed<BulkItem[]>({
      type: "array",
      minItems: 1,
      maxItems: LIMITS.maxBatchSize,
      description: "Per-transaction changes: transaction_id plus any of account_id, date, amount, payee_id, payee_name, transfer_account_id, category_id, memo, cleared, approved, flag_color.",
      items: { type: "object", required: ["transaction_id"] },
    }).optional(),
    ...previewFields,
  }),
  idempotent: true,
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const byIds = input.transaction_ids !== undefined || input.changes !== undefined;
    if (byIds === (input.items !== undefined)) throw new InputError("Give either transaction_ids with changes, or items.");
    let items: BulkItem[];
    if (byIds) {
      if (!input.transaction_ids || !input.changes) throw new InputError("transaction_ids and changes go together.");
      items = input.transaction_ids.map((transactionId) => ({ ...(input.changes as UpdateFields), transaction_id: transactionId }));
    } else {
      items = [...(input.items as BulkItem[])];
      items.forEach((item, index) => assertKnownKeys(item, ["transaction_id", ...Object.keys(updateFieldSchemas)], `items[${index}]`));
    }
    if (items.length === 0) throw new InputError("Nothing to update.");
    if (items.length > LIMITS.maxBatchSize) throw new SafetyError(`At most ${LIMITS.maxBatchSize} transactions per call.`);
    const ids = items.map((item, index) => exactId("transaction", item.transaction_id, `items[${index}].transaction_id`));
    if (new Set(ids).size !== ids.length) throw new InputError("A transaction appears twice in the batch.");
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const prepared = items.map((item, index) => {
      const { transaction_id: _id, ...fields } = item;
      return prepareUpdate(fields, digits, s.now(), `items[${index}]`);
    });
    const before = await fetchByIds(s.ynab, budgetId, ids, s.now());
    const work = prepared.map((p, index) => {
      const txn = before.get(ids[index] as string) as Transaction;
      checkSplitRules(txn, p.body, `items[${index}]`);
      return { ...p, before: txn };
    });
    await resolveUpdateTransfers(s, budgetId, work);
    const amounts = work.filter((w) => w.body.amount !== undefined).map((w) => w.body.amount as number);
    if (amounts.length > 0) assertBatchTotal(amounts, digits);
    const requests = work.map((w, index) => ({ id: ids[index] as string, ...w.body }));
    return runWrite(s, input, {
      tool: "update_transactions",
      budget_id: budgetId,
      summary: `Update ${work.length} transactions (${[...new Set(work.flatMap((w) => w.changed))].join(", ")}).`,
      requests: [{ method: "PATCH", path: ynabPath`/plans/${budgetId}/transactions`, body: { transactions: requests } }],
      state: work.map((w) => snapshotFields(w.before)),
      details: { transactions: work.map((w) => ({ id: w.before.id, date: w.before.date, amount: formatMilliunits(w.before.amount, digits), payee_name: w.before.payee_name ?? null, changes: w.changed })) },
      finish: ([response]) => {
        const data = (response as { data: api.SaveTransactionsResult }).data;
        const updated = data.transactions ?? (data.transaction ? [data.transaction] : []);
        return { transactions: updated.map((t) => formatTransaction(t, digits)), raws: updated };
      },
      verify: (result) => {
        const byId = new Map(result.raws.map((t) => [t.id, t] as const));
        return work.flatMap((w, index) => {
          const actual = byId.get(ids[index] as string);
          return actual ? fieldMismatches(requestedFields(w.body), actual) : [`${ids[index]}: missing from YNAB's response`];
        });
      },
      journal: (result) => {
        const byId = new Map(result.raws.map((t) => [t.id, t] as const));
        const rows = work.flatMap((w, index) => {
          const after = byId.get(ids[index] as string);
          return after ? [{ id: ids[index] as string, restore: restoreFor(w.before, w.changed), expected: expectedFor(after, w.changed) }] : [];
        });
        return {
          budget_id: budgetId,
          tool: "update_transactions",
          summary: `Updated ${rows.length} transactions (${[...new Set(work.flatMap((w) => w.changed))].join(", ")}).`,
          undo: rows.length > 0 ? { type: "restore_transactions", rows } : null,
          before: work.map((w) => snapshotFields(w.before)),
        };
      },
    }).then(stripRaw);
  },
});

export const deleteTransaction = defineMutation({
  name: "delete_transaction",
  title: "Delete transaction (needs approval)",
  description:
    "Delete one transaction by exact ID. Always asks a person to approve. Show the transaction (get_transaction) to the user first. The full transaction is journaled, so undo_operation can recreate it (with a new ID and without its bank-import link).",
  input: object({ budget_id: budgetIdWrite(), transaction_id: id("Exact transaction UUID.") }),
  destructive: true,
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const transactionId = exactId("transaction", input.transaction_id);
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const before = await api.getTransaction(s.ynab, budgetId, transactionId);
    if (before.deleted) throw new SafetyError(`Transaction ${transactionId} is already deleted.`);
    const label = `${describeAmount(before.amount, digits, currency.iso_code)} on ${before.date} (${before.payee_name ?? "no payee"})`;
    return runWrite(s, {}, {
      tool: "delete_transaction",
      budget_id: budgetId,
      summary: `Delete transaction ${transactionId}: ${label}.`,
      requests: [{ method: "DELETE", path: ynabPath`/plans/${budgetId}/transactions/${transactionId}` }],
      finish: () => ({ deleted_transaction: formatTransaction(before, digits) }),
      journal: () => ({
        budget_id: budgetId,
        tool: "delete_transaction",
        summary: `Deleted transaction ${transactionId}: ${label}.`,
        undo: { type: "recreate_transaction", original_id: transactionId, body: recreateBody(before) },
        before: formatTransaction(before, digits),
        note: before.import_id || before.matched_transaction_id ? "Recreating gives a new ID without the original bank-import link." : undefined,
      }),
    });
  },
});

export const transactionWriteTools = [createTransaction, createTransactions, updateTransaction, updateTransactions, deleteTransaction];
