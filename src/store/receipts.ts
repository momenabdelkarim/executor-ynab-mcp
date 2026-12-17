/**
 * Duplicate protection for creates that carry no `import_id`. Before a create is sent, its
 * receipt (a hash of account, date, amount, payee, category and memo) is reserved as `pending`
 * in the same SQLite transaction that checks for a recent identical one. If YNAB confirms the
 * create the receipt is `completed`; if the outcome is unknown (network failure, timeout, 5xx)
 * it stays `uncertain`; on a definite refusal it is deleted. A matching recent receipt refuses
 * the create unless the caller passes `allow_duplicate: true` after checking YNAB.
 */
import type { Sql } from "apps";
import { LIMITS } from "../config.ts";
import { canonicalJson, sha256Hex } from "../core/canonical.ts";
import { SafetyError } from "../core/errors.ts";

export async function receiptKey(owner: string, budgetId: string, fields: unknown): Promise<string> {
  return sha256Hex(canonicalJson({ owner, budgetId, fields }));
}

type Reservation = { ok: true; ids: string[] } | { ok: false; status: string; created_at: number };

/** Reserve receipts, or throw if an identical create happened within the duplicate window. */
export function reserveReceipts(
  sql: Sql,
  owner: string,
  now: number,
  budgetId: string,
  tool: string,
  keys: readonly string[],
  allowDuplicate: boolean,
  newId: () => string,
): string[] {
  const outcome = sql.transaction((tx): Reservation => {
    tx.exec(`DELETE FROM write_receipts WHERE created_at < ?`, now - 4 * LIMITS.duplicateWindowMs);
    if (!allowDuplicate) {
      for (const key of keys) {
        const recent = tx
          .exec<{ status: string; created_at: number }>(
            `SELECT status, created_at FROM write_receipts WHERE owner = ? AND receipt_key = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1`,
            owner,
            key,
            now - LIMITS.duplicateWindowMs,
          )
          .toArray()[0];
        if (recent) return { ok: false, status: recent.status, created_at: recent.created_at };
      }
    }
    const ids: string[] = [];
    for (const key of keys) {
      const id = newId();
      tx.exec(
        `INSERT INTO write_receipts (id, owner, receipt_key, budget_id, tool, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
        id,
        owner,
        key,
        budgetId,
        tool,
        now,
      );
      ids.push(id);
    }
    return { ok: true, ids };
  });
  if (!outcome.ok) {
    const when = new Date(outcome.created_at).toISOString();
    const state =
      outcome.status === "completed"
        ? "was created"
        : outcome.status === "uncertain"
          ? "was sent but its outcome is unknown (it may exist in YNAB)"
          : "is still in progress";
    throw new SafetyError(
      `An identical transaction ${state} at ${when}. Refusing to create a likely duplicate. ` +
        "Check the account's transactions first; if this really is a second, separate transaction, call again with allow_duplicate: true.",
    );
  }
  return outcome.ids;
}

export function settleReceipts(sql: Sql, ids: readonly string[], outcome: "completed" | "uncertain" | "failed", journalId?: string): void {
  if (ids.length === 0) return;
  sql.transaction((tx) => {
    for (const id of ids) {
      if (outcome === "failed") tx.exec(`DELETE FROM write_receipts WHERE id = ?`, id);
      else tx.exec(`UPDATE write_receipts SET status = ?, journal_id = ? WHERE id = ?`, outcome, journalId ?? null, id);
    }
  });
}
