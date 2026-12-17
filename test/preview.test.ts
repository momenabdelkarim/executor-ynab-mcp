import { describe, expect, it } from "vitest";
import { PreviewError } from "../src/core/errors.ts";
import { updateMonthCategory } from "../src/tools/categories.ts";
import { createTransaction, updateTransaction } from "../src/tools/transactions-write.ts";
import { IDS, uid } from "./helpers/fake-ynab.ts";
import { harness, OWNER } from "./helpers/harness.ts";

const create = { budget_id: IDS.plan, account_id: IDS.checking, date: "2026-12-16", amount: "-42.00", payee_id: IDS.grocer, category_id: IDS.groceries };

describe("previews and preview tokens", () => {
  it("a preview writes nothing to YNAB and returns the exact request", async () => {
    const h = harness();
    const preview = await h.call(createTransaction, { ...create, mode: "preview" });
    expect(preview.mode).toBe("preview");
    expect(preview.preview_token).toMatch(/^[0-9a-f]{64}$/);
    expect(preview.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(preview.requests[0].body.transaction.amount).toBe(-42000);
    expect(h.ynab.writes()).toHaveLength(0);
    // Only a hash of the token is stored.
    expect(h.db.count("write_previews", "token_hash = ?", preview.preview_token)).toBe(0);
    expect(h.db.count("write_previews", "owner = ?", OWNER)).toBe(1);
  });

  it("executes exactly the previewed write once", async () => {
    const h = harness();
    const preview = await h.call(createTransaction, { ...create, mode: "preview" });
    const result = await h.call(createTransaction, { ...create, mode: "execute", preview_token: preview.preview_token });
    expect(result.preview_verified).toBe(true);
    expect(h.ynab.writes()).toHaveLength(1);
    await expect(h.call(createTransaction, { ...create, mode: "execute", preview_token: preview.preview_token, allow_duplicate: true })).rejects.toThrow(/already used/);
    expect(h.ynab.writes()).toHaveLength(1);
  });

  it("refuses a token whose arguments changed (fingerprint mismatch), and spends it", async () => {
    const h = harness();
    const preview = await h.call(createTransaction, { ...create, mode: "preview" });
    await expect(h.call(createTransaction, { ...create, amount: "-43.00", mode: "execute", preview_token: preview.preview_token })).rejects.toThrow(/Stale preview/);
    await expect(h.call(createTransaction, { ...create, mode: "execute", preview_token: preview.preview_token })).rejects.toThrow(/already used/);
    expect(h.ynab.writes()).toHaveLength(0);
  });

  it("refuses a token when YNAB state changed since the preview", async () => {
    const h = harness();
    const input = { budget_id: IDS.plan, transaction_id: uid(601), memo: "planned" };
    const preview = await h.call(updateTransaction, { ...input, mode: "preview" });
    h.ynab.transaction(uid(601))!.amount = -99_000; // someone edits the transaction in YNAB
    await expect(h.call(updateTransaction, { ...input, mode: "execute", preview_token: preview.preview_token })).rejects.toBeInstanceOf(PreviewError);
    expect(h.ynab.writes()).toHaveLength(0);
  });

  it("expires after 10 minutes", async () => {
    const h = harness();
    const preview = await h.call(createTransaction, { ...create, mode: "preview" });
    h.clock.now += 10 * 60_000 + 1;
    await expect(h.call(createTransaction, { ...create, mode: "execute", preview_token: preview.preview_token })).rejects.toThrow(/expired/);
    expect(h.ynab.writes()).toHaveLength(0);
  });

  it("is bound to its tool, plan and account", async () => {
    const h = harness();
    const preview = await h.call(createTransaction, { ...create, mode: "preview" });
    await expect(
      h.call(updateMonthCategory, { budget_id: IDS.plan, month: "2026-12-01", category_id: IDS.dining, budgeted: "150.00", mode: "execute", preview_token: preview.preview_token }),
    ).rejects.toThrow(/different tool/);
    const other = await h.call(createTransaction, { ...create, mode: "preview" });
    const stranger = harness({ owner: "someone_else" });
    await expect(stranger.call(createTransaction, { ...create, mode: "execute", preview_token: other.preview_token })).rejects.toThrow(/Unknown preview_token/);
  });

  it("requires an explicit mode, refuses a token with preview, and refuses malformed tokens", async () => {
    const h = harness();
    await expect(h.call(createTransaction, { ...create })).rejects.toThrow(/mode/);
    await expect(h.call(createTransaction, { ...create, dry_run: true })).rejects.toThrow(/mode/);
    await expect(h.call(createTransaction, { ...create, mode: "preview", preview_token: "f".repeat(64) })).rejects.toThrow(/preview_token/);
    await expect(h.call(createTransaction, { ...create, mode: "execute" })).rejects.toThrow(/preview_token/);
    await expect(h.call(createTransaction, { ...create, mode: "execute", preview_token: "nope" })).rejects.toThrow(/preview_token must be/);
    await expect(h.call(createTransaction, { ...create, mode: "execute", preview_token: "f".repeat(64) })).rejects.toThrow(/Unknown preview_token/);
    expect(h.ynab.writes()).toHaveLength(0);
  });

  it("keeps at most 100 previews per account", async () => {
    const h = harness();
    for (let i = 0; i < 105; i++) {
      h.clock.now += 1;
      await h.call(createTransaction, { ...create, amount: `-${i + 1}.00`, mode: "preview" });
    }
    expect(h.db.count("write_previews", "owner = ?", OWNER)).toBe(100);
  });
});
