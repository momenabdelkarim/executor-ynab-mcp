/**
 * The one path every YNAB write takes:
 *
 * 1. The tool builds a `WritePlan` from validated input and fresh YNAB state: the exact requests
 *    it will send, and the state those requests depend on.
 * 2. `dry_run: true` stores a single-use preview token bound to the plan's fingerprint and returns
 *    the plan without writing anything.
 * 3. With `preview_token`, the token is claimed (spent) and the fingerprint of a freshly rebuilt
 *    plan must equal the previewed one, or nothing is sent.
 * 4. Duplicate receipts are reserved for creates, the planned requests are sent once each in order
 *    (never retried), the result is verified, and an undo journal entry is recorded.
 *
 * SQLite work happens in short synchronous transactions between network calls, never across one.
 */
import { fingerprint } from "../core/canonical.ts";
import { PreviewError, SafetyError, UncertainOutcomeError, YnabApiError, describeError } from "../core/errors.ts";
import { previewMode } from "../core/validate.ts";
import type { WriteServices } from "../services.ts";
import { recordEntry, type JournalInput } from "../store/journal.ts";
import { claimPreview, issuePreview } from "../store/previews.ts";
import { reserveReceipts, settleReceipts } from "../store/receipts.ts";
import { undoToolFor } from "../undo/types.ts";
import type { HttpMethod } from "../ynab/client.ts";

export interface PlannedRequest {
  method: Exclude<HttpMethod, "GET">;
  path: string;
  body?: unknown;
}

export interface WritePlan<R> {
  tool: string;
  budget_id: string;
  /** One sentence a person can approve, such as "Create -12.34 USD at Grocer on 2026-12-01". */
  summary: string;
  /** The exact writes, sent in order. Their bodies are what the preview fingerprint covers. */
  requests: PlannedRequest[];
  /** Fresh state the requests were computed from; a change invalidates a preview. */
  state?: unknown;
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
   * Requests that reverse already-completed steps when a later step fails. Sent once each, in
   * order; a failure there is reported, never retried.
   */
  compensate?: (completed: number, responses: unknown[]) => PlannedRequest[];
  /** Journal entry for a partial failure the compensation could not reverse. */
  journalPartial?: (completed: number, responses: unknown[]) => JournalInput | null;
}

export interface WriteControls {
  dry_run?: boolean | undefined;
  preview_token?: string | undefined;
  allow_duplicate?: boolean | undefined;
}

