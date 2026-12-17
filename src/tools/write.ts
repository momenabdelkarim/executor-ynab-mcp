/**
 * The one path every YNAB write takes:
 *
 * 1. The tool builds a `WritePlan` from validated input and fresh YNAB state: the exact requests
 *    it will send, the state those requests depend on, and the safety overrides that allowed them.
 * 2. `mode: "preview"` stores a single-use preview token bound to the plan's fingerprint and
 *    returns the plan without writing anything.
 * 3. `mode: "execute"` needs that token. It is claimed (spent) and the fingerprint of a freshly
 *    rebuilt plan must equal the previewed one, or nothing is sent. Only approval-gated deletes
 *    (`runApprovedWrite`) skip the preview, because a person approves each one.
 * 4. Duplicate receipts are reserved for creates, the planned requests are sent once each in order
 *    (never retried), the result is verified, and an undo journal entry is recorded.
 *
 * The fingerprint covers the tool, account, plan, exact request bodies, the YNAB state they were
 * computed from (balances, duplicate status and so on), every safety override (`allow_duplicate`,
 * `allow_overspend`) and the currency precision of every plan the call read.
 *
 * Failures. A write refused locally or definitively by YNAB changed nothing. Any other failure
 * after a request was sent is uncertain: duplicate receipts stay `uncertain` (blocking a blind
 * repeat) and an `outcome_uncertain` journal entry records what was sent, even when YNAB's answer
 * could not be read or the journal entry for a successful write could not be saved. A multi-step
 * write may supply `recover`, which re-reads YNAB to decide what actually happened before it
 * reverses anything.
 *
 * SQLite work happens in short synchronous transactions between network calls, never across one,
 * and a successful write records its journal entry and settles its receipts in one transaction.
 * Executor workflows: `step.runMutation` runs a whole mutation as one durable step. Do not wrap
 * these tools in a workflow that can replay a step, and never call one from inside another
 * operation's SQLite transaction; see README "Workflows".
 */
import { fingerprint } from "../core/canonical.ts";
import { PreviewError, SafetyError, UncertainOutcomeError, describeError, isUncertain } from "../core/errors.ts";
import { writeMode } from "../core/validate.ts";
import type { WriteServices } from "../services.ts";
import { insertEntry, recordEntry, type JournalInput } from "../store/journal.ts";
import { claimPreview, issuePreview } from "../store/previews.ts";
import { reserveReceipts, settleReceipts, settleReceiptsIn, type ReceiptOutcome } from "../store/receipts.ts";
import type { HttpMethod } from "../ynab/client.ts";

export interface PlannedRequest {
  method: Exclude<HttpMethod, "GET">;
  path: string;
  body?: unknown;
}

/** A step of a multi-step write failed. */
export interface StepFailure {
  /** Steps YNAB confirmed before the failure. */
  completed: number;
  responses: unknown[];
  error: unknown;
  /** True unless the failed step was refused locally or definitively by YNAB. */
  uncertain: boolean;
}

export type Recovery =
  /** A fresh read proved every step was applied; continue as a success with these responses. */
  | { kind: "applied"; responses: unknown[]; note: string }
  /** The write did not complete. `journal` records what was observed and, if possible, how to undo it. */
  | { kind: "failed"; message: string; journal: JournalInput | null; uncertain: boolean };

export interface WritePlan<R> {
  tool: string;
  budget_id: string;
  /** One sentence a person can approve, such as "Create -12.34 USD at Grocer on 2026-12-01". */
  summary: string;
  /** The exact writes, sent in order. Their bodies are what the preview fingerprint covers. */
  requests: PlannedRequest[];
  /** Fresh state the requests were computed from or checked against; a change invalidates a preview. */
  state?: unknown;
  /** Normalized safety overrides that allowed this write (allow_overspend...). Fingerprinted. */
  safety?: Record<string, unknown>;
  /** Extra preview detail for people (formatted amounts, names). Not fingerprinted. */
  details?: Record<string, unknown>;
  warnings?: string[];
  /** Duplicate-protection keys for creates without an import_id. */
  receipts?: string[];
  /** Build the tool's result from the responses, in request order. */
  finish: (responses: unknown[]) => R | Promise<R>;
  /** Check the result against the request; return human-readable mismatches. */
  verify?: (result: R) => string[];
  /** The undo journal entry for a completed write, or null for none. */
  journal?: (result: R) => JournalInput | null;
  /**
   * Decide what a failed step left behind by reading YNAB again, and reverse completed steps only
   * when that read proves it is safe. Without it, a failure is journaled as uncertain or partial.
   */
  recover?: (failure: StepFailure) => Promise<Recovery>;
}

