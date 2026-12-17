/**
 * Turns a journaled undo plan into the exact YNAB requests that reverse it, after reading current
 * state. Anything changed since the original write is a conflict, and a plan with conflicts is
 * never sent: the undo refuses rather than overwrite a newer edit. Only GET requests happen here,
 * so previews can run it from a read-only query.
 */
import { fingerprint } from "../core/canonical.ts";
import { YnabApiError } from "../core/errors.ts";
import { addDays, todayUtc } from "../core/validate.ts";
import type { Services } from "../services.ts";
import type { JournalEntry } from "../store/journal.ts";
import * as api from "../ynab/api.ts";
import { ynabPath } from "../ynab/client.ts";
import { scheduledMismatches } from "../ynab/scheduled.ts";
import { fieldMismatches } from "../ynab/transactions.ts";
import type { Transaction } from "../ynab/types.ts";
import type { PlannedRequest } from "../tools/write.ts";
import { undoToolFor, type UndoPlan, type UndoTool } from "./types.ts";

export interface UndoProposal {
  entry_id: string;
  undo_tool: UndoTool;
  /** Requests that would reverse the entry, sent in order. */
  requests: PlannedRequest[];
  /** Why the undo cannot run as planned. Non-empty means it will be refused. */
  conflicts: string[];
  warnings: string[];
  /** Binds a preview to exactly these requests and the state they were computed from. */
  fingerprint: string;
  description: string;
}

async function getOrNull<T>(load: () => Promise<T>): Promise<T | null> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof YnabApiError && error.status === 404) return null;
    throw error;
  }
}

function compareKeys(expected: Record<string, unknown>, actual: Record<string, unknown>, label: string): string[] {
  return Object.entries(expected)
    .filter(([key, value]) => value !== undefined && (actual[key] ?? null) !== (value ?? null))
    .map(([key, value]) => `${label}: ${key} is now ${JSON.stringify(actual[key] ?? null)}, expected ${JSON.stringify(value ?? null)} (changed since the original write)`);
}

