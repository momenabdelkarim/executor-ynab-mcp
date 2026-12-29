/**
 * Transaction write tools. Exact IDs only, payees included: a transaction names its payee by
 * payee_id or, for a transfer, by transfer_account_id, never by name. Amounts are exact decimals
 * in the plan's currency; `import_id` is never generated (omit it for manual entries so they match
 * a later bank import) and is validated to YNAB's 36-character limit when given. Creates without
 * an import_id are protected against accidental repeats by duplicate receipts. Only
 * delete_transaction needs approval.
 *
 * Transaction IDs (only those) may be a plain UUID or YNAB's dated form `<uuid>_YYYY-MM-DD`, which a
 * recurring schedule gives the transactions it posts. A dated ID is sent verbatim, and only after
 * YNAB returns it as a real, non-deleted transaction with that exact ID; an upcoming occurrence
 * (only a preview of the schedule) is refused with a pointer to the scheduled-transaction tools,
 * and nothing here ever edits or deletes a schedule.
 */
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
  isDatedTransactionId,
  oneOf,
  optionalExactId,
  refusePayeeName,
  strictBoolean,
  transactionDate,
  writeBudgetId,
  writeTransactionId,
} from "../core/validate.ts";
import type { WriteServices } from "../services.ts";
import { receiptKey, recentReceiptStatus } from "../store/receipts.ts";
import type { TransactionFields } from "../undo/types.ts";
import * as api from "../ynab/api.ts";
import { ynabPath } from "../ynab/client.ts";
import { describeAmount, formatTransaction } from "../ynab/format.ts";
import {
  assertKnownKeys,
  bodyExposure,
  checkAccounts,
  fetchByIds,
  fieldMismatches,
  getTransactionForWrite,
  guardFields,
  prepareNewTransaction,
  receiptFields,
  recreateBody,
  resolveTransfers,
  restorable,
  savedTransactions,
  snapshotFields,
  splitMismatches,
  validateSubtransactions,
  type NewTransactionInput,
  type PreparedTransaction,
} from "../ynab/transactions.ts";
import type { Account, SaveTransactionBody, Transaction } from "../ynab/types.ts";
import { defineMutation } from "./define.ts";
import {
  amount,
  array,
  boolean,
  budgetIdWrite,
  date,
  enumOf,
  id,
  nullableEnum,
  nullableId,
  nullableText,
  object,
  string,
  subtransactionItems,
  text,
  writeInput,
} from "./schemas.ts";
import { runApprovedWrite, runWrite, stripRaw } from "./write.ts";

const newTransactionFields = {
  account_id: id("Exact account UUID."),
  date: date("Transaction date (not in the future; use create_scheduled_transaction for that)."),
  amount: amount("Signed amount: negative for an outflow, positive for an inflow."),
  payee_id: id("Exact payee UUID. Required unless transfer_account_id is given. For a payee that does not exist yet, call create_payee first and use its ID.").optional(),
  transfer_account_id: id("Exact UUID of the account on the other side of a transfer (instead of payee_id).").optional(),
  category_id: id("Exact category UUID. Omit for transfers between on-budget accounts and for splits.").optional(),
  memo: text(500, "Memo.").optional(),
  cleared: enumOf(CLEARED_STATUSES, "Default uncleared, so a later bank import can match it.").optional(),
  approved: boolean({ description: "true or false (a JSON boolean). Defaults to unapproved (YNAB's default), so it shows for review in YNAB." }).optional(),
  flag_color: enumOf(FLAG_COLORS, "Flag color.").optional(),
  import_id: text(
    36,
    "Optional, max 36 characters (letters, digits, : - _ .). Omit for manual entries that should match a later bank import; a set import_id marks the transaction as imported.",
  ).optional(),
  subtransactions: subtransactionItems.optional(),
};

const NEW_TRANSACTION_KEYS = Object.keys(newTransactionFields);

const TRANSACTION_ID_HELP =
  "Exact transaction ID: a UUID, or the dated ID <uuid>_YYYY-MM-DD of a transaction a recurring schedule has already posted (sent verbatim). An upcoming scheduled occurrence is refused; use the scheduled-transaction tools for those.";