export interface WriteControls {
  mode?: unknown;
  preview_token?: unknown;
  allow_duplicate?: unknown;
}

export type WriteOutcome<R> =
  | {
      mode: "preview";
      preview_token: string;
      expires_at: string;
      fingerprint: string;
      summary: string;
      requests: PlannedRequest[];
      details: Record<string, unknown>;
      warnings: string[];
      next_step: string;
    }
  | (R & {
      mode: "execute" | "approved";
      summary: string;
      preview_verified: boolean;
      undo_entry_id: string | null;
      undo_tool: string | null;
      verification: { ok: boolean; mismatches: string[] };
      warnings: string[];
      rate_limit: { used: number; limit: number } | null;
    });

/** Drop internal fields (`raw`, `raws`) a plan's `finish` kept for verification and journaling. */
export function stripRaw<T extends object>(result: T): Omit<T, "raw" | "raws"> {
  const { raw: _raw, raws: _raws, ...rest } = result as T & { raw?: unknown; raws?: unknown };
  return rest;
}

export { isUncertain };

export async function send(s: WriteServices, request: PlannedRequest): Promise<unknown> {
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

/** The `data` member of a YNAB response, for journaling. */
export function dataOf(response: unknown): unknown {
  return (response as { data?: unknown } | null)?.data ?? null;
}

/** Fingerprint of a plan, bound to the tool, account, plan ID, safety overrides and currency precision. */
export function planFingerprint(
  s: WriteServices,
  plan: Pick<WritePlan<unknown>, "tool" | "budget_id" | "requests" | "state" | "safety">,
  controls: WriteControls = {},
): Promise<string> {
  return fingerprint({
    tool: plan.tool,
    owner: s.owner,
    budget_id: plan.budget_id,
    requests: plan.requests,
    state: plan.state ?? null,
    safety: { allow_duplicate: controls.allow_duplicate === true, ...(plan.safety ?? {}) },
    currencies: s.currenciesUsed(),
  });
}

/** A routine write: preview, or execute a matching preview. */
export async function runWrite<R extends object>(s: WriteServices, controls: WriteControls, plan: WritePlan<R>): Promise<WriteOutcome<R>> {
  const mode = writeMode(controls);
  if (plan.requests.length === 0) throw new SafetyError("Nothing to write: the request would not change anything.");
  const fp = await planFingerprint(s, plan, controls);
  const warnings = [...(plan.warnings ?? [])];

  if (mode === "preview") {
    const issued = await issuePreview(s.sql, s.owner, s.now(), { tool: plan.tool, budget_id: plan.budget_id, fingerprint: fp, summary: plan.summary });
    return {
      mode: "preview",
      ...issued,
      fingerprint: fp,
      summary: plan.summary,
      requests: plan.requests,
      details: plan.details ?? {},
      warnings,
      next_step: `Nothing was written. To apply exactly this, call ${plan.tool} again with the same arguments, mode: "execute" and preview_token (single use, expires ${issued.expires_at}).`,
    };
  }

  const expected = await claimPreview(s.sql, s.owner, s.now(), controls.preview_token as string, plan.tool, plan.budget_id);
  if (expected !== fp) {
    throw new PreviewError(
      "Stale preview: the exact IDs, amounts, safety overrides or current YNAB state (balances, duplicates, currency precision) changed since the preview. Nothing was written. Preview again and review it.",
    );
  }
  return execute(s, plan, controls, "execute", warnings);
}

/** A destructive write that Executor gates with `approval: always()`: a person approves each call. */
export async function runApprovedWrite<R extends object>(s: WriteServices, plan: WritePlan<R>): Promise<WriteOutcome<R>> {
  if (plan.requests.length === 0) throw new SafetyError("Nothing to write: the request would not change anything.");
  return execute(s, plan, {}, "approved", [...(plan.warnings ?? [])]);
}

async function execute<R extends object>(
  s: WriteServices,
  plan: WritePlan<R>,
  controls: WriteControls,
  mode: "execute" | "approved",
  warnings: string[],
): Promise<WriteOutcome<R>> {
  const receiptIds = plan.receipts?.length
    ? reserveReceipts(s.sql, s.owner, s.now(), plan.budget_id, plan.tool, plan.receipts, controls.allow_duplicate === true, () => crypto.randomUUID())
    : [];

  let responses: unknown[] = [];
  try {
    for (const request of plan.requests) responses.push(await send(s, request));
  } catch (error) {
    const recovered = await handleFailure(s, plan, receiptIds, responses, error);
    responses = recovered.responses;
    warnings.push(recovered.note);
  }
  return complete(s, plan, receiptIds, responses, mode, warnings);
}

/** Settle receipts without letting a SQLite failure hide the write's own outcome. */
function settleQuietly(s: WriteServices, ids: readonly string[], outcome: ReceiptOutcome): void {
  try {
    settleReceipts(s.sql, ids, outcome);
  } catch {
    // A pending receipt still blocks a repeat, which is the safe failure.
  }
}

/** Record a journal entry on its own; null if even that fails. */
function recordQuietly(s: WriteServices, entry: JournalInput): string | null {
  try {
    const id = crypto.randomUUID();
    s.sql.transaction((tx) => {
      recordEntry(tx, s.owner, s.now(), id, entry);
    });
    return id;
  } catch {
    return null;
  }
}

/**
 * A step failed. Returns only when `recover` proved the whole write was applied; otherwise
 * settles receipts, journals what is known, and throws.
 */
async function handleFailure<R>(
  s: WriteServices,
  plan: WritePlan<R>,
  receiptIds: string[],
  responses: unknown[],
  error: unknown,
): Promise<{ responses: unknown[]; note: string }> {
  const completed = responses.length;
  const uncertain = isUncertain(error);
  const step = `Step ${completed + 1} of ${plan.requests.length}`;
  const failure = describeError(error);

  // Refused before anything was applied: nothing changed, nothing to recover or journal.
  if (completed === 0 && !uncertain) {
    settleQuietly(s, receiptIds, "failed");
    throw error;
  }

  if (plan.recover) {
    let recovery: Recovery;
    try {
      recovery = await plan.recover({ completed, responses: [...responses], error, uncertain });
    } catch (recoverError) {
      recovery = {
        kind: "failed",
        uncertain: true,
        message: `${step} failed (${failure}), and reading YNAB to check what was applied also failed (${describeError(recoverError)}). Nothing was reversed. Inspect YNAB now.`,
        journal: {
          budget_id: plan.budget_id,
          tool: plan.tool,
          summary: `UNCERTAIN: ${plan.summary}`,
          undo: null,
          uncertain: true,
          // The state the plan was built from (for a money move, both categories' balances), so the
          // prior values are kept even though YNAB could not be read again.
          ...(plan.state === undefined ? {} : { before: plan.state }),
          after: { completed_steps: completed, responses: responses.map(dataOf), failed_request: plan.requests[completed] ?? null },
          note: `${step} failed: ${failure}. Recovery read failed: ${describeError(recoverError)}`,
        },
      };
    }
    if (recovery.kind === "applied") return { responses: recovery.responses, note: recovery.note };
    settleQuietly(s, receiptIds, recovery.uncertain || completed > 0 ? "uncertain" : "failed");
    const id = recovery.journal ? recordQuietly(s, recovery.journal) : null;
    const message = `${recovery.message}${id ? ` Undo journal entry ${id} records what was observed.` : ""}`;
    throw recovery.uncertain ? new UncertainOutcomeError(message) : new Error(message);
  }

  settleQuietly(s, receiptIds, "uncertain");
  const id = recordQuietly(s, {
    budget_id: plan.budget_id,
    tool: plan.tool,
    summary: `${uncertain ? "UNCERTAIN" : "PARTIAL"}: ${plan.summary}`,
    undo: null,
    uncertain: true,
    after: { completed_steps: completed, responses: responses.map(dataOf), failed_request: plan.requests[completed] ?? null },
    note: `${step} failed: ${failure}`,
  });
  const where = id ? ` Undo journal entry ${id} records it.` : " Inspect YNAB now.";
  if (completed === 0) throw new UncertainOutcomeError(`${failure}${where}`);
  throw new UncertainOutcomeError(`PARTIAL WRITE: ${step.toLowerCase()} failed (${failure}) after ${completed} step(s) succeeded.${where}`);
}

/** Every request was applied: build, verify and journal the result. */
async function complete<R extends object>(
  s: WriteServices,
  plan: WritePlan<R>,
  receiptIds: string[],
  responses: unknown[],
  mode: "execute" | "approved",
  warnings: string[],
): Promise<WriteOutcome<R>> {
  let result: R;
  let mismatches: string[];
  let entryInput: JournalInput | null;
  try {
    result = await plan.finish(responses);
    mismatches = plan.verify ? plan.verify(result) : [];
    entryInput = plan.journal ? plan.journal(result) : null;
  } catch (error) {
    // YNAB answered 2xx, but its answer could not be processed: the write probably happened.
    settleQuietly(s, receiptIds, "uncertain");
    const id = recordQuietly(s, {
      budget_id: plan.budget_id,
      tool: plan.tool,
      summary: `UNCERTAIN: ${plan.summary}`,
      undo: null,
      uncertain: true,
      after: responses.map(dataOf),
      note: `YNAB accepted the write, but its response could not be processed: ${describeError(error)}`,
    });
    throw new UncertainOutcomeError(
      `YNAB accepted the write, but its response could not be processed (${describeError(error)}). It was probably applied and was not retried: check current state before trying again.${id ? ` Undo journal entry ${id} records it.` : ""}`,
    );
  }
  if (mismatches.length > 0) warnings.push("YNAB's response differs from what was requested; check the mismatches before relying on this write.");
  const entryId = entryInput ? crypto.randomUUID() : null;
  // What was actually stored: an undo plan too large to keep is dropped and the entry is audit-only.
  let undoTool: string | null = null;
  try {
    s.sql.transaction((tx) => {
      if (entryInput && entryId) {
        const note = mismatches.length > 0 ? `${entryInput.note ? `${entryInput.note} ` : ""}Verification mismatches: ${mismatches.join("; ")}` : entryInput.note;
        undoTool = insertEntry(tx, s.owner, s.now(), entryId, note === undefined ? entryInput : { ...entryInput, note }).undo_tool;
      }
      settleReceiptsIn(tx, receiptIds, "completed", entryId ?? undefined);
    });
  } catch (error) {
    settleQuietly(s, receiptIds, "uncertain");
    const id = recordQuietly(s, {
      budget_id: plan.budget_id,
      tool: plan.tool,
      summary: `UNRECORDED: ${plan.summary}`,
      undo: null,
      uncertain: true,
      note: `The write was applied, but its full journal entry could not be saved: ${describeError(error)}`,
    });
    throw new Error(
      `The write was applied in YNAB, but recording it in the undo journal failed (${describeError(error)}). Duplicate protection was kept.${id ? ` Entry ${id} records that it happened.` : " Inspect YNAB now."}`,
    );
  }
  return {
    ...result,
    mode,
    summary: plan.summary,
    preview_verified: mode === "execute",
    undo_entry_id: entryId,
    undo_tool: undoTool,
    verification: { ok: mismatches.length === 0, mismatches },
    warnings,
    rate_limit: s.ynab.rateLimit ?? null,
  };
}