/** Read current state and build the reversing requests for an entry. */
export async function proposeUndo(s: Services, entry: JournalEntry): Promise<UndoProposal> {
  const plan = entry.undo as UndoPlan | null;
  const budgetId = entry.budget_id;
  const conflicts: string[] = [];
  const warnings: string[] = [];
  const requests: PlannedRequest[] = [];
  const state: unknown[] = [];
  if (entry.status !== "recorded" || !plan) {
    const reason =
      entry.status === "undone"
        ? `it was already undone (${entry.undone_by ?? "see history"})`
        : entry.status === "audit_only"
          ? "it is a record only (YNAB's API cannot reverse this kind of change)"
          : entry.status === "undoing"
            ? "another undo of it is in progress"
            : `its status is ${entry.status}`;
    return { entry_id: entry.id, undo_tool: plan ? undoToolFor(plan) : "undo_operation", requests, conflicts: [`Entry ${entry.id} cannot be undone: ${reason}.`], warnings, fingerprint: "", description: entry.summary };
  }
  const today = todayUtc(s.now());
  let description = "";

  switch (plan.type) {
    case "restore_transactions": {
      const patch: Array<Record<string, unknown>> = [];
      for (const row of plan.rows) {
        const current = await getOrNull(() => api.getTransaction(s.ynab, budgetId, row.id));
        state.push(current);
        if (!current || current.deleted) {
          conflicts.push(`Transaction ${row.id} no longer exists.`);
          continue;
        }
        conflicts.push(...fieldMismatches(row.expected, current).map((m) => `${m} (changed since the original write)`));
        patch.push({ id: row.id, ...row.restore });
      }
      requests.push({ method: "PATCH", path: ynabPath`/plans/${budgetId}/transactions`, body: { transactions: patch } });
      description = `Restore previous values of ${plan.rows.length} transaction(s).`;
      break;
    }
    case "delete_transactions": {
      for (const row of plan.rows) {
        const current = await getOrNull(() => api.getTransaction(s.ynab, budgetId, row.id));
        state.push(current);
        if (!current || current.deleted) {
          warnings.push(`Transaction ${row.id} is already deleted; skipped.`);
          continue;
        }
        conflicts.push(...fieldMismatches(row.expected, current).map((m) => `${m} (edited since it was created)`));
        requests.push({ method: "DELETE", path: ynabPath`/plans/${budgetId}/transactions/${row.id}` });
      }
      description = `Delete ${requests.length} transaction(s) that entry ${entry.id} created.`;
      if (requests.length === 0) conflicts.push("Every transaction this entry created is already deleted.");
      break;
    }
    case "recreate_transaction": {
      const current = await getOrNull(() => api.getTransaction(s.ynab, budgetId, plan.original_id));
      state.push(current);
      if (current && !current.deleted) conflicts.push(`Transaction ${plan.original_id} still exists; there is nothing to recreate.`);
      requests.push({ method: "POST", path: ynabPath`/plans/${budgetId}/transactions`, body: { transaction: plan.body } });
      warnings.push("The recreated transaction gets a new ID and no bank-import link; a later import of the same bank item may need matching by hand.");
      description = `Recreate deleted transaction ${plan.original_id} (${plan.body.date}).`;
      break;
    }
    case "restore_month_categories": {
      for (const row of plan.rows) {
        const current = await getOrNull(() => api.getMonthCategory(s.ynab, budgetId, plan.month, row.category_id));
        state.push(current ? { id: current.id, budgeted: current.budgeted } : null);
        if (!current || current.deleted) {
          conflicts.push(`Category ${row.category_id} no longer exists.`);
          continue;
        }
        if (current.budgeted !== row.expected_budgeted) {
          conflicts.push(`Category "${current.name}" assigned amount in ${plan.month} is now ${current.budgeted} milliunits, expected ${row.expected_budgeted} (changed since the original write).`);
        }
        requests.push({ method: "PATCH", path: ynabPath`/plans/${budgetId}/months/${plan.month}/categories/${row.category_id}`, body: { category: { budgeted: row.budgeted } } });
      }
      description = `Restore assigned amounts of ${plan.rows.length} categor${plan.rows.length === 1 ? "y" : "ies"} in ${plan.month}.`;
      break;
    }
    case "delete_scheduled_transaction": {
      const current = await getOrNull(() => api.getScheduled(s.ynab, budgetId, plan.id));
      state.push(current);
      if (!current || current.deleted) conflicts.push(`Scheduled transaction ${plan.id} is already deleted.`);
      else conflicts.push(...scheduledMismatches(plan.expected, current).map((m) => `${m} (edited since it was created)`));
      requests.push({ method: "DELETE", path: ynabPath`/plans/${budgetId}/scheduled_transactions/${plan.id}` });
      description = `Delete scheduled transaction ${plan.id} that entry ${entry.id} created.`;
      break;
    }
    case "restore_scheduled_transaction": {
      const current = await getOrNull(() => api.getScheduled(s.ynab, budgetId, plan.id));
      state.push(current);
      if (!current || current.deleted) conflicts.push(`Scheduled transaction ${plan.id} no longer exists.`);
      else conflicts.push(...scheduledMismatches(plan.expected, current).map((m) => `${m} (changed since the original write)`));
      if (plan.restore.date < addDays(today, -1)) conflicts.push(`The previous next date ${plan.restore.date} has passed; update the scheduled transaction directly instead.`);
      requests.push({ method: "PUT", path: ynabPath`/plans/${budgetId}/scheduled_transactions/${plan.id}`, body: { scheduled_transaction: plan.restore } });
      description = `Restore previous values of scheduled transaction ${plan.id}.`;
      break;
    }
    case "recreate_scheduled_transaction": {
      const current = await getOrNull(() => api.getScheduled(s.ynab, budgetId, plan.original_id));
      state.push(current);
      if (current && !current.deleted) conflicts.push(`Scheduled transaction ${plan.original_id} still exists; there is nothing to recreate.`);
      if (plan.body.date < addDays(today, -1)) conflicts.push(`Its next date ${plan.body.date} has passed; create it again with create_scheduled_transaction and a new date.`);
      requests.push({ method: "POST", path: ynabPath`/plans/${budgetId}/scheduled_transactions`, body: { scheduled_transaction: plan.body } });
      description = `Recreate deleted scheduled transaction ${plan.original_id}.`;
      break;
    }
    case "restore_payee": {
      const current = await getOrNull(() => api.getPayee(s.ynab, budgetId, plan.id));
      state.push(current);
      if (!current || current.deleted) conflicts.push(`Payee ${plan.id} no longer exists.`);
      else conflicts.push(...compareKeys(plan.expected as Record<string, unknown>, current as unknown as Record<string, unknown>, `Payee ${plan.id}`));
      requests.push({ method: "PATCH", path: ynabPath`/plans/${budgetId}/payees/${plan.id}`, body: { payee: plan.restore } });
      description = `Restore payee ${plan.id} (${Object.keys(plan.restore).join(", ")}).`;
      break;
    }
    case "restore_category": {
      const current = await getOrNull(() => api.getCategory(s.ynab, budgetId, plan.id));
      state.push(current ? { id: current.id, name: current.name, note: current.note ?? null, category_group_id: current.category_group_id } : null);
      if (!current || current.deleted) conflicts.push(`Category ${plan.id} no longer exists.`);
      else conflicts.push(...compareKeys(plan.expected, current as unknown as Record<string, unknown>, `Category ${plan.id}`));
      requests.push({ method: "PATCH", path: ynabPath`/plans/${budgetId}/categories/${plan.id}`, body: { category: plan.restore } });
      description = `Restore category ${plan.id} (${Object.keys(plan.restore).join(", ")}).`;
      break;
    }
    case "restore_category_group": {
      const { category_groups } = await api.listCategories(s.ynab, budgetId);
      const current = category_groups.find((g) => g.id === plan.id);
      state.push(current ? { id: current.id, name: current.name } : null);
      if (!current || current.deleted) conflicts.push(`Category group ${plan.id} no longer exists.`);
      else if (current.name !== plan.expected.name) conflicts.push(`Category group ${plan.id} is now named "${current.name}", expected "${plan.expected.name}" (changed since the original write).`);
      requests.push({ method: "PATCH", path: ynabPath`/plans/${budgetId}/category_groups/${plan.id}`, body: { category_group: plan.restore } });
      description = `Rename category group ${plan.id} back to "${plan.restore.name}".`;
      break;
    }
  }

  const fp = await fingerprint({ entry_id: entry.id, owner: s.owner, requests, state });
  return { entry_id: entry.id, undo_tool: undoToolFor(plan), requests, conflicts, warnings, fingerprint: fp, description };
}

/** Transactions a POST response created, for journaling a recreated transaction. */
export function createdTransactions(response: unknown): Transaction[] {
  const data = (response as { data?: { transaction?: Transaction; transactions?: Transaction[] } }).data;
  return data?.transactions ?? (data?.transaction ? [data.transaction] : []);
}
