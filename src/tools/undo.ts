/**
 * Undo journal tools. Every YNAB write this app makes is journaled in its own SQLite database with
 * before/after snapshots and a plan to reverse it. An undo first reads current state and refuses
 * if anything changed since the original write, so it never overwrites a newer edit.
 *
 * Undos that only restore or recreate data run without approval (undo_operation). Undoing a
 * create means deleting what it made, so that has its own tool, undo_create_by_delete, which
 * always asks a person to approve, like the delete tools.
 */
import { LIMITS } from "../config.ts";
import { InputError, PreviewError, SafetyError, UncertainOutcomeError, describeError } from "../core/errors.ts";
import { boundedInt, readBudgetId, writeBudgetId } from "../core/validate.ts";
import type { WriteServices } from "../services.ts";
import { completeUndo, failUndo, getEntry, listEntries, releaseUndo, reserveUndo, type JournalEntry, type JournalInput, type UndoProgress } from "../store/journal.ts";
import { createdTransactions, proposeUndo, remainingPlan, type UndoProposal } from "../undo/engine.ts";
import { DESTRUCTIVE_UNDO_TYPES, type UndoPlan } from "../undo/types.ts";
import { snapshotFields } from "../ynab/transactions.ts";
import { scheduledBody } from "../ynab/scheduled.ts";
import type { ScheduledTransaction } from "../ynab/types.ts";
import { defineMutation, defineQuery, type ToolGroup } from "./define.ts";
import { boolean, budgetIdRead, budgetIdWrite, id, integer, object, string } from "./schemas.ts";
import { isUncertain, send } from "./write.ts";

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
    undo_progress: entry.progress,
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
  input: object({ entry_id: id("Entry ID from list_undo_history."), budget_id: budgetIdWrite().optional() }),
  run: async (s, input) => {
    const entry = getEntry(s.sql, s.owner, entryId(input.entry_id));
    if (input.budget_id !== undefined && writeBudgetId(input.budget_id) !== entry.budget_id) {
      throw new SafetyError(`Entry ${entry.id} belongs to plan ${entry.budget_id}, not ${input.budget_id}.`);
    }
    const proposal = await proposeUndo(s, entry);
    // The undo call repeats these reads, then must fit every write in the same request budget.
    const readsUsed = s.ynab.maxRequests - s.ynab.remainingRequests;
    if (readsUsed + proposal.requests.length > s.ynab.maxRequests) {
      proposal.conflicts.push(
        `This undo needs ${readsUsed} read(s) and ${proposal.requests.length} write(s), more than one call's ${s.ynab.maxRequests} YNAB requests.`,
      );
    }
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
      budget_id: entry.budget_id,
      write_requests: proposal.requests.length,
      next_step:
        proposal.conflicts.length > 0
          ? "Resolve the conflicts by hand in YNAB or with the update tools; this entry will not be undone automatically."
          : `Call ${proposal.undo_tool} with entry_id, budget_id "${entry.budget_id}" and this expected_fingerprint.`,
    };
  },
});

/** For recreated entities, an audit entry that can itself be undone (deleting the recreation). */
function auditUndo(plan: UndoPlan, responses: unknown[]): UndoPlan | null {
  if (plan.type === "recreate_transaction") {
    const created = createdTransactions(responses[0]).filter((t) => t && typeof t === "object" && typeof t.id === "string");
    return created.length > 0 ? { type: "delete_transactions", rows: created.map((t) => ({ id: t.id, expected: snapshotFields(t) })) } : null;
  }
  if (plan.type === "recreate_scheduled_transaction") {
    const st = (responses[0] as { data?: { scheduled_transaction?: ScheduledTransaction } } | null)?.data?.scheduled_transaction;
    return st ? { type: "delete_scheduled_transaction", id: st.id, expected: scheduledBody(st) } : null;
  }
  return null;
}

class UnconfirmedResponse extends Error {
  readonly mismatches: string[];
  constructor(mismatches: string[]) {
    super(`YNAB's answer did not confirm the change: ${mismatches.join("; ")}`);
    this.mismatches = mismatches;
  }
}

interface UndoInput {
  entry_id: string;
  budget_id: string;
  expected_fingerprint: string;
}

