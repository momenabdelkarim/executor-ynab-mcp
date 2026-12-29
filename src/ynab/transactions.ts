/**
 * Shared transaction logic: validating new transactions and splits, reading transactions by
 * exact ID with few requests, snapshots for undo, and post-write verification.
 */
import { LIMITS } from "../config.ts";
import { canonicalJson } from "../core/canonical.ts";
import { InputError, SafetyError, YnabApiError } from "../core/errors.ts";
import { assertItemExposure, exposure, sumMilliunits, toMilliunits, type AmountInput } from "../core/money.ts";
import {
  CLEARED_STATUSES,
  addDays,
  boundedText,
  exactId,
  flagColor,
  importId,
  isDatedTransactionId,
  oneOf,
  optionalExactId,
  refusePayeeName,
  strictBoolean,
  todayUtc,
  transactionDate,
} from "../core/validate.ts";
import { GUARD_FIELDS, RESTORABLE_FIELDS, type SubtransactionSnapshot, type TransactionFields } from "../undo/types.ts";
import * as api from "./api.ts";
import type { YnabClient } from "./client.ts";
import type { Account, SaveSubTransactionBody, SaveTransactionBody, SubTransaction, Transaction } from "./types.ts";

export interface SubtransactionInput {
  amount: AmountInput;
  category_id?: string | null | undefined;
  payee_id?: string | null | undefined;
  memo?: string | null | undefined;
}

export interface NewTransactionInput {
  account_id: string;
  date: string;
  amount: AmountInput;
  payee_id?: string | null | undefined;
  transfer_account_id?: string | null | undefined;
  category_id?: string | null | undefined;
  memo?: string | null | undefined;
  cleared?: string | undefined;
  approved?: boolean | undefined;
  flag_color?: string | null | undefined;
  import_id?: string | null | undefined;
  subtransactions?: readonly SubtransactionInput[] | undefined;
}

/** A validated new transaction: the body to send, plus what still needs resolving. */
export interface PreparedTransaction {
  body: SaveTransactionBody;
  transferAccountId: string | null;
}

const SUBTRANSACTION_KEYS = ["amount", "category_id", "payee_id", "memo"] as const;

export function validateSubtransactions(subs: readonly SubtransactionInput[], parentAmount: number, digits: number, field: string): SaveSubTransactionBody[] {
  if (!Array.isArray(subs)) throw new InputError(`${field} must be a list of split lines.`);
  if (subs.length < 2) throw new InputError(`${field} needs at least two lines for a split.`);
  if (subs.length > LIMITS.maxSubtransactions) throw new SafetyError(`${field} has ${subs.length} lines; the limit is ${LIMITS.maxSubtransactions}.`);
  const lines = subs.map((sub, index) => {
    const at = `${field}[${index}]`;
    if (typeof sub === "object" && sub !== null && "payee_name" in sub) refusePayeeName(sub, at);
    assertKnownKeys(sub, SUBTRANSACTION_KEYS, at);
    const line: SaveSubTransactionBody = { amount: toMilliunits(sub.amount, digits, { field: `${at}.amount` }) };
    const categoryId = optionalExactId("category", sub.category_id, `${at}.category_id`);
    if (categoryId !== undefined) line.category_id = categoryId;
    const payeeId = optionalExactId("payee", sub.payee_id, `${at}.payee_id`);
    if (payeeId !== undefined) line.payee_id = payeeId;
    const memo = boundedText(sub.memo, `${at}.memo`, 500);
    if (memo !== undefined) line.memo = memo;
    return line;
  });
  const total = sumMilliunits(lines.map((l) => l.amount));
  if (total !== parentAmount) {
    throw new InputError(`${field} add up to ${total} milliunits but the transaction amount is ${parentAmount}. Split lines must sum exactly to the amount.`);
  }
  // Offsetting lines (+X and -X) net to zero but still move money; cap their absolute total.
  assertItemExposure(exposure(parentAmount, lines.map((l) => l.amount)), digits, field);
  return lines;
}

/** The money a transaction body moves: its amount, or its split lines' absolute total if larger. */
export function bodyExposure(body: SaveTransactionBody): bigint {
  return exposure(body.amount ?? 0, (body.subtransactions ?? []).map((l) => l.amount));
}

/**
 * Validate a new transaction. Only exact IDs are accepted; nothing is looked up by name. The payee
 * is required and must be an exact payee_id or a transfer_account_id.
 */