const allowDuplicate = boolean({
  description: "Create even if an identical transaction was created in the last 15 minutes (only after checking it is really a separate transaction). Part of the preview: pass the same value to preview and execute.",
}).optional();

type TxnItem = NewTransactionInput;

function transactionFromResponse(response: unknown): Transaction {
  const data = (response as { data: { transaction?: Transaction; transactions?: Transaction[] } }).data;
  const txn = data.transaction ?? data.transactions?.[0];
  if (!txn || typeof txn.id !== "string") throw new Error("YNAB returned no transaction in a successful response.");
  return txn;
}

/** The fields a create or update asked for, in the shape snapshots use. */
function requestedFields(body: SaveTransactionBody, transferAccountId: string | null = null): TransactionFields {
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
  if (body.import_id !== undefined) out.import_id = body.import_id;
  if (transferAccountId) out.transfer_account_id = transferAccountId;
  return out;
}

/** Every requested field, split lines included, against what YNAB returned. */
function createMismatches(prepared: PreparedTransaction, actual: Transaction): string[] {
  return [...fieldMismatches(requestedFields(prepared.body, prepared.transferAccountId), actual), ...splitMismatches(prepared.body.subtransactions, actual)];
}

/**
 * Pair each transaction YNAB created with the one requested and compare every field. Transactions
 * YNAB skipped as duplicate import_ids are expected to be missing.
 */
export function bulkCreateMismatches(prepared: readonly PreparedTransaction[], created: readonly Transaction[], duplicateImportIds: readonly string[]): string[] {
  const issues: string[] = [];
  const skipped = new Set(duplicateImportIds);
  const open = prepared.map((p, index) => ({ p, index })).filter(({ p }) => !(p.body.import_id && skipped.has(p.body.import_id)));
  const used = new Set<number>();
  const sameKey = (p: PreparedTransaction, t: Transaction) => p.body.account_id === t.account_id && p.body.date === t.date && p.body.amount === t.amount;
  for (const t of created) {
    const exact = open.find(({ p, index }) => !used.has(index) && sameKey(p, t) && createMismatches(p, t).length === 0);
    if (exact) {
      used.add(exact.index);
      continue;
    }
    const loose = open.find(({ p, index }) => !used.has(index) && sameKey(p, t));
    if (loose) {
      used.add(loose.index);
      issues.push(...createMismatches(loose.p, t).map((m) => `transactions[${loose.index}] ${m}`));
    } else {
      issues.push(`${t.id}: YNAB created a transaction that matches none requested (${t.date}, ${t.amount} milliunits in account ${t.account_id})`);
    }
  }
  for (const { p, index } of open) {
    if (!used.has(index)) issues.push(`transactions[${index}] (${p.body.date}, ${p.body.amount} milliunits): missing from YNAB's response`);
  }
  return issues;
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

/**
 * Existing transactions that look like each new one (same account and amount, within three days),
 * from one read. Their IDs are part of the preview, so a duplicate that appears between preview
 * and execute invalidates it.
 */
async function duplicateCandidates(s: WriteServices, budgetId: string, bodies: readonly SaveTransactionBody[]): Promise<Transaction[][]> {
  const dates = bodies.map((b) => b.date as string).sort();
  const since = addDays(dates[0] as string, -3);
  const accounts = new Set(bodies.map((b) => b.account_id as string));
  const scope: api.TransactionScope = accounts.size === 1 ? { kind: "account", id: [...accounts][0] as string } : { kind: "plan" };
  const { transactions } = await api.listTransactions(s.ynab, budgetId, scope, { since_date: since });
  return bodies.map((body) =>
    transactions
      .filter((t) => !t.deleted && t.account_id === body.account_id && t.amount === body.amount && t.date >= addDays(body.date as string, -3) && t.date <= addDays(body.date as string, 3))
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, 5),
  );
}

