/**
 * Single-use preview tokens in app SQLite. A preview (mode "preview") stores the SHA-256 of a random token with
 * the fingerprint of the exact write it previewed (tool, account, plan, entity IDs, amounts and
 * the fresh state they were computed from). Executing with the token claims it once, before the
 * fingerprint is compared, so a token can never be used twice, even after a mismatch.
 */
import type { Sql } from "apps";
import { LIMITS } from "../config.ts";
import { randomToken, sha256Hex } from "../core/canonical.ts";
import { PreviewError } from "../core/errors.ts";

export interface IssuedPreview {
  preview_token: string;
  expires_at: string;
}

export async function issuePreview(
  sql: Sql,
  owner: string,
  now: number,
  preview: { tool: string; budget_id: string; fingerprint: string; summary: string },
): Promise<IssuedPreview> {
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const expiresAt = now + LIMITS.previewTtlMs;
  sql.transaction((tx) => {
    tx.exec(`DELETE FROM write_previews WHERE expires_at < ? OR consumed_at < ?`, now - LIMITS.previewRetentionMs, now - LIMITS.previewRetentionMs);
    tx.exec(
      `DELETE FROM write_previews WHERE owner = ? AND token_hash NOT IN (
         SELECT token_hash FROM write_previews WHERE owner = ? ORDER BY created_at DESC LIMIT ?
       )`,
      owner,
      owner,
      LIMITS.maxPreviewsPerOwner - 1,
    );
    tx.exec(
      `INSERT INTO write_previews (token_hash, owner, tool, budget_id, fingerprint, summary, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      tokenHash,
      owner,
      preview.tool,
      preview.budget_id,
      preview.fingerprint,
      preview.summary.slice(0, 2000),
      now,
      expiresAt,
    );
  });
  return { preview_token: token, expires_at: new Date(expiresAt).toISOString() };
}

type ClaimOutcome =
  | { status: "claimed"; fingerprint: string }
  | { status: "missing" | "used" | "expired" | "other_tool" };

/**
 * Claim a token for one execution and return the fingerprint it was issued for. Throws unless
 * the token exists for this account, tool and plan, is unexpired, and was never claimed.
 */
export async function claimPreview(sql: Sql, owner: string, now: number, token: string, tool: string, budgetId: string): Promise<string> {
  const tokenHash = await sha256Hex(token);
  const outcome = sql.transaction((tx): ClaimOutcome => {
    const row = tx
      .exec<{ tool: string; budget_id: string; fingerprint: string; expires_at: number; consumed_at: number | null }>(
        `SELECT tool, budget_id, fingerprint, expires_at, consumed_at FROM write_previews WHERE token_hash = ? AND owner = ?`,
        tokenHash,
        owner,
      )
      .toArray()[0];
    if (!row) return { status: "missing" };
    if (row.consumed_at !== null) return { status: "used" };
    // Claim before any other check, so every presented token is spent exactly once.
    const claimed = tx.exec(`UPDATE write_previews SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL`, now, tokenHash);
    if (claimed.rowsWritten !== 1) return { status: "used" };
    if (row.expires_at <= now) return { status: "expired" };
    if (row.tool !== tool || row.budget_id !== budgetId) return { status: "other_tool" };
    return { status: "claimed", fingerprint: row.fingerprint };
  });
  switch (outcome.status) {
    case "claimed":
      return outcome.fingerprint;
    case "missing":
      throw new PreviewError('Unknown preview_token for this account. Run the tool again with mode: "preview" to get a new one.');
    case "used":
      throw new PreviewError("This preview_token was already used. Preview tokens are single-use; preview again.");
    case "expired":
      throw new PreviewError("This preview_token expired. Preview again and execute within 10 minutes.");
    case "other_tool":
      throw new PreviewError("This preview_token was issued for a different tool or plan. It is now spent; preview again.");
  }
}