export function prepareNewTransaction(input: NewTransactionInput, digits: number, now: number, field = "transaction"): PreparedTransaction {
  refusePayeeName(input, field);
  const accountId = exactId("account", input.account_id, `${field}.account_id`);
  const date = transactionDate(input.date, now, `${field}.date`);
  const amount = toMilliunits(input.amount, digits, { field: `${field}.amount` });
  const body: SaveTransactionBody = { account_id: accountId, date, amount };

  const payeeId = optionalExactId("payee", input.payee_id, `${field}.payee_id`) ?? null;
  const transferAccountId = optionalExactId("transfer account", input.transfer_account_id, `${field}.transfer_account_id`) ?? null;
  if (payeeId && transferAccountId) throw new InputError(`${field}: give payee_id or transfer_account_id, not both.`);
  if (!payeeId && !transferAccountId) {
    throw new InputError(
      `${field}: give the exact payee_id (find it with search_payees; create a new payee with create_payee first) or transfer_account_id for a transfer.`,
    );
  }
  if (transferAccountId === accountId) throw new InputError(`${field}: an account cannot transfer to itself.`);
  if (payeeId) body.payee_id = payeeId;

  const categoryId = optionalExactId("category", input.category_id, `${field}.category_id`);
  if (input.subtransactions !== undefined) {
    if (categoryId) throw new InputError(`${field}: a split has no category of its own; put category_id on each split line.`);
    body.category_id = null;
    body.subtransactions = validateSubtransactions(input.subtransactions, amount, digits, `${field}.subtransactions`);
  } else if (categoryId !== undefined) {
    body.category_id = categoryId;
  }

  const memo = boundedText(input.memo, `${field}.memo`, 500);
  if (memo !== undefined) body.memo = memo;
  body.cleared = input.cleared === undefined ? "uncleared" : oneOf(CLEARED_STATUSES, input.cleared, `${field}.cleared`);
  const approved = strictBoolean(input.approved, `${field}.approved`);
  if (approved !== undefined) body.approved = approved;
  const flag = flagColor(input.flag_color);
  if (flag !== undefined) body.flag_color = flag;
  const imported = importId(input.import_id, `${field}.import_id`);
  if (imported !== undefined) body.import_id = imported;
  return { body, transferAccountId };
}

/** Resolve transfer destinations by exact account ID to their transfer payees. */
export async function resolveTransfers(client: YnabClient, budgetId: string, prepared: PreparedTransaction[]): Promise<Map<string, Account>> {
  const accounts = new Map<string, Account>();
  if (!prepared.some((p) => p.transferAccountId)) return accounts;
  const list = await api.listAccounts(client, budgetId);
  for (const account of list.accounts) accounts.set(account.id, account);
  for (const p of prepared) {
    if (!p.transferAccountId) continue;
    const target = accounts.get(p.transferAccountId);
    if (!target || target.deleted) throw new InputError(`transfer_account_id ${p.transferAccountId} is not an account in this plan.`);
    if (target.closed) throw new SafetyError(`Transfer target "${target.name}" is closed.`);
    if (!target.transfer_payee_id) throw new SafetyError(`Account "${target.name}" has no transfer payee; YNAB cannot transfer into it.`);
    p.body.payee_id = target.transfer_payee_id;
  }
  return accounts;
}

/** Check the source accounts exist, are open, and allow splits where used. */
export async function checkAccounts(client: YnabClient, budgetId: string, prepared: PreparedTransaction[], known: Map<string, Account>): Promise<Map<string, Account>> {
  const accounts = known.size > 0 ? known : new Map((await api.listAccounts(client, budgetId)).accounts.map((a) => [a.id, a] as const));
  for (const p of prepared) {
    const account = accounts.get(p.body.account_id as string);
    if (!account || account.deleted) throw new InputError(`account_id ${p.body.account_id} is not an account in this plan.`);
    if (account.closed) throw new SafetyError(`Account "${account.name}" is closed.`);
    if (p.body.subtransactions && !account.on_budget) throw new SafetyError(`Splits are not allowed on tracking account "${account.name}".`);
  }
  return accounts;
}