function duplicateWarnings(candidates: Transaction[][], digits: number): string[] {
  return candidates.flatMap((list, index) =>
    list.map((t) => `Possible duplicate${candidates.length > 1 ? ` of transactions[${index}]` : ""}: ${t.id} on ${t.date} for ${formatMilliunits(t.amount, digits)} (${t.payee_name ?? "no payee"}).`),
  );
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
    "Create one transaction (or a split with subtransactions, or a transfer with transfer_account_id) using exact IDs: payee_id or transfer_account_id is required, never a payee name. Amount is a signed decimal in the plan's currency. Omit import_id for manual entries. An identical create within 15 minutes is refused unless allow_duplicate. Journaled: undo_create_by_delete can remove it. Call with mode \"preview\", then mode \"execute\" with the preview_token.",
  input: writeInput({ budget_id: budgetIdWrite(), ...newTransactionFields, allow_duplicate: allowDuplicate }),
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const allowDup = strictBoolean(input.allow_duplicate, "allow_duplicate") === true;
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const { prepared, accounts } = await prepareCreates(s, budgetId, [input], digits, "transaction");
    const item = prepared[0] as PreparedTransaction;
    const body = item.body;
    const account = accounts.get(body.account_id as string);
    const receipts = body.import_id ? [] : [await receiptKey(s.owner, budgetId, receiptFields(body))];
    const candidates = await duplicateCandidates(s, budgetId, [body]);
    const label = describeAmount(body.amount as number, digits, currency.iso_code);
    return runWrite(s, input, {
      tool: "create_transaction",
      budget_id: budgetId,
      summary: `Create ${label} in "${account?.name ?? body.account_id}" on ${body.date}${body.subtransactions ? ` split into ${body.subtransactions.length} lines` : ""}.`,
      requests: [{ method: "POST", path: ynabPath`/plans/${budgetId}/transactions`, body: { transaction: body } }],
      state: { duplicate_candidates: candidates.map((list) => list.map((t) => t.id)), recent_receipts: recentReceiptStatus(s.sql, s.owner, s.now(), receipts) },
      safety: { allow_duplicate: allowDup },
      details: { account_name: account?.name ?? null, amount: formatMilliunits(body.amount as number, digits), currency: currency.iso_code, import_id: body.import_id ?? null },
      warnings: duplicateWarnings(candidates, digits),
      receipts,
      finish: ([response]) => {
        const txn = transactionFromResponse(response);
        return { transaction: formatTransaction(txn, digits), raw: txn };
      },
      verify: (result) => createMismatches(item, result.raw),
      journal: (result) => ({
        budget_id: budgetId,
        tool: "create_transaction",
        summary: `Created ${label} on ${body.date} in "${account?.name ?? body.account_id}" (${result.raw.id}).`,
        undo: { type: "delete_transactions", rows: [{ id: result.raw.id, expected: snapshotFields(result.raw) }] },
        after: { id: result.raw.id, ...snapshotFields(result.raw) },
      }),
    }).then(stripRaw);
  },
});

const newTransactionItem = object(newTransactionFields);

