/**
 * Undo journal tools. Every YNAB write this app makes is journaled in its own SQLite database with
 * before/after snapshots and a plan to reverse it. An undo first reads current state and refuses
 * if anything changed since the original write, so it never overwrites a newer edit.
 *
 * Undos that only restore or recreate data run without approval (undo_operation). Undoing a
 * create means deleting what it made, so that has its own tool, undo_create_by_delete, which
 * always asks a person to approve, like the delete tools.
 */
import { boolean, object, string } from "apps";
import { LIMITS } from "../config.ts";
import { InputError, PreviewError, SafetyError, describeError } from "../core/errors.ts";
import { boundedInt, readBudgetId } from "../core/validate.ts";
import type { WriteServices } from "../services.ts";
import { completeUndo, failUndo, getEntry, listEntries, releaseUndo, reserveUndo, type JournalEntry, type JournalInput } from "../store/journal.ts";
import { createdTransactions, proposeUndo } from "../undo/engine.ts";
import { DESTRUCTIVE_UNDO_TYPES, type UndoPlan } from "../undo/types.ts";
import { snapshotFields } from "../ynab/transactions.ts";
import { scheduledBody } from "../ynab/scheduled.ts";
import type { ScheduledTransaction } from "../ynab/types.ts";
import { defineMutation, defineQuery, type ToolGroup } from "./define.ts";
import { budgetIdRead, id, integer } from "./schemas.ts";
import { isUncertain, type PlannedRequest } from "./write.ts";

function entryId(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new InputError("entry_id must be an entry ID from list_undo_history or a write's undo_entry_id.");
  }
  return value.toLowerCase();
}

function summarize(entry: JournalEntry) {
  return {
    id: entry.id,
    created_at: entry.created_at,
    budget_id: entry.budget_id,
    tool: entry.tool,
    summary: entry.summary,
    status: entry.status,
    undoable: entry.status === "recorded",
    undo_tool: entry.status === "recorded" ? entry.undo_tool : null,
    approval_required: entry.status === "recorded" && entry.undo_tool === "undo_create_by_delete",
    note: entry.note,
    undone_at: entry.undone_at,
    undone_by: entry.undone_by,
  };
}

export const listUndoHistory = defineQuery({
  name: "list_undo_history",
  title: "List undo history",
  description: `Writes this app made for the connected YNAB account, newest first (the newest ${LIMITS.undoMaxEntries} are kept). Each shows whether it can be undone and with which tool.`,
  input: object({
    budget_id: budgetIdRead().optional(),
    undoable_only: boolean({ description: "Only entries that can still be undone." }).optional(),
    limit: integer("Entries to return (default 20, max 200).").optional(),
    offset: integer("Entries to skip.").optional(),
  }),
  run: async (s, input) => {
    const limit = boundedInt(input.limit, "limit", 1, LIMITS.undoMaxEntries, 20);
    const offset = boundedInt(input.offset, "offset", 0, LIMITS.undoMaxEntries, 0);
    const budgetId = input.budget_id === undefined ? undefined : readBudgetId(input.budget_id);
    const { entries, total } = listEntries(s.sql, s.owner, {
      limit,
      offset,
      ...(budgetId ? { budget_id: budgetId } : {}),
      ...(input.undoable_only ? { undoable_only: true } : {}),
    });
    return { entries: entries.map(summarize), total, offset, has_more: offset + entries.length < total, next_offset: offset + entries.length < total ? offset + entries.length : null };
  },
});

export const getUndoEntry = defineQuery({
  name: "get_undo_entry",
  title: "Get undo entry",
  description: "One undo journal entry with its before/after snapshots and the stored plan for reversing it.",
  input: object({ entry_id: id("Entry ID from list_undo_history or a write's undo_entry_id.") }),
  run: async (s, input) => {
    const entry = getEntry(s.sql, s.owner, entryId(input.entry_id));
    return { ...summarize(entry), undo_plan: entry.undo, before: entry.before, after: entry.after };
  },
});

export const previewUndo = defineQuery({
  name: "preview_undo",
  title: "Preview undo",
  description:
    "Show exactly what undoing an entry would send to YNAB, after checking current state. Lists conflicts (changes made since the original write) that would block it, and returns a fingerprint to pass as expected_fingerprint so the undo runs only if nothing changed in between. Read-only.",
  input: object({ entry_id: id("Entry ID from list_undo_history.") }),
  run: async (s, input) => {
    const entry = getEntry(s.sql, s.owner, entryId(input.entry_id));
    const proposal = await proposeUndo(s, entry);
    return {
      entry: summarize(entry),
      can_undo: proposal.conflicts.length === 0 && proposal.requests.length > 0,
      undo_tool: proposal.undo_tool,
      approval_required: proposal.undo_tool === "undo_create_by_delete",
      description: proposal.description,
      requests: proposal.requests,
      conflicts: proposal.conflicts,
      warnings: proposal.warnings,
      expected_fingerprint: proposal.fingerprint || null,
      next_step:
        proposal.conflicts.length > 0
          ? "Resolve the conflicts by hand in YNAB or with the update tools; this entry will not be undone automatically."
          : `Call ${proposal.undo_tool} with entry_id and expected_fingerprint.`,
    };
  },
});

async function send(s: WriteServices, request: PlannedRequest): Promise<unknown> {
  switch (request.method) {
    case "POST":
      return s.ynab.post(request.path, request.body);
    case "PUT":
      return s.ynab.put(request.path, request.body);
    case "PATCH":
      return s.ynab.patch(request.path, request.body);
    case "DELETE":
      return s.ynab.delete(request.path);
  }
}

