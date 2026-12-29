/**
 * Turns a journaled undo plan into the exact YNAB requests that reverse it, after reading current
 * state. Anything changed since the original write is a conflict, and a plan with conflicts is
 * never sent: the undo refuses rather than overwrite a newer edit. Only GET requests happen here,
 * so previews can run it from a read-only query.
 *
 * Reads are batched (one plan-wide transaction list, one month read) so a full batch of
 * `LIMITS.maxBatchSize` rows plus its writes fits inside one call's request budget. Every request
 * comes with the entity it acts on (`targets`) and a check of YNAB's answer (`checkResponse`), so an
 * undo is marked done only when each answer confirms it, and an interrupted one can say exactly
 * which entities were reversed.
 */
import { canonicalJson, fingerprint } from "../core/canonical.ts";
import { YnabApiError } from "../core/errors.ts";
import { addDays, isDatedTransactionId, isUuid, todayUtc } from "../core/validate.ts";
import type { Services } from "../services.ts";
import type { JournalEntry } from "../store/journal.ts";
import * as api from "../ynab/api.ts";
import { ynabPath } from "../ynab/client.ts";
import { scheduledMismatches } from "../ynab/scheduled.ts";
import { fieldMismatches, readForUndo, splitMismatches } from "../ynab/transactions.ts";
import type { Category, CategoryGroup, Payee, ScheduledTransaction, Transaction } from "../ynab/types.ts";
import type { PlannedRequest } from "../tools/write.ts";
import { undoToolFor, type UndoPlan, type UndoTool } from "./types.ts";

export interface UndoProposal {
  entry_id: string;
  undo_tool: UndoTool;
  /** Requests that would reverse the entry, sent in order. */
  requests: PlannedRequest[];
  /** The entity IDs each request acts on, in request order. */
  targets: string[][];
  /** Why the undo cannot run as planned. Non-empty means it will be refused. */
  conflicts: string[];
  warnings: string[];
  /** Binds a preview to exactly these requests and the state they were computed from. */
  fingerprint: string;
  description: string;
  /** Check YNAB's answer to request `index`; mismatches mean the undo is not confirmed. */
  checkResponse: (index: number, response: unknown) => string[];
}

async function getOrNull<T>(load: () => Promise<T>): Promise<T | null> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof YnabApiError && error.status === 404) return null;
    throw error;
  }
}

function compareKeys(expected: Record<string, unknown>, actual: Record<string, unknown>, label: string, suffix: string): string[] {
  return Object.entries(expected)
    .filter(([key, value]) => value !== undefined && canonicalJson(actual[key] ?? null) !== canonicalJson(value ?? null))
    .map(([key, value]) => `${label}: ${key} is ${JSON.stringify(actual[key] ?? null)}, expected ${JSON.stringify(value ?? null)}${suffix}`);
}

function dataField<T>(response: unknown, key: string): T | null {
  const data = (response as { data?: Record<string, unknown> } | null)?.data;
  const value = data?.[key];
  return value && typeof value === "object" ? (value as T) : null;
}

/** Transactions a POST response created, for journaling a recreated transaction. */
export function createdTransactions(response: unknown): Transaction[] {
  const data = (response as { data?: { transaction?: Transaction; transactions?: Transaction[] } } | null)?.data;
  return data?.transactions ?? (data?.transaction ? [data.transaction] : []);
}

const NOT_CONFIRMED = (what: string) => [`YNAB's response does not confirm ${what}`];