export const createTransactions = defineMutation({
  name: "create_transactions",
  title: "Create transactions (bulk)",
  description: `Create up to ${LIMITS.maxBatchSize} transactions in one request, each validated like create_transaction (exact payee_id or transfer_account_id required). The batch's total exposure is capped, counting split lines by absolute amount. Every created transaction is checked field by field against the request. Duplicate import_ids are reported, not created. Journaled as one entry: undo_create_by_delete removes them all. Call with mode "preview", then mode "execute" with the preview_token.`,
  input: writeInput({
    budget_id: budgetIdWrite(),
    transactions: array(newTransactionItem, {
      minItems: 1,
      maxItems: LIMITS.maxBatchSize,
      description: "Transactions, each with exactly the fields of create_transaction (account_id, date, amount, payee_id | transfer_account_id, category_id, memo, cleared, approved, flag_color, import_id, subtransactions). Unknown fields are refused.",
    }),
    allow_duplicate: allowDuplicate,
  }),
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const allowDup = strictBoolean(input.allow_duplicate, "allow_duplicate") === true;
    if (!Array.isArray(input.transactions) || input.transactions.length === 0) throw new InputError("transactions must list at least one transaction.");
    if (input.transactions.length > LIMITS.maxBatchSize) throw new SafetyError(`At most ${LIMITS.maxBatchSize} transactions per call.`);
    input.transactions.forEach((item, index) => {
      if (typeof item === "object" && item !== null) refusePayeeName(item, `transactions[${index}]`);
      assertKnownKeys(item, NEW_TRANSACTION_KEYS, `transactions[${index}]`);
    });
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const { prepared } = await prepareCreates(s, budgetId, input.transactions, digits, "transactions");
    const bodies = prepared.map((p) => p.body);
    assertBatchTotal(bodies.map(bodyExposure), digits);
    const importIds = bodies.map((b) => b.import_id).filter((x): x is string => !!x);
    if (new Set(importIds).size !== importIds.length) throw new InputError("Two transactions in the batch share an import_id.");
    const receipts = await Promise.all(bodies.filter((b) => !b.import_id).map((b) => receiptKey(s.owner, budgetId, receiptFields(b))));
    if (new Set(receipts).size !== receipts.length && !allowDup) {
      throw new SafetyError("The batch contains identical transactions. If they really are separate, pass allow_duplicate: true.");
    }
    const uniqueReceipts = [...new Set(receipts)];
    const candidates = await duplicateCandidates(s, budgetId, bodies);
    const total = bodies.reduce((sum, b) => sum + (b.amount as number), 0);
    return runWrite(s, input, {
      tool: "create_transactions",
      budget_id: budgetId,
      summary: `Create ${bodies.length} transactions totalling ${describeAmount(total, digits, currency.iso_code)}.`,
      requests: [{ method: "POST", path: ynabPath`/plans/${budgetId}/transactions`, body: { transactions: bodies } }],
      state: { duplicate_candidates: candidates.map((list) => list.map((t) => t.id)), recent_receipts: recentReceiptStatus(s.sql, s.owner, s.now(), uniqueReceipts) },
      safety: { allow_duplicate: allowDup },
      warnings: duplicateWarnings(candidates, digits),
      receipts: uniqueReceipts,
      finish: ([response]) => {
        // Rows neither returned nor reported as duplicate import IDs make the outcome uncertain.
        const { transactions: created, duplicateImportIds } = savedTransactions(response, { count: bodies.length, importIds: bodies.map((b) => b.import_id) });
        return { transactions: created.map((t) => formatTransaction(t, digits)), duplicate_import_ids: duplicateImportIds, raws: created };
      },
      verify: (result) => bulkCreateMismatches(prepared, result.raws, result.duplicate_import_ids),
      journal: (result) =>
        result.raws.length === 0
          ? null
          : {
              budget_id: budgetId,
              tool: "create_transactions",
              summary: `Created ${result.raws.length} transactions totalling ${describeAmount(result.raws.reduce((sum, t) => sum + t.amount, 0), digits, currency.iso_code)}.`,
              undo: { type: "delete_transactions", rows: result.raws.map((t) => ({ id: t.id, expected: snapshotFields(t) })) },
              after: result.raws.map((t) => ({ id: t.id, ...snapshotFields(t) })),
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
  payee_id: id("New exact payee UUID. For a payee that does not exist yet, call create_payee first.").optional(),
  transfer_account_id: id("Make it a transfer to this exact account UUID.").optional(),
  category_id: nullableId("New exact category UUID (null to uncategorize).").optional(),
  memo: nullableText(500, "New memo (null clears it).").optional(),
  cleared: enumOf(CLEARED_STATUSES, "New cleared status.").optional(),
  approved: boolean({ description: "Approve (true) or unapprove (false). A JSON boolean." }).optional(),
  flag_color: nullableEnum(FLAG_COLORS, "New flag color (null or empty clears the flag).").optional(),
};

/** Validate update fields into a sparse PATCH body. Transfers are resolved later. */
function prepareUpdate(fields: UpdateFields, digits: number, now: number, at: string, allowEmpty = false): { body: SaveTransactionBody; transferAccountId: string | null; changed: string[] } {
  refusePayeeName(fields, at);
  const body: SaveTransactionBody = {};
  if (fields.account_id !== undefined) body.account_id = exactId("account", fields.account_id, `${at}.account_id`);
  if (fields.date !== undefined) body.date = transactionDate(fields.date, now, `${at}.date`);
  if (fields.amount !== undefined) body.amount = toMilliunits(fields.amount, digits, { field: `${at}.amount` });
  const payeeId = optionalExactId("payee", fields.payee_id, `${at}.payee_id`);
  const transferAccountId = optionalExactId("transfer account", fields.transfer_account_id, `${at}.transfer_account_id`) ?? null;
  if (payeeId && transferAccountId) throw new InputError(`${at}: give payee_id or transfer_account_id, not both.`);
  if (payeeId) body.payee_id = payeeId;
  if (fields.category_id !== undefined) body.category_id = optionalExactId("category", fields.category_id, `${at}.category_id`) ?? null;
  if (fields.memo !== undefined) body.memo = boundedText(fields.memo, `${at}.memo`, 500) ?? null;
  if (fields.cleared !== undefined) body.cleared = oneOf(CLEARED_STATUSES, fields.cleared, `${at}.cleared`);
  const approved = strictBoolean(fields.approved, `${at}.approved`);
  if (approved !== undefined) body.approved = approved;
  const flag = flagColor(fields.flag_color);
  if (flag !== undefined) body.flag_color = flag;
  const changed = Object.keys(body);
  if (transferAccountId) changed.push("payee_id");
  if (!allowEmpty && changed.length === 0) throw new InputError(`${at}: give at least one field to change.`);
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

function pick(snapshot: TransactionFields, keys: readonly string[]): TransactionFields {
  const out: TransactionFields = {};
  for (const key of keys) {
    if (key in snapshot) (out as Record<string, unknown>)[key] = (snapshot as Record<string, unknown>)[key];
  }
  return out;
}

/** The previous values of the changed fields (only ones an undo may write back). */
function restoreFor(before: Transaction, changed: string[]): TransactionFields {
  return restorable(pick(snapshotFields(before), changed));
}

/** What an undo must find: the changed fields as the update left them, plus every link and split field. */
function expectedFor(after: Transaction, changed: string[]): TransactionFields {
  return { ...restorable(pick(snapshotFields(after), changed)), ...guardFields(after) };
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
    "Change fields of one transaction by exact ID (account, date, amount, payee_id or transfer_account_id, category, memo, cleared, approved, flag), or turn a non-split transaction into a split with subtransactions. The ID may be a UUID or the dated ID (<uuid>_YYYY-MM-DD) of a transaction a schedule has posted; an upcoming scheduled occurrence is refused (use update_scheduled_transaction). Changes YNAB ignores on existing splits are refused. Previous values are journaled for undo_operation. Call with mode \"preview\", then mode \"execute\" with the preview_token.",
  input: writeInput({
    budget_id: budgetIdWrite(),
    transaction_id: id(TRANSACTION_ID_HELP),
    ...updateFieldSchemas,
    subtransactions: subtransactionItems.optional(),
  }),
  idempotent: true,
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const transactionId = writeTransactionId(input.transaction_id);
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const hasSplit = input.subtransactions !== undefined;
    const { body, transferAccountId, changed } = prepareUpdate(input, digits, s.now(), "transaction", hasSplit);
    const before = await getTransactionForWrite(s.ynab, budgetId, transactionId);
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
      summary: `Update transaction ${transactionId} (${describeAmount(before.amount, digits, currency.iso_code)} on ${before.date}, ${before.payee_name ?? "no payee"}): ${changed.join(", ")}.`,
      requests: [{ method: "PATCH", path: ynabPath`/plans/${budgetId}/transactions`, body: { transactions: [request] } }],
      state: snapshotFields(before),
      details: { before: formatTransaction(before, digits) },
      finish: ([response]) => {
        const { transactions } = savedTransactions(response, { count: 1, ids: [transactionId] });
        const txn = transactions[0] as Transaction;
        return { transaction: formatTransaction(txn, digits), raw: txn };
      },
      verify: (result) => [...fieldMismatches(requestedFields(body, transferAccountId), result.raw), ...splitMismatches(body.subtransactions, result.raw)],
      journal: (result) => ({
        budget_id: budgetId,
        tool: "update_transaction",
        summary: `Updated transaction ${transactionId} (${changed.join(", ")}).`,
        undo: canUndo ? { type: "restore_transactions", rows: [{ id: transactionId, restore: restoreFor(before, changed), expected: expectedFor(result.raw, changed) }] } : null,
        before: { id: before.id, ...snapshotFields(before) },
        after: { id: result.raw.id, ...snapshotFields(result.raw) },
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

const bulkUpdateItem = object({ transaction_id: id(TRANSACTION_ID_HELP), ...updateFieldSchemas });

export const updateTransactions = defineMutation({
  name: "update_transactions",
  title: "Update transactions (bulk)",
  description: `Update up to ${LIMITS.maxBatchSize} transactions by exact ID in one request (UUIDs, or dated <uuid>_YYYY-MM-DD IDs of transactions a schedule has posted; upcoming scheduled occurrences are refused). Either give transaction_ids plus one set of changes for all (batch approve, clear, categorize, flag, memo, payee_id, date), or items with per-transaction changes. Previous and new values are journaled for undo_operation. Call with mode "preview", then mode "execute" with the preview_token.`,
  input: writeInput({
    budget_id: budgetIdWrite(),
    transaction_ids: array(string({ minLength: 1 }), { minItems: 1, maxItems: LIMITS.maxBatchSize, description: "Exact transaction IDs to apply `changes` to: UUIDs, or dated <uuid>_YYYY-MM-DD IDs of posted scheduled transactions." }).optional(),
    changes: object(sharedChangeFields).optional(),
    items: array(bulkUpdateItem, {
      minItems: 1,
      maxItems: LIMITS.maxBatchSize,
      description: "Per-transaction changes: transaction_id plus any of account_id, date, amount, payee_id, transfer_account_id, category_id, memo, cleared, approved, flag_color. Unknown fields are refused.",
    }).optional(),
  }),
  idempotent: true,
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const byIds = input.transaction_ids !== undefined || input.changes !== undefined;
    if (byIds === (input.items !== undefined)) throw new InputError("Give either transaction_ids with changes, or items.");
    let items: BulkItem[];
    if (byIds) {
      if (!input.transaction_ids || !input.changes) throw new InputError("transaction_ids and changes go together.");
      refusePayeeName(input.changes, "changes");
      assertKnownKeys(input.changes, Object.keys(sharedChangeFields), "changes");
      items = input.transaction_ids.map((transactionId) => ({ ...(input.changes as UpdateFields), transaction_id: transactionId }));
    } else {
      items = [...(input.items as BulkItem[])];
      items.forEach((item, index) => {
        if (typeof item === "object" && item !== null) refusePayeeName(item, `items[${index}]`);
        assertKnownKeys(item, ["transaction_id", ...Object.keys(updateFieldSchemas)], `items[${index}]`);
      });
    }
    if (items.length === 0) throw new InputError("Nothing to update.");
    if (items.length > LIMITS.maxBatchSize) throw new SafetyError(`At most ${LIMITS.maxBatchSize} transactions per call.`);
    const ids = items.map((item, index) => writeTransactionId(item.transaction_id, byIds ? `transaction_ids[${index}]` : `items[${index}].transaction_id`));
    if (new Set(ids.map((id) => id.toLowerCase())).size !== ids.length) throw new InputError("A transaction appears twice in the batch.");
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
    const amounts = work.filter((w) => w.body.amount !== undefined).map((w) => bodyExposure(w.body));
    if (amounts.length > 0) assertBatchTotal(amounts, digits);
    const requests = work.map((w, index) => ({ id: ids[index] as string, ...w.body }));
    const changedFields = [...new Set(work.flatMap((w) => w.changed))].join(", ");
    return runWrite(s, input, {
      tool: "update_transactions",
      budget_id: budgetId,
      summary: `Update ${work.length} transactions (${changedFields}).`,
      requests: [{ method: "PATCH", path: ynabPath`/plans/${budgetId}/transactions`, body: { transactions: requests } }],
      state: work.map((w) => snapshotFields(w.before)),
      details: { transactions: work.map((w) => ({ id: w.before.id, date: w.before.date, amount: formatMilliunits(w.before.amount, digits), payee_name: w.before.payee_name ?? null, changes: w.changed })) },
      finish: ([response]) => {
        // Every requested row must come back, or the outcome is uncertain.
        const { transactions: updated } = savedTransactions(response, { count: ids.length, ids });
        return { transactions: updated.map((t) => formatTransaction(t, digits)), raws: updated };
      },
      verify: (result) => {
        const byId = new Map(result.raws.map((t) => [t.id, t] as const));
        return work.flatMap((w, index) => {
          const actual = byId.get(ids[index] as string);
          return actual ? fieldMismatches(requestedFields(w.body, w.transferAccountId), actual) : [`${ids[index]}: missing from YNAB's response`];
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
          summary: `Updated ${rows.length} transactions (${changedFields}).`,
          undo: rows.length > 0 ? { type: "restore_transactions", rows } : null,
          before: work.map((w) => ({ id: w.before.id, ...snapshotFields(w.before) })),
          after: result.raws.map((t) => ({ id: t.id, ...snapshotFields(t) })),
        };
      },
    }).then(stripRaw);
  },
});

/** What an undo of a delete cannot bring back, for the journal entry. */
function deleteNote(transactionId: string, before: Transaction): string | undefined {
  const notes: string[] = [];
  if (isDatedTransactionId(transactionId)) {
    notes.push(`Recreating gives a new plain transaction ID, not ${transactionId}, and the recreated transaction is not tied to the scheduled transaction that posted it.`);
  }
  if (before.import_id || before.matched_transaction_id) notes.push("Recreating gives a new ID without the original bank-import link.");
  return notes.length > 0 ? notes.join(" ") : undefined;
}

export const deleteTransaction = defineMutation({
  name: "delete_transaction",
  title: "Delete transaction (needs approval)",
  description:
    "Delete one transaction by exact ID: a UUID, or the dated ID (<uuid>_YYYY-MM-DD) of a transaction a schedule has posted. An upcoming scheduled occurrence is refused (this never deletes a schedule; use delete_scheduled_transaction). Always asks a person to approve. Show the transaction (get_transaction) to the user first. The full transaction is journaled, so undo_operation can recreate it, always with a new plain ID (never the original or dated ID), without its bank-import link and not tied to any schedule.",
  input: object({ budget_id: budgetIdWrite(), transaction_id: id(TRANSACTION_ID_HELP) }),
  destructive: true,
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const transactionId = writeTransactionId(input.transaction_id);
    const currency = await s.currency(budgetId);
    const digits = currency.decimal_digits;
    const before = await getTransactionForWrite(s.ynab, budgetId, transactionId);
    if (before.deleted) throw new SafetyError(`Transaction ${transactionId} is already deleted.`);
    const label = `${describeAmount(before.amount, digits, currency.iso_code)} on ${before.date} (${before.payee_name ?? "no payee"})`;
    return runApprovedWrite(s, {
      tool: "delete_transaction",
      budget_id: budgetId,
      summary: `Delete transaction ${transactionId}: ${label}.`,
      requests: [{ method: "DELETE", path: ynabPath`/plans/${budgetId}/transactions/${transactionId}` }],
      finish: ([response]) => {
        const deleted = (response as { data?: { transaction?: Transaction } } | null)?.data?.transaction;
        if (!deleted || typeof deleted !== "object" || deleted.id !== transactionId || deleted.deleted !== true) {
          throw new Error(`YNAB's response does not confirm that transaction ${transactionId} was deleted.`);
        }
        return { deleted_transaction: formatTransaction(before, digits), raw: deleted };
      },
      verify: (result) =>
        result.raw.id === transactionId && result.raw.deleted === true ? [] : [`YNAB's response does not confirm that ${transactionId} was deleted`],
      journal: () => ({
        budget_id: budgetId,
        tool: "delete_transaction",
        summary: `Deleted transaction ${transactionId}: ${label}.`,
        undo: { type: "recreate_transaction", original_id: transactionId, body: recreateBody(before) },
        before: { id: before.id, ...snapshotFields(before) },
        note: deleteNote(transactionId, before),
      }),
    }).then(stripRaw);
  },
});

export const transactionWriteTools = [createTransaction, createTransactions, updateTransaction, updateTransactions, deleteTransaction];