async function executeUndo(s: WriteServices, input: UndoInput, tool: "undo_operation" | "undo_create_by_delete") {
  const id = entryId(input.entry_id);
  const budgetId = writeBudgetId(input.budget_id);
  const expectedFingerprint = fingerprintInput(input.expected_fingerprint);
  const entry = getEntry(s.sql, s.owner, id);
  if (entry.budget_id !== budgetId) {
    throw new SafetyError(`Entry ${id} belongs to plan ${entry.budget_id}, not ${budgetId}. Nothing was changed.`);
  }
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

  let proposal: UndoProposal;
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
  if (expectedFingerprint !== proposal.fingerprint) {
    releaseUndo(s.sql, s.owner, id);
    throw new PreviewError("Stale undo preview: YNAB state changed since preview_undo. Nothing was changed; preview again.");
  }
  // Every write must fit in what is left of this call's request budget, or none is sent.
  if (proposal.requests.length > s.ynab.remainingRequests) {
    releaseUndo(s.sql, s.owner, id);
    throw new SafetyError(
      `Undoing entry ${id} needs ${proposal.requests.length} YNAB write request(s), but only ${s.ynab.remainingRequests} of this call's ${s.ynab.maxRequests} remain after reading current state. Nothing was changed.`,
    );
  }

  const responses: unknown[] = [];
  try {
    for (const [index, request] of proposal.requests.entries()) {
      const response = await send(s, request);
      const mismatches = proposal.checkResponse(index, response);
      if (mismatches.length > 0) throw new UnconfirmedResponse(mismatches);
      responses.push(response);
    }
  } catch (error) {
    const confirmed = responses.length;
    const unconfirmed = error instanceof UnconfirmedResponse;
    const uncertain = unconfirmed || isUncertain(error);
    if (confirmed === 0 && !uncertain) {
      // YNAB refused the first request: nothing changed.
      releaseUndo(s.sql, s.owner, id);
      throw error;
    }
    const completedIds = proposal.targets.slice(0, confirmed).flat();
    const inFlight = proposal.targets[confirmed] ?? [];
    const notSent = proposal.targets.slice(confirmed + 1).flat();
    const remaining = remainingPlan(plan, new Set([...inFlight, ...notSent]));
    const resumeId = remaining ? crypto.randomUUID() : null;
    const progress: UndoProgress = {
      completed: completedIds,
      in_flight: inFlight.length === 1 ? (inFlight[0] as string) : inFlight.length > 1 ? inFlight.join(",") : null,
      in_flight_outcome: unconfirmed ? "unconfirmed" : uncertain ? "uncertain" : "not_applied",
      not_sent: notSent,
      resume_entry_id: resumeId,
    };
    const status = uncertain ? "undo_uncertain" : "undo_failed";
    const note = `Undo stopped at request ${confirmed + 1} of ${proposal.requests.length}: ${describeError(error)}. Confirmed: ${completedIds.length}; not sent: ${notSent.length}.`;
    const resume =
      remaining && resumeId
        ? {
            id: resumeId,
            input: {
              budget_id: entry.budget_id,
              tool: entry.tool,
              summary: `REMAINDER of entry ${id}: ${entry.summary}`,
              undo: remaining,
              note: `What was left when undoing entry ${id} stopped. Preview it with preview_undo: rows already reversed are skipped.`,
            } satisfies JournalInput,
          }
        : null;
    try {
      failUndo(s.sql, s.owner, s.now(), id, status, note, progress, resume);
    } catch (journalError) {
      throw new UncertainOutcomeError(
        `${status === "undo_uncertain" ? "UNCERTAIN" : "PARTIAL"} UNDO: ${note} Recording this progress also failed (${describeError(journalError)}); confirmed IDs: ${completedIds.join(", ") || "none"}. Check YNAB before doing anything else.`,
      );
    }
    const resumeHint = resumeId ? ` Entry ${resumeId} holds the rest (${remaining && "rows" in remaining ? remaining.rows.length : 0} row(s)); preview_undo it to continue.` : "";
    throw new UncertainOutcomeError(
      `${status === "undo_uncertain" ? "UNCERTAIN" : "PARTIAL"} UNDO: ${note} Entry ${id} is marked ${status}; get_undo_entry shows exactly which IDs were reversed.${resumeHint} Check YNAB before doing anything else.`,
    );
  }

  const auditId = crypto.randomUUID();
  const undo = auditUndo(plan, responses);
  const audit: JournalInput = {
    budget_id: entry.budget_id,
    tool,
    summary: `Undid: ${entry.summary}`,
    undo,
    note: `Reverses entry ${id}.${proposal.warnings.length ? ` ${proposal.warnings.join(" ")}` : ""}`,
    after: responses.map((r) => (r as { data?: unknown } | null)?.data ?? null),
  };
  try {
    completeUndo(s.sql, s.owner, s.now(), id, auditId, audit);
  } catch (error) {
    throw new Error(
      `The undo was applied and confirmed by YNAB, but recording it failed (${describeError(error)}). Entry ${id} stays reserved so it cannot be undone twice; check YNAB.`,
    );
  }
  return {
    undone: true,
    entry_id: id,
    description: proposal.description,
    requests_sent: proposal.requests.length,
    verified: true,
    audit_entry_id: auditId,
    audit_undo_tool: undo ? (DESTRUCTIVE_UNDO_TYPES.has(undo.type) ? "undo_create_by_delete" : "undo_operation") : null,
    warnings: proposal.warnings,
    rate_limit: s.ynab.rateLimit ?? null,
  };
}

function fingerprintInput(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw new InputError("expected_fingerprint is required: call preview_undo first and pass the expected_fingerprint it returns.");
  }
  return value;
}

const undoInput = object({
  entry_id: id("Entry ID from list_undo_history or a write's undo_entry_id."),
  budget_id: budgetIdWrite(),
  expected_fingerprint: string({ description: "expected_fingerprint from preview_undo; the undo runs only if it still matches.", pattern: "^[0-9a-f]{64}$" }),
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
