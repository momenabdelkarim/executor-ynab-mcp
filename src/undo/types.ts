/**
 * How each journaled write can be reversed. Every plan carries the state the write left behind
 * (`expected`) so an undo can first check that nobody changed the entity since, and refuse
 * instead of overwriting a newer edit.
 */
import type { SaveScheduledTransactionBody, SaveTransactionBody } from "../ynab/types.ts";
import type { SavePayeeBody } from "../ynab/api.ts";

/** Transaction fields an undo restores and checks. */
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
}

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
      /** Create again a transaction that was deleted. It gets a new ID and no import link. */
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
