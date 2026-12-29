/**
 * How each journaled write can be reversed. Every plan carries the state the write left behind
 * (`expected`) so an undo can first check that nobody changed the entity since, and refuse
 * instead of overwriting a newer edit.
 */
import type { SaveScheduledTransactionBody, SaveTransactionBody } from "../ynab/types.ts";
import type { SavePayeeBody } from "../ynab/api.ts";

/** One split line as an undo snapshot records it. */
export interface SubtransactionSnapshot {
  id: string;
  amount: number;
  category_id: string | null;
  payee_id: string | null;
  memo: string | null;
  transfer_account_id: string | null;
}

/**
 * Transaction fields an undo restores and checks. The first group can be restored; the second
 * (`RESTORABLE_FIELDS` excludes them) is only checked, so an undo refuses when a split was edited,
 * a bank import was matched, or a transfer link changed since the original write.
 */
export interface TransactionFields {
  account_id?: string;
  date?: string;
  amount?: number;
  payee_id?: string | null;
  category_id?: string | null;
  memo?: string | null;
  cleared?: string;
  approved?: boolean;
  flag_color?: string | null;
  import_id?: string | null;
  matched_transaction_id?: string | null;
  transfer_account_id?: string | null;
  transfer_transaction_id?: string | null;
  subtransactions?: SubtransactionSnapshot[];
}

/** Fields an undo may write back with a PATCH. */
export const RESTORABLE_FIELDS = ["account_id", "date", "amount", "payee_id", "category_id", "memo", "cleared", "approved", "flag_color"] as const;

/** Fields an undo only compares, to refuse when linked or split data changed. */
export const GUARD_FIELDS = ["import_id", "matched_transaction_id", "transfer_account_id", "transfer_transaction_id", "subtransactions"] as const;

export type UndoPlan =
  | {
      /** Put back the fields an update changed. */
      type: "restore_transactions";
      rows: Array<{ id: string; restore: TransactionFields; expected: TransactionFields }>;
    }
  | {
      /** Delete transactions a create made. Needs approval (undo_create_by_delete). */
      type: "delete_transactions";
      rows: Array<{ id: string; expected: TransactionFields }>;
    }
  | {
      /**
       * Create again a transaction that was deleted. It gets a new plain ID (even when the original
       * was a dated `<uuid>_YYYY-MM-DD` ID posted by a schedule) and no import or schedule link.
       */
      type: "recreate_transaction";
      original_id: string;
      body: SaveTransactionBody;
    }
  | {
      /** Put back the assigned amounts of month categories. */
      type: "restore_month_categories";
      month: string;
      rows: Array<{ category_id: string; budgeted: number; expected_budgeted: number }>;
    }
  | {
      /** Delete a scheduled transaction a create made. Needs approval (undo_create_by_delete). */
      type: "delete_scheduled_transaction";
      id: string;
      expected: SaveScheduledTransactionBody;
    }
  | {
      /** Put back a scheduled transaction's previous values. */
      type: "restore_scheduled_transaction";
      id: string;
      restore: SaveScheduledTransactionBody;
      expected: SaveScheduledTransactionBody;
    }
  | {
      /** Create again a scheduled transaction that was deleted. It gets a new ID. */
      type: "recreate_scheduled_transaction";
      original_id: string;
      body: SaveScheduledTransactionBody;
    }
  | {
      /** Put back a payee's previous name and settings. */
      type: "restore_payee";
      id: string;
      restore: SavePayeeBody;
      expected: SavePayeeBody;
    }
  | {
      /** Put back a category's previous name, note or group. */
      type: "restore_category";
      id: string;
      restore: { name?: string; note?: string | null; category_group_id?: string };
      expected: { name?: string; note?: string | null; category_group_id?: string };
    }
  | {
      /** Put back a category group's previous name. */
      type: "restore_category_group";
      id: string;
      restore: { name: string };
      expected: { name: string };
    };

/** Undo plans that delete something in YNAB, and so need the approval-gated undo tool. */
export const DESTRUCTIVE_UNDO_TYPES: ReadonlySet<UndoPlan["type"]> = new Set(["delete_transactions", "delete_scheduled_transaction"]);

export type UndoTool = "undo_operation" | "undo_create_by_delete";

export function undoToolFor(plan: UndoPlan): UndoTool {
  return DESTRUCTIVE_UNDO_TYPES.has(plan.type) ? "undo_create_by_delete" : "undo_operation";
}