/** Read current state and build the reversing requests for an entry. */
export async function proposeUndo(s: Services, entry: JournalEntry): Promise<UndoProposal> {
  const plan = entry.undo as UndoPlan | null;
  const budgetId = entry.budget_id;
  const conflicts: string[] = [];
  const warnings: string[] = [];
  const requests: PlannedRequest[] = [];
  const targets: string[][] = [];
  const checks: Array<(response: unknown) => string[]> = [];
  const state: unknown[] = [];
  const add = (request: PlannedRequest, ids: string[], check: (response: unknown) => string[]) => {
    requests.push(request);
    targets.push(ids);
    checks.push(check);
  };
  const checkResponse = (index: number, response: unknown) => {
    const check = checks[index];
    return check ? check(response) : ["no check is defined for this request"];
  };
  if (entry.status !== "recorded" || !plan) {
    const reason =
      entry.status === "undone"
        ? `it was already undone (${entry.undone_by ?? "see history"})`
        : entry.status === "audit_only"
          ? "it is a record only (YNAB's API cannot reverse this kind of change)"
          : entry.status === "undoing"
            ? "another undo of it is in progress"
            : entry.status === "outcome_uncertain"
              ? "the original write's outcome is uncertain; inspect YNAB and fix it with the update tools"
              : `its status is ${entry.status}`;
    return {
      entry_id: entry.id,
      undo_tool: plan ? undoToolFor(plan) : "undo_operation",
      requests,
      targets,
      conflicts: [`Entry ${entry.id} cannot be undone: ${reason}.`],
      warnings,
      fingerprint: "",
      description: entry.summary,
      checkResponse,
    };
  }
  const today = todayUtc(s.now());
  let description = "";

  switch (plan.type) {
    case "restore_transactions": {
      const ids = plan.rows.map((row) => row.id);
      const current = await readForUndo(s.ynab, budgetId, ids, plan.rows.map((row) => row.expected.date ?? row.restore.date), s.now());
      const patch: Array<Record<string, unknown>> = [];
      for (const row of plan.rows) {
        const result = current.get(row.id) ?? { status: "missing" as const };
        state.push(result.status === "found" ? result.transaction : result);
        if (result.status === "unexpected") {
          conflicts.push(`YNAB answered for transaction ${row.id} with ${result.got}, so its current state cannot be confirmed.`);
          continue;
        }
        const now = result.status === "found" ? result.transaction : null;
        if (!now || now.deleted !== false) {
          conflicts.push(`Transaction ${row.id} no longer exists.`);
          continue;
        }
        conflicts.push(...fieldMismatches(row.expected, now).map((m) => `${m} (changed since the original write)`));
        patch.push({ id: row.id, ...row.restore });
      }
      add({ method: "PATCH", path: ynabPath`/plans/${budgetId}/transactions`, body: { transactions: patch } }, ids, (response) => {
        const list = createdTransactions(response);
        const expectedSet = new Set(ids);
        const returned = new Map<string, Transaction>();
        for (const t of list) {
          if (!t || typeof t !== "object" || typeof t.id !== "string") return NOT_CONFIRMED("the restored transactions");
          if (!expectedSet.has(t.id)) return [`YNAB's response includes unexpected transaction ${t.id}`];
          if (returned.has(t.id)) return [`YNAB's response repeats transaction ${t.id}`];
          returned.set(t.id, t);
        }
        return plan.rows.flatMap((row) => {
          const actual = returned.get(row.id);
          return actual ? fieldMismatches(row.restore, actual) : NOT_CONFIRMED(`that transaction ${row.id} was restored`);
        });
      });
      description = `Restore previous values of ${plan.rows.length} transaction(s).`;
      break;
    }
    case "delete_transactions": {
      const ids = plan.rows.map((row) => row.id);
      const current = await readForUndo(s.ynab, budgetId, ids, plan.rows.map((row) => row.expected.date), s.now());
      for (const row of plan.rows) {
        const result = current.get(row.id) ?? { status: "missing" as const };
        state.push(result.status === "found" ? result.transaction : result);
        if (result.status === "unexpected") {
          conflicts.push(`YNAB answered for transaction ${row.id} with ${result.got}, so its current state cannot be confirmed.`);
          continue;
        }
        const now = result.status === "found" ? result.transaction : null;
        if (!now || now.deleted === true) {
          warnings.push(`Transaction ${row.id} is already deleted; skipped.`);
          continue;
        }
        if (now.deleted !== false) {
          conflicts.push(`YNAB did not confirm whether transaction ${row.id} is live or deleted.`);
          continue;
        }
        conflicts.push(...fieldMismatches(row.expected, now).map((m) => `${m} (edited since it was created)`));
        add({ method: "DELETE", path: ynabPath`/plans/${budgetId}/transactions/${row.id}` }, [row.id], (response) => {
          const deleted = dataField<Transaction>(response, "transaction");
          return deleted && deleted.id === row.id && deleted.deleted === true ? [] : NOT_CONFIRMED(`that transaction ${row.id} was deleted`);
        });
      }
      description = `Delete ${requests.length} transaction(s) that entry ${entry.id} created.`;
      if (requests.length === 0 && conflicts.length === 0) conflicts.push("Every transaction this entry created is already deleted.");
      break;
    }
    case "recreate_transaction": {
      let current: Transaction | null = null;
      let notFound = false;
      try {
        current = await api.getTransaction(s.ynab, budgetId, plan.original_id);
      } catch (error) {
        if (error instanceof YnabApiError && error.status === 404) notFound = true;
        else throw error;
      }
      state.push(notFound ? null : (current ?? { unexpected: true }));
      if (!notFound) {
        if (!current || typeof current !== "object" || current.id !== plan.original_id) {
          const got = current && typeof current === "object" && typeof current.id === "string" ? `a different transaction (${current.id})` : "an unusable response";
          conflicts.push(`YNAB answered for transaction ${plan.original_id} with ${got}, so it cannot be confirmed deleted; nothing will be recreated.`);
        } else if (current.deleted !== true) {
          conflicts.push(
            current.deleted === false
              ? `Transaction ${plan.original_id} still exists; there is nothing to recreate.`
              : `YNAB did not confirm that transaction ${plan.original_id} is deleted; nothing will be recreated.`,
          );
        }
      }
      add({ method: "POST", path: ynabPath`/plans/${budgetId}/transactions`, body: { transaction: plan.body } }, [plan.original_id], (response) => {
        const created = createdTransactions(response);
        if (created.length !== 1) return NOT_CONFIRMED("that the transaction was recreated");
        const txn = created[0] as Transaction;
        if (!txn || typeof txn !== "object" || !isUuid(txn.id)) {
          return NOT_CONFIRMED("that the recreated transaction received a new plain UUID");
        }
        if (txn.id.toLowerCase() === plan.original_id.toLowerCase()) {
          return [`YNAB returned the original transaction ID ${txn.id} instead of a newly created transaction`];
        }
        if (txn.deleted !== false) {
          return NOT_CONFIRMED(`that recreated transaction ${txn.id} is live (non-deleted)`);
        }
        const want = { account_id: plan.body.account_id, date: plan.body.date, amount: plan.body.amount };
        return [...fieldMismatches(want, txn), ...splitMismatches(plan.body.subtransactions, txn)];
      });
      warnings.push("The recreated transaction gets a new ID and no bank-import link; a later import of the same bank item may need matching by hand.");
      if (isDatedTransactionId(plan.original_id)) {
        warnings.push(`${plan.original_id} was posted by a scheduled transaction; the recreated one is a plain transaction with a new ID, not tied to that schedule.`);
      }
      description = `Recreate deleted transaction ${plan.original_id} (${plan.body.date}).`;
      break;
    }
    case "restore_month_categories": {
      const byId = new Map<string, Category>();
      if (plan.rows.length > 1) {
        const month = await getOrNull(() => api.getMonth(s.ynab, budgetId, plan.month));
        for (const category of month?.categories ?? []) byId.set(category.id, category);
      }
      for (const row of plan.rows) {
        const current = byId.get(row.category_id) ?? (plan.rows.length > 1 ? null : await getOrNull(() => api.getMonthCategory(s.ynab, budgetId, plan.month, row.category_id)));
        state.push(current ? { id: current.id, budgeted: current.budgeted } : null);
        if (!current || current.deleted) {
          conflicts.push(`Category ${row.category_id} no longer exists.`);
          continue;
        }
        if (current.budgeted === row.budgeted && current.budgeted !== row.expected_budgeted) {
          warnings.push(`Category "${current.name}" already has its previous assigned amount in ${plan.month}; skipped.`);
          continue;
        }
        if (current.budgeted !== row.expected_budgeted) {
          conflicts.push(`Category "${current.name}" assigned amount in ${plan.month} is now ${current.budgeted} milliunits, expected ${row.expected_budgeted} (changed since the original write).`);
        }
        add(
          { method: "PATCH", path: ynabPath`/plans/${budgetId}/months/${plan.month}/categories/${row.category_id}`, body: { category: { budgeted: row.budgeted } } },
          [row.category_id],
          (response) => {
            const category = dataField<Category>(response, "category");
            if (!category || category.id !== row.category_id) return NOT_CONFIRMED(`that category ${row.category_id} was restored`);
            return category.budgeted === row.budgeted ? [] : [`category ${row.category_id}: assigned is ${category.budgeted}, expected ${row.budgeted} milliunits`];
          },
        );
      }
      if (requests.length === 0 && conflicts.length === 0) conflicts.push("Every category already has its previous assigned amount; there is nothing to restore.");
      description = `Restore assigned amounts of ${requests.length} categor${requests.length === 1 ? "y" : "ies"} in ${plan.month}.`;
      break;
    }
    case "delete_scheduled_transaction": {
      const current = await getOrNull(() => api.getScheduled(s.ynab, budgetId, plan.id));
      state.push(current);
      if (!current || current.deleted) conflicts.push(`Scheduled transaction ${plan.id} is already deleted.`);
      else conflicts.push(...scheduledMismatches(plan.expected, current).map((m) => `${m} (edited since it was created)`));
      add({ method: "DELETE", path: ynabPath`/plans/${budgetId}/scheduled_transactions/${plan.id}` }, [plan.id], (response) => {
        const deleted = dataField<ScheduledTransaction>(response, "scheduled_transaction");
        return deleted && deleted.id === plan.id && deleted.deleted === true ? [] : NOT_CONFIRMED(`that scheduled transaction ${plan.id} was deleted`);
      });
      description = `Delete scheduled transaction ${plan.id} that entry ${entry.id} created.`;
      break;
    }
    case "restore_scheduled_transaction": {
      const current = await getOrNull(() => api.getScheduled(s.ynab, budgetId, plan.id));
      state.push(current);
      if (!current || current.deleted) conflicts.push(`Scheduled transaction ${plan.id} no longer exists.`);
      else conflicts.push(...scheduledMismatches(plan.expected, current).map((m) => `${m} (changed since the original write)`));
      if (plan.restore.date < addDays(today, -1)) conflicts.push(`The previous next date ${plan.restore.date} has passed; update the scheduled transaction directly instead.`);
      add({ method: "PUT", path: ynabPath`/plans/${budgetId}/scheduled_transactions/${plan.id}`, body: { scheduled_transaction: plan.restore } }, [plan.id], (response) => {
        const st = dataField<ScheduledTransaction>(response, "scheduled_transaction");
        if (!st || st.id !== plan.id) return NOT_CONFIRMED(`that scheduled transaction ${plan.id} was restored`);
        return scheduledMismatches(plan.restore, st);
      });
      description = `Restore previous values of scheduled transaction ${plan.id}.`;
      break;
    }
    case "recreate_scheduled_transaction": {
      const current = await getOrNull(() => api.getScheduled(s.ynab, budgetId, plan.original_id));
      state.push(current);
      if (current && !current.deleted) conflicts.push(`Scheduled transaction ${plan.original_id} still exists; there is nothing to recreate.`);
      if (plan.body.date < addDays(today, -1)) conflicts.push(`Its next date ${plan.body.date} has passed; create it again with create_scheduled_transaction and a new date.`);
      add({ method: "POST", path: ynabPath`/plans/${budgetId}/scheduled_transactions`, body: { scheduled_transaction: plan.body } }, [plan.original_id], (response) => {
        const st = dataField<ScheduledTransaction>(response, "scheduled_transaction");
        return st && typeof st.id === "string" ? scheduledMismatches(plan.body, st) : NOT_CONFIRMED("that the scheduled transaction was recreated");
      });
      description = `Recreate deleted scheduled transaction ${plan.original_id}.`;
      break;
    }
    case "restore_payee": {
      const current = await getOrNull(() => api.getPayee(s.ynab, budgetId, plan.id));
      state.push(current);
      if (!current || current.deleted) conflicts.push(`Payee ${plan.id} no longer exists.`);
      else conflicts.push(...compareKeys(plan.expected as Record<string, unknown>, current as unknown as Record<string, unknown>, `Payee ${plan.id}`, " (changed since the original write)"));
      add({ method: "PATCH", path: ynabPath`/plans/${budgetId}/payees/${plan.id}`, body: { payee: plan.restore } }, [plan.id], (response) => {
        const payee = dataField<Payee>(response, "payee");
        if (!payee || payee.id !== plan.id) return NOT_CONFIRMED(`that payee ${plan.id} was restored`);
        return compareKeys(plan.restore as Record<string, unknown>, payee as unknown as Record<string, unknown>, `Payee ${plan.id}`, "");
      });
      description = `Restore payee ${plan.id} (${Object.keys(plan.restore).join(", ")}).`;
      break;
    }
    case "restore_category": {
      const current = await getOrNull(() => api.getCategory(s.ynab, budgetId, plan.id));
      state.push(current ? { id: current.id, name: current.name, note: current.note ?? null, category_group_id: current.category_group_id } : null);
      if (!current || current.deleted) conflicts.push(`Category ${plan.id} no longer exists.`);
      else conflicts.push(...compareKeys(plan.expected, current as unknown as Record<string, unknown>, `Category ${plan.id}`, " (changed since the original write)"));
      add({ method: "PATCH", path: ynabPath`/plans/${budgetId}/categories/${plan.id}`, body: { category: plan.restore } }, [plan.id], (response) => {
        const category = dataField<Category>(response, "category");
        if (!category || category.id !== plan.id) return NOT_CONFIRMED(`that category ${plan.id} was restored`);
        return compareKeys(plan.restore, category as unknown as Record<string, unknown>, `Category ${plan.id}`, "");
      });
      description = `Restore category ${plan.id} (${Object.keys(plan.restore).join(", ")}).`;
      break;
    }
    case "restore_category_group": {
      const { category_groups } = await api.listCategories(s.ynab, budgetId);
      const current = category_groups.find((g) => g.id === plan.id);
      state.push(current ? { id: current.id, name: current.name } : null);
      if (!current || current.deleted) conflicts.push(`Category group ${plan.id} no longer exists.`);
      else if (current.name !== plan.expected.name) conflicts.push(`Category group ${plan.id} is now named "${current.name}", expected "${plan.expected.name}" (changed since the original write).`);
      add({ method: "PATCH", path: ynabPath`/plans/${budgetId}/category_groups/${plan.id}`, body: { category_group: plan.restore } }, [plan.id], (response) => {
        const group = dataField<CategoryGroup>(response, "category_group");
        if (!group || group.id !== plan.id) return NOT_CONFIRMED(`that category group ${plan.id} was renamed back`);
        return group.name === plan.restore.name ? [] : [`category group ${plan.id}: name is "${group.name}", expected "${plan.restore.name}"`];
      });
      description = `Rename category group ${plan.id} back to "${plan.restore.name}".`;
      break;
    }
  }

  const fp = await fingerprint({ entry_id: entry.id, owner: s.owner, budget_id: budgetId, requests, state });
  return { entry_id: entry.id, undo_tool: undoToolFor(plan), requests, targets, conflicts, warnings, fingerprint: fp, description, checkResponse };
}

/**
 * The part of an undo plan still to do after an interrupted undo, keeping only rows whose
 * entity ID is in `remaining`. Null for plans that are one request (nothing to split).
 */
export function remainingPlan(plan: UndoPlan, remaining: ReadonlySet<string>): UndoPlan | null {
  if (plan.type === "delete_transactions") {
    const rows = plan.rows.filter((row) => remaining.has(row.id));
    return rows.length > 0 ? { ...plan, rows } : null;
  }
  if (plan.type === "restore_month_categories") {
    const rows = plan.rows.filter((row) => remaining.has(row.category_id));
    return rows.length > 0 ? { ...plan, rows } : null;
  }
  return null;
}