/** Live split lines, normalized and sorted by ID, for snapshots. */
export function subtransactionSnapshot(subs: readonly SubTransaction[] | undefined): SubtransactionSnapshot[] {
  return (subs ?? [])
    .filter((s) => !s.deleted)
    .map((s) => ({
      id: s.id,
      amount: s.amount,
      category_id: s.category_id ?? null,
      payee_id: s.payee_id ?? null,
      memo: s.memo ?? null,
      transfer_account_id: s.transfer_account_id ?? null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Everything about a transaction an undo restores or must see unchanged: its own fields, its split
 * lines, its bank-import and match links, and its transfer links.
 */
export function snapshotFields(t: Transaction): TransactionFields {
  return {
    account_id: t.account_id,
    date: t.date,
    amount: t.amount,
    payee_id: t.payee_id ?? null,
    category_id: t.category_id ?? null,
    memo: t.memo ?? null,
    cleared: t.cleared,
    approved: t.approved,
    flag_color: t.flag_color ? t.flag_color : null,
    import_id: t.import_id ?? null,
    matched_transaction_id: t.matched_transaction_id ?? null,
    transfer_account_id: t.transfer_account_id ?? null,
    transfer_transaction_id: t.transfer_transaction_id ?? null,
    subtransactions: subtransactionSnapshot(t.subtransactions),
  };
}

/** The link and split fields of a snapshot, which an undo only ever compares. */
export function guardFields(t: Transaction): TransactionFields {
  const snapshot = snapshotFields(t);
  const out: TransactionFields = {};
  for (const key of GUARD_FIELDS) (out as Record<string, unknown>)[key] = snapshot[key];
  return out;
}

/** Only the fields an undo may write back. */
export function restorable(fields: TransactionFields): TransactionFields {
  const out: TransactionFields = {};
  for (const key of RESTORABLE_FIELDS) if (fields[key] !== undefined) (out as Record<string, unknown>)[key] = fields[key];
  return out;
}

/** Rebuild a create body from a deleted transaction (no import_id: the recreated one is manual). */
export function recreateBody(t: Transaction): SaveTransactionBody {
  const subs = (t.subtransactions ?? []).filter((s) => !s.deleted);
  const body: SaveTransactionBody = {
    account_id: t.account_id,
    date: t.date,
    amount: t.amount,
    payee_id: t.payee_id ?? null,
    memo: t.memo ?? null,
    cleared: t.cleared,
    approved: t.approved,
    flag_color: t.flag_color ? t.flag_color : null,
  };
  if (subs.length > 0) {
    body.category_id = null;
    body.subtransactions = subs.map((s) => ({ amount: s.amount, category_id: s.category_id ?? null, payee_id: s.payee_id ?? null, memo: s.memo ?? null }));
  } else {
    body.category_id = t.category_id ?? null;
  }
  return body;
}

/** Fields that differ between what was requested (or expected) and what YNAB holds. */
export function fieldMismatches(requested: TransactionFields, actual: Transaction): string[] {
  const snapshot = snapshotFields(actual);
  const issues: string[] = [];
  for (const [key, value] of Object.entries(requested) as Array<[keyof TransactionFields, unknown]>) {
    if (value === undefined) continue;
    const have = snapshot[key] ?? null;
    if (canonicalJson(value ?? null) !== canonicalJson(have)) {
      issues.push(
        key === "subtransactions"
          ? `${actual.id}: its split lines differ from the expected ones`
          : `${actual.id}: ${key} is ${JSON.stringify(have)}, expected ${JSON.stringify(value ?? null)}`,
      );
    }
  }
  return issues;
}

/** How split lines are compared with a request: their allocations, ignoring line IDs and order. */
function allocations(lines: ReadonlyArray<{ amount: number; category_id?: string | null; payee_id?: string | null; memo?: string | null }>): string[] {
  return lines.map((l) => canonicalJson({ amount: l.amount, category_id: l.category_id ?? null, payee_id: l.payee_id ?? null, memo: l.memo ?? null })).sort();
}

/** Whether a created or updated transaction's split lines match the requested ones. */
export function splitMismatches(requested: readonly SaveSubTransactionBody[] | undefined, actual: Transaction): string[] {
  if (!requested) return [];
  const live = (actual.subtransactions ?? []).filter((s) => !s.deleted);
  const want = allocations(requested);
  const have = allocations(live);
  return canonicalJson(want) === canonicalJson(have) ? [] : [`${actual.id}: split lines are ${have.length} allocation(s) that differ from the ${want.length} requested`];
}

/** Where to go instead when a dated transaction ID cannot be written. */
const SCHEDULED_TOOLS_HINT =
  "To change the recurring schedule or its upcoming occurrences, use the scheduled-transaction tools: list_scheduled_transactions, get_scheduled_transaction, update_scheduled_transaction or delete_scheduled_transaction. Nothing was changed.";

/** The refusal for a dated transaction ID that is not a real, posted transaction with that exact ID. */
export function datedIdRefusal(id: string, reason: string): SafetyError {
  return new SafetyError(
    `Transaction ${id} is a dated scheduled-transaction ID, and ${reason}. Writes accept a dated ID only for a transaction the schedule has already posted. ${SCHEDULED_TOOLS_HINT}`,
  );
}

/**
 * Check that what YNAB returned for a transaction ID is that exact transaction, before anything is
 * written to it. A different returned ID is always refused. For a dated ID (`<uuid>_YYYY-MM-DD`),
 * YNAB must affirmatively report `deleted === false`; deleted or ambiguous rows are refused with a
 * pointer to the scheduled-transaction tools. Callers keep their own deleted checks for plain UUIDs.
 */
export function checkWritableTransaction(id: string, t: Transaction | null | undefined): Transaction {
  const dated = isDatedTransactionId(id);
  if (!t || typeof t !== "object" || t.id !== id) {
    const got = t && typeof t === "object" && typeof t.id === "string" ? t.id : "nothing usable";
    if (dated) throw datedIdRefusal(id, `YNAB resolved it to ${got === "nothing usable" ? got : `a different transaction (${got})`}`);
    throw new SafetyError(`YNAB returned ${got === "nothing usable" ? got : `transaction ${got}`} when asked for transaction ${id}. Nothing was changed.`);
  }
  if (dated && t.deleted !== false) {
    throw datedIdRefusal(
      id,
      t.deleted === true ? "that posted transaction is deleted" : "YNAB did not confirm that it is a live (non-deleted) transaction",
    );
  }
  return t;
}

/**
 * Read one transaction to write to it. A dated ID YNAB does not know (404: missing, or only an
 * upcoming occurrence of a schedule), or resolves to a deleted or different transaction, is
 * refused before any write; nothing ever falls back to the schedule.
 */
export async function getTransactionForWrite(client: YnabClient, budgetId: string, id: string): Promise<Transaction> {
  let t: Transaction;
  try {
    t = await api.getTransaction(client, budgetId, id);
  } catch (error) {
    if (error instanceof YnabApiError && error.status === 404 && isDatedTransactionId(id)) throw notPostedRefusal(id);
    throw error;
  }
  return checkWritableTransaction(id, t);
}

function notPostedRefusal(id: string): SafetyError {
  return datedIdRefusal(id, "YNAB has no posted transaction with that ID (it is missing, or only an upcoming occurrence: a preview of the schedule, not a transaction)");
}

/**
 * Read transactions by exact ID for a write, with as few requests as possible: one plan-wide read
 * of the last `windowDays` (only rows whose ID matches exactly count), then individual reads for
 * any not found. Missing or deleted IDs are an error; dated IDs that are not posted, or that YNAB
 * resolves to a different transaction, are refused with a pointer to the scheduled-transaction
 * tools.
 */
export async function fetchByIds(client: YnabClient, budgetId: string, ids: readonly string[], now: number, windowDays = 365): Promise<Map<string, Transaction>> {
  const found = new Map<string, Transaction>();
  if (ids.length > 3) {
    const since = addDays(todayUtc(now), -windowDays);
    const { transactions } = await api.listTransactions(client, budgetId, { kind: "plan" }, { since_date: since });
    const wanted = new Set(ids);
    for (const t of transactions) if (t && typeof t === "object" && wanted.has(t.id)) found.set(t.id, checkWritableTransaction(t.id, t));
  }
  for (const id of ids) {
    if (found.has(id)) continue;
    try {
      found.set(id, checkWritableTransaction(id, await api.getTransaction(client, budgetId, id)));
    } catch (error) {
      if (error instanceof YnabApiError && error.status === 404) {
        if (isDatedTransactionId(id)) throw notPostedRefusal(id);
        throw new InputError(`No transaction ${id} in this plan.`);
      }
      throw error;
    }
  }
  for (const id of ids) {
    const t = found.get(id);
    if (t?.deleted) throw isDatedTransactionId(id) ? datedIdRefusal(id, "that posted transaction is deleted") : new InputError(`Transaction ${id} is deleted.`);
  }
  return found;
}

export type UndoReadResult =
  | { status: "found"; transaction: Transaction }
  | { status: "missing" }
  | { status: "unexpected"; got: string };

/**
 * Current state of transactions for an undo, in as few requests as possible: one plan-wide read
 * from the earliest known date, then single reads only for IDs that read did not return (deleted
 * or older ones). Genuine 404s map to `missing`; HTTP 200 answers that return a different ID or an
 * unusable payload map to `unexpected`, so callers never confuse them with confirmed deletion.
 * Dated IDs (`<uuid>_YYYY-MM-DD`) are read verbatim like any other.
 */
export async function readForUndo(
  client: YnabClient,
  budgetId: string,
  ids: readonly string[],
  knownDates: ReadonlyArray<string | undefined>,
  now: number,
): Promise<Map<string, UndoReadResult>> {
  const found = new Map<string, UndoReadResult>();
  if (ids.length > 1) {
    const dates = knownDates.filter((d): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    const since = dates.length === ids.length ? (dates[0] as string) : addDays(todayUtc(now), -365);
    try {
      const { transactions } = await api.listTransactions(client, budgetId, { kind: "plan" }, { since_date: since });
      const wanted = new Set(ids);
      for (const t of transactions) if (t && typeof t === "object" && wanted.has(t.id)) found.set(t.id, { status: "found", transaction: t });
    } catch (error) {
      // Too large to read in one response: fall back to single reads within the request budget.
      if (!(error instanceof SafetyError)) throw error;
    }
  }
  for (const id of ids) {
    if (found.has(id)) continue;
    try {
      const t = await api.getTransaction(client, budgetId, id);
      if (t && typeof t === "object" && t.id === id) {
        found.set(id, { status: "found", transaction: t });
      } else {
        const got = t && typeof t === "object" && typeof t.id === "string" ? `transaction ${t.id}` : "an unusable response";
        found.set(id, { status: "unexpected", got });
      }
    } catch (error) {
      if (error instanceof YnabApiError && error.status === 404) found.set(id, { status: "missing" });
      else throw error;
    }
  }
  return found;
}

/** Refuse keys a tool does not understand, so a misspelt field is never silently ignored. */
export function assertKnownKeys(value: unknown, allowed: readonly string[], at: string): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new InputError(`${at} must be an object.`);
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new InputError(`${at} has unknown field(s): ${unknown.join(", ")}. Allowed: ${allowed.join(", ")}.`);
}

/** Fields of a receipt used for duplicate protection. */
export function receiptFields(body: SaveTransactionBody): unknown {
  return {
    account_id: body.account_id,
    date: body.date,
    amount: body.amount,
    payee_id: body.payee_id ?? null,
    category_id: body.category_id ?? null,
    memo: body.memo ?? null,
    subtransactions: body.subtransactions ?? null,
  };
}

/**
 * The transactions in a 2xx answer to a bulk create or update, checked for completeness. Throws
 * (so the write is handled as an uncertain outcome, never as a success) when YNAB's answer has no
 * transaction list, a malformed row, or fewer rows than were requested. For creates, rows that
 * `duplicate_import_ids` names were refused by YNAB and are not missing; for updates, every
 * requested ID must come back.
 */
export function savedTransactions(
  response: unknown,
  expect: { count: number; importIds?: ReadonlyArray<string | null | undefined>; ids?: readonly string[] },
): { transactions: Transaction[]; duplicateImportIds: string[] } {
  const data = (response as { data?: unknown } | null)?.data as api.SaveTransactionsResult | null | undefined;
  if (!data || typeof data !== "object") throw new Error("YNAB returned no data in a successful response.");
  const list = data.transactions ?? (data.transaction ? [data.transaction] : []);
  if (!Array.isArray(list)) throw new Error("YNAB returned no transaction list in a successful response.");
  if (list.some((t) => !t || typeof t !== "object" || typeof (t as Transaction).id !== "string")) {
    throw new Error("YNAB returned a transaction without an ID in a successful response.");
  }
  const duplicates = Array.isArray(data.duplicate_import_ids) ? data.duplicate_import_ids.filter((x): x is string => typeof x === "string") : [];
  const duplicateSet = new Set(duplicates);
  const explained = (expect.importIds ?? []).filter((importId) => !!importId && duplicateSet.has(importId)).length;
  if (list.length + explained < expect.count) {
    throw new Error(
      `YNAB's successful response accounts for ${list.length + explained} of ${expect.count} requested transactions (${list.length} returned, ${explained} reported as duplicate import IDs).`,
    );
  }
  if (expect.ids) {
    const expected = new Set(expect.ids);
    const returned = new Set<string>();
    const dupes: string[] = [];
    const extra: string[] = [];
    for (const t of list) {
      if (!expected.has(t.id)) extra.push(t.id);
      else if (returned.has(t.id)) dupes.push(t.id);
      else returned.add(t.id);
    }
    const missing = expect.ids.filter((id) => !returned.has(id));
    if (missing.length > 0) throw new Error(`YNAB's successful response leaves out ${missing.length} requested transaction(s): ${missing.join(", ")}.`);
    if (extra.length > 0) throw new Error(`YNAB's successful response includes ${extra.length} unrequested transaction(s): ${extra.join(", ")}.`);
    if (dupes.length > 0) throw new Error(`YNAB's successful response repeats ${dupes.length} transaction(s): ${dupes.join(", ")}.`);
  }
  return { transactions: list, duplicateImportIds: duplicates };
}