export type WriteOutcome<R> =
  | {
      dry_run: true;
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
      dry_run: false;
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

/** Whether a failure leaves the outcome of a write unknown. */
export function isUncertain(error: unknown): boolean {
  return error instanceof UncertainOutcomeError || (error instanceof YnabApiError && error.status >= 500);
}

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

/** Fingerprint of a plan, bound to the tool, account and plan ID. */
export function planFingerprint(s: WriteServices, plan: Pick<WritePlan<unknown>, "tool" | "budget_id" | "requests" | "state">): Promise<string> {
  return fingerprint({ tool: plan.tool, owner: s.owner, budget_id: plan.budget_id, requests: plan.requests, state: plan.state ?? null });
}

export async function runWrite<R extends object>(s: WriteServices, controls: WriteControls, plan: WritePlan<R>): Promise<WriteOutcome<R>> {
  const mode = previewMode(controls);
  if (plan.requests.length === 0) throw new SafetyError("Nothing to write: the request would not change anything.");
  const fp = await planFingerprint(s, plan);
  const warnings = [...(plan.warnings ?? [])];

  if (mode === "dry_run") {
    const issued = await issuePreview(s.sql, s.owner, s.now(), { tool: plan.tool, budget_id: plan.budget_id, fingerprint: fp, summary: plan.summary });
    return {
      dry_run: true,
      ...issued,
      fingerprint: fp,
      summary: plan.summary,
      requests: plan.requests,
      details: plan.details ?? {},
      warnings,
      next_step: `Nothing was written. To apply exactly this, call ${plan.tool} again with the same arguments plus preview_token (single use, expires ${issued.expires_at}).`,
    };
  }

  let previewVerified = false;
  if (mode === "execute_preview") {
    const expected = await claimPreview(s.sql, s.owner, s.now(), controls.preview_token as string, plan.tool, plan.budget_id);
    if (expected !== fp) {
      throw new PreviewError(
        "Stale preview: the exact IDs, amounts or current YNAB state changed since the dry run. Nothing was written. Run a new dry run and review it.",
      );
    }
    previewVerified = true;
  }

  const receiptIds = plan.receipts?.length
    ? reserveReceipts(s.sql, s.owner, s.now(), plan.budget_id, plan.tool, plan.receipts, controls.allow_duplicate === true, () => crypto.randomUUID())
    : [];

  const responses: unknown[] = [];
  try {
    for (const request of plan.requests) responses.push(await send(s, request));
  } catch (error) {
    settleReceipts(s.sql, receiptIds, isUncertain(error) ? "uncertain" : "failed");
    if (responses.length === 0) throw error;
    throw await handlePartial(s, plan, responses, error);
  }

  const result = await plan.finish(responses);
  const mismatches = plan.verify ? plan.verify(result) : [];
  if (mismatches.length > 0) warnings.push("YNAB's response differs from what was requested; check the mismatches before relying on this write.");
  const entryInput = plan.journal ? plan.journal(result) : null;
  const entryId = entryInput ? crypto.randomUUID() : null;
  if (entryInput && entryId) {
    const note = mismatches.length > 0 ? `${entryInput.note ? `${entryInput.note} ` : ""}Verification mismatches: ${mismatches.join("; ")}` : entryInput.note;
    const input = note === undefined ? entryInput : { ...entryInput, note };
    s.sql.transaction((tx) => {
      recordEntry(tx, s.owner, s.now(), entryId, input);
    });
  }
  settleReceipts(s.sql, receiptIds, "completed", entryId ?? undefined);
  return {
    ...result,
    dry_run: false,
    summary: plan.summary,
    preview_verified: previewVerified,
    undo_entry_id: entryId,
    undo_tool: entryInput?.undo ? undoToolFor(entryInput.undo) : null,
    verification: { ok: mismatches.length === 0, mismatches },
    warnings,
    rate_limit: s.ynab.rateLimit ?? null,
  };
}

/** A later step failed after earlier ones succeeded: compensate once, or journal what remains. */
async function handlePartial<R>(s: WriteServices, plan: WritePlan<R>, responses: unknown[], error: unknown): Promise<Error> {
  const completed = responses.length;
  const failure = describeError(error);
  const compensation = plan.compensate ? plan.compensate(completed, responses) : [];
  if (compensation.length > 0) {
    try {
      for (const request of compensation) await send(s, request);
      return new Error(
        `Step ${completed + 1} of ${plan.requests.length} failed (${failure}). The ${completed} completed step(s) were reversed, so nothing should have changed. Check current state before trying again.`,
      );
    } catch (compensationError) {
      const note = `Compensation failed: ${describeError(compensationError)}`;
      const entry = plan.journalPartial?.(completed, responses);
      if (entry) {
        const id = crypto.randomUUID();
        s.sql.transaction((tx) => {
          recordEntry(tx, s.owner, s.now(), id, { ...entry, note: `${entry.note ?? ""} ${note}`.trim() });
        });
        return new Error(
          `PARTIAL WRITE: step ${completed + 1} of ${plan.requests.length} failed (${failure}) and reversing the completed step(s) also failed. Undo journal entry ${id} records how to restore them.`,
        );
      }
      return new Error(`PARTIAL WRITE: step ${completed + 1} of ${plan.requests.length} failed (${failure}); reversing the completed steps also failed (${note}). Inspect YNAB now.`);
    }
  }
  const entry = plan.journalPartial?.(completed, responses);
  if (entry) {
    const id = crypto.randomUUID();
    s.sql.transaction((tx) => {
      recordEntry(tx, s.owner, s.now(), id, entry);
    });
    return new Error(`PARTIAL WRITE: step ${completed + 1} of ${plan.requests.length} failed (${failure}). Undo journal entry ${id} records the completed steps.`);
  }
  return new Error(`PARTIAL WRITE: step ${completed + 1} of ${plan.requests.length} failed (${failure}) after ${completed} step(s) succeeded. Inspect YNAB now.`);
}
