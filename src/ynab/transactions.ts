/**
 * Shared transaction logic: validating new transactions and splits, reading transactions by
 * exact ID with few requests, snapshots for undo, and post-write verification.
 */
import { LIMITS } from "../config.ts";
import { InputError, SafetyError, YnabApiError } from "../core/errors.ts";
import { sumMilliunits, toMilliunits, type AmountInput } from "../core/money.ts";
import {
  CLEARED_STATUSES,
  addDays,
  boundedText,
  exactId,
  flagColor,
  importId,
  oneOf,
  optionalExactId,
  payeeName,
  todayUtc,
  transactionDate,
} from "../core/validate.ts";
import type { TransactionFields } from "../undo/types.ts";
import * as api from "./api.ts";
import type { YnabClient } from "./client.ts";
import type { Account, SaveSubTransactionBody, SaveTransactionBody, Transaction } from "./types.ts";

export interface SubtransactionInput {
  amount: AmountInput;
  category_id?: string | null | undefined;
  payee_id?: string | null | undefined;
  payee_name?: string | null | undefined;
  memo?: string | null | undefined;
}

export interface NewTransactionInput {
  account_id: string;
  date: string;
  amount: AmountInput;
  payee_id?: string | null | undefined;
  payee_name?: string | null | undefined;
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

export function validateSubtransactions(subs: readonly SubtransactionInput[], parentAmount: number, digits: number, field: string): SaveSubTransactionBody[] {
  if (subs.length < 2) throw new InputError(`${field} needs at least two lines for a split.`);
  if (subs.length > LIMITS.maxSubtransactions) throw new SafetyError(`${field} has ${subs.length} lines; the limit is ${LIMITS.maxSubtransactions}.`);
  const lines = subs.map((sub, index) => {
    const at = `${field}[${index}]`;
    const line: SaveSubTransactionBody = { amount: toMilliunits(sub.amount, digits, { field: `${at}.amount` }) };
    const categoryId = optionalExactId("category", sub.category_id, `${at}.category_id`);
    if (categoryId !== undefined) line.category_id = categoryId;
    const payeeId = optionalExactId("payee", sub.payee_id, `${at}.payee_id`);
    const name = payeeName(sub.payee_name, `${at}.payee_name`);
    if (payeeId && name) throw new InputError(`${at}: give payee_id or payee_name, not both.`);
    if (payeeId !== undefined) line.payee_id = payeeId;
    if (name !== undefined) line.payee_name = name;
    const memo = boundedText(sub.memo, `${at}.memo`, 500);
    if (memo !== undefined) line.memo = memo;
    return line;
  });
  const total = sumMilliunits(lines.map((l) => l.amount));
  if (total !== parentAmount) {
    throw new InputError(`${field} add up to ${total} milliunits but the transaction amount is ${parentAmount}. Split lines must sum exactly to the amount.`);
  }
  return lines;
}

/** Validate a new transaction. Only exact IDs are accepted; nothing is looked up by name. */
export function prepareNewTransaction(input: NewTransactionInput, digits: number, now: number, field = "transaction"): PreparedTransaction {
  const accountId = exactId("account", input.account_id, `${field}.account_id`);
  const date = transactionDate(input.date, now, `${field}.date`);
  const amount = toMilliunits(input.amount, digits, { field: `${field}.amount` });
  const body: SaveTransactionBody = { account_id: accountId, date, amount };

  const payeeId = optionalExactId("payee", input.payee_id, `${field}.payee_id`);
  const name = payeeName(input.payee_name, `${field}.payee_name`);
  const transferAccountId = optionalExactId("transfer account", input.transfer_account_id, `${field}.transfer_account_id`) ?? null;
  const payeeChoices = [payeeId, name, transferAccountId].filter((v) => v !== undefined && v !== null);
  if (payeeChoices.length > 1) throw new InputError(`${field}: give only one of payee_id, payee_name or transfer_account_id.`);
  if (transferAccountId === accountId) throw new InputError(`${field}: an account cannot transfer to itself.`);
  if (payeeId) body.payee_id = payeeId;
  if (name !== undefined) body.payee_name = name;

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
  if (input.approved !== undefined) body.approved = input.approved;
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

/** The fields of a transaction an undo restores and checks. */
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
  };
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

/** Fields that differ between what was requested and what YNAB holds. */
export function fieldMismatches(requested: TransactionFields, actual: Transaction): string[] {
  const snapshot = snapshotFields(actual);
  const issues: string[] = [];
  for (const [key, value] of Object.entries(requested) as Array<[keyof TransactionFields, unknown]>) {
    if (value === undefined) continue;
    const have = snapshot[key] ?? null;
    if ((value ?? null) !== have) issues.push(`${actual.id}: ${key} is ${JSON.stringify(have)}, expected ${JSON.stringify(value ?? null)}`);
  }
  return issues;
}

/**
 * Read transactions by exact ID with as few requests as possible: one plan-wide read of the last
 * `windowDays`, then individual reads for any not found. Missing IDs are an error.
 */
export async function fetchByIds(client: YnabClient, budgetId: string, ids: readonly string[], now: number, windowDays = 365): Promise<Map<string, Transaction>> {
  const found = new Map<string, Transaction>();
  if (ids.length > 3) {
    const since = addDays(todayUtc(now), -windowDays);
    const { transactions } = await api.listTransactions(client, budgetId, { kind: "plan" }, { since_date: since });
    const wanted = new Set(ids);
    for (const t of transactions) if (wanted.has(t.id)) found.set(t.id, t);
  }
  for (const id of ids) {
    if (found.has(id)) continue;
    try {
      found.set(id, await api.getTransaction(client, budgetId, id));
    } catch (error) {
      if (error instanceof YnabApiError && error.status === 404) throw new InputError(`No transaction ${id} in this plan.`);
      throw error;
    }
  }
  for (const id of ids) {
    if (found.get(id)?.deleted) throw new InputError(`Transaction ${id} is deleted.`);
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
    payee_name: body.payee_name ?? null,
    category_id: body.category_id ?? null,
    memo: body.memo ?? null,
    subtransactions: body.subtransactions ?? null,
  };
}