/** For recreated entities, an audit entry that can itself be undone (deleting the recreation). */
function auditUndo(plan: UndoPlan, responses: unknown[]): UndoPlan | null {
  if (plan.type === "recreate_transaction") {
    const created = createdTransactions(responses[0]);
    return created.length > 0 ? { type: "delete_transactions", rows: created.map((t) => ({ id: t.id, expected: snapshotFields(t) })) } : null;
  }
  if (plan.type === "recreate_scheduled_transaction") {
    const st = (responses[0] as { data?: { scheduled_transaction?: ScheduledTransaction } }).data?.scheduled_transaction;
    return st ? { type: "delete_scheduled_transaction", id: st.id, expected: scheduledBody(st) } : null;
  }
  return null;
}

async function executeUndo(s: WriteServices, input: { entry_id: string; expected_fingerprint?: string | undefined }, tool: "undo_operation" | "undo_create_by_delete") {
  const id = entryId(input.entry_id);
  const entry = getEntry(s.sql, s.owner, id);
  const plan = entry.undo;
  if (entry.status !== "recorded" || !plan) {
    const proposal = await proposeUndo(s, entry);
    throw new SafetyError(proposal.conflicts.join(" ") || `Entry ${id} cannot be undone.`);
  }
  const destructive = DESTRUCTIVE_UNDO_TYPES.has(plan.type);
  if (destructive && tool !== "undo_create_by_delete") {
    throw new SafetyError(`Undoing entry ${id} deletes what it created in YNAB; use undo_create_by_delete, which asks a person to approve.`);
  }
  if (!destructive && tool !== "undo_operation") {
    throw new SafetyError(`Entry ${id} does not delete anything when undone; use undo_operation.`);
  }
  if (!reserveUndo(s.sql, s.owner, id)) throw new SafetyError(`Entry ${id} is no longer undoable (another undo may be running).`);

  let proposal;
  try {
    proposal = await proposeUndo(s, entry);
  } catch (error) {
    releaseUndo(s.sql, s.owner, id);
    throw error;
  }
  if (proposal.conflicts.length > 0) {
    releaseUndo(s.sql, s.owner, id);
    throw new SafetyError(`Undo refused, nothing was changed: ${proposal.conflicts.join(" ")}`);
  }
  if (input.expected_fingerprint !== undefined && input.expected_fingerprint !== proposal.fingerprint) {
    releaseUndo(s.sql, s.owner, id);
    throw new PreviewError("Stale undo preview: YNAB state changed since preview_undo. Nothing was changed; preview again.");
  }

  const responses: unknown[] = [];
  try {
    for (const request of proposal.requests) responses.push(await send(s, request));
  } catch (error) {
    if (responses.length === 0 && !isUncertain(error)) {
      releaseUndo(s.sql, s.owner, id);
      throw error;
    }
    const status = isUncertain(error) ? "undo_uncertain" : "undo_failed";
    const note = `Undo stopped after ${responses.length} of ${proposal.requests.length} request(s): ${describeError(error)}`;
    failUndo(s.sql, s.owner, id, status, note);
    throw new Error(`${status === "undo_uncertain" ? "UNCERTAIN" : "PARTIAL"} UNDO: ${note}. Check YNAB before doing anything else; the entry is marked ${status}.`);
  }

  const auditId = crypto.randomUUID();
  const undo = auditUndo(plan, responses);
  const audit: JournalInput = {
    budget_id: entry.budget_id,
    tool,
    summary: `Undid: ${entry.summary}`.slice(0, 1000),
    undo,
    note: `Reverses entry ${id}.${proposal.warnings.length ? ` ${proposal.warnings.join(" ")}` : ""}`,
    after: responses.map((r) => (r as { data?: unknown }).data ?? null),
  };
  completeUndo(s.sql, s.owner, s.now(), id, auditId, audit);
  return {
    undone: true,
    entry_id: id,
    description: proposal.description,
    requests_sent: proposal.requests.length,
    audit_entry_id: auditId,
    audit_undo_tool: undo ? (DESTRUCTIVE_UNDO_TYPES.has(undo.type) ? "undo_create_by_delete" : "undo_operation") : null,
    warnings: proposal.warnings,
    rate_limit: s.ynab.rateLimit ?? null,
  };
}

const undoInput = object({
  entry_id: id("Entry ID from list_undo_history or a write's undo_entry_id."),
  expected_fingerprint: string({ description: "Fingerprint from preview_undo; the undo runs only if it still matches." }).optional(),
});

export const undoOperation = defineMutation({
  name: "undo_operation",
  title: "Undo a write",
  description:
    "Reverse a journaled write that does not need deleting anything: restore previous transaction, category, payee, scheduled or assigned values, or recreate something that was deleted. Refused, with nothing changed, if the data was edited since. Use preview_undo first.",
  input: undoInput,
  run: (s, input) => executeUndo(s, input, "undo_operation"),
});

export const undoCreateByDelete = defineMutation({
  name: "undo_create_by_delete",
  title: "Undo a create by deleting it (needs approval)",
  description:
    "Reverse a journaled create by deleting the transactions or scheduled transaction it made. Always asks a person to approve. Refused if they were edited since they were created. Use preview_undo first.",
  input: undoInput,
  destructive: true,
  run: (s, input) => executeUndo(s, input, "undo_create_by_delete"),
});

export const undoGroup: ToolGroup = {
  key: "undo",
  title: "Undo journal",
  description: "Review the journal of writes and safely reverse them.",
  tools: [listUndoHistory, getUndoEntry, previewUndo, undoOperation, undoCreateByDelete],
};
