/**
 * Regression tests for the independent review of the write path: one block per finding.
 * Every test runs against the fake YNAB API and in-memory SQLite; nothing reaches the network.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { allTools } from "../src/app.ts";
import { LIMITS } from "../src/config.ts";
import { PreviewError, SafetyError, UncertainOutcomeError, YnabApiError } from "../src/core/errors.ts";
import { failUndo, getEntry, recordEntry, reserveUndo, type UndoProgress } from "../src/store/journal.ts";
import { reserveReceipts, settleReceipts } from "../src/store/receipts.ts";
import { listAccounts } from "../src/tools/accounts.ts";
import { moveCategoryBudget, updateMonthCategory } from "../src/tools/categories.ts";
import { createPayee } from "../src/tools/payees.ts";
import { clearTransactions } from "../src/tools/reconciliation.ts";
import { createScheduledTransaction } from "../src/tools/scheduled.ts";
import { bulkCreateMismatches, createTransaction, createTransactions, updateTransaction, updateTransactions } from "../src/tools/transactions-write.ts";
import { previewUndo, undoCreateByDelete, undoOperation } from "../src/tools/undo.ts";
import { YnabClient } from "../src/ynab/client.ts";
import { prepareNewTransaction } from "../src/ynab/transactions.ts";
import type { Transaction } from "../src/ynab/types.ts";
import { callDecoded, decodeInput } from "./helpers/executor.ts";
import { FakeYnab, IDS, uid } from "./helpers/fake-ynab.ts";
import { harness, OWNER, START } from "./helpers/harness.ts";
import { TestSql } from "./helpers/sqlite.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MONTH = "2026-12-01";
const item = { account_id: IDS.checking, date: "2026-12-16", payee_id: IDS.grocer };
const base = { budget_id: IDS.plan, ...item };
const move = { budget_id: IDS.plan, month: MONTH, from_category_id: IDS.groceries, to_category_id: IDS.dining, amount: "50.00" };

function rowBytes(db: TestSql, id: string): number {
  const columns = ["id", "owner", "budget_id", "tool", "summary", "status", "undo_tool", "undo_plan", "before_state", "after_state", "note", "undone_by", "undo_progress"];
  const sum = columns.map((c) => `COALESCE(length(CAST(${c} AS BLOB)), 0)`).join(" + ");
  return Number(db.exec<{ n: number }>(`SELECT ${sum} AS n FROM undo_journal WHERE id = ?`, id).one().n);
}

function receiptStatuses(db: TestSql): string[] {
  return db.exec<{ status: string }>("SELECT status FROM write_receipts ORDER BY created_at").toArray().map((r) => r.status);
}

function schemaObjects(node: unknown, path: string, out: Array<{ path: string; node: Record<string, unknown> }>): void {
  if (!node || typeof node !== "object") return;
  const n = node as Record<string, unknown>;
  const types = Array.isArray(n["type"]) ? (n["type"] as unknown[]) : [n["type"]];
  if (types.includes("object") || n["properties"]) out.push({ path, node: n });
  for (const [key, value] of Object.entries(n)) {
    if (key === "properties" && value && typeof value === "object") {
      for (const [prop, child] of Object.entries(value)) schemaObjects(child, `${path}.${prop}`, out);
    } else if (key === "items" || key === "allOf" || key === "anyOf" || key === "oneOf") {
      for (const child of Array.isArray(value) ? value : [value]) schemaObjects(child, `${path}[]`, out);
    }
  }
}

describe("#1 misspelt preview arguments never execute a write", () => {
  it("every tool input is strict at every level, and every routine write requires mode", () => {
    for (const spec of allTools) {
      const objects: Array<{ path: string; node: Record<string, unknown> }> = [];
      schemaObjects((spec.input as unknown as { json: unknown }).json, spec.name, objects);
      expect(objects.length, spec.name).toBeGreaterThan(0);
      for (const { path, node } of objects) {
        if (node["properties"]) expect(node["additionalProperties"], path).toBe(false);
      }
      const root = (spec.input as unknown as { json: { properties: Record<string, unknown>; required?: string[] } }).json;
      const approvalGated = ["delete_transaction", "delete_scheduled_transaction", "undo_operation", "undo_create_by_delete"].includes(spec.name);
      if (spec.kind === "mutation" && !approvalGated) {
        expect(root.required, spec.name).toContain("mode");
        expect(root.properties, spec.name).not.toHaveProperty("dry_run");
      }
    }
  });

  it("the installed apps SDK decoder refuses dryRun/previewToken before the handler runs, and nothing reaches YNAB", async () => {
    const fake = new FakeYnab();
    const db = new TestSql();
    const valid = { ...base, amount: "-12.34" };
    const attempts: Array<[Record<string, unknown>, RegExp]> = [
      [{ ...valid, dryRun: true }, /dryRun|mode/],
      [{ ...valid, mode: "preview", dryRun: true }, /dryRun/],
      [{ ...valid, mode: "execute", previewToken: "f".repeat(64) }, /previewToken|preview_token/],
      [{ ...valid, dry_run: true }, /dry_run|mode/],
      [{ ...valid, mode: "execute" }, /preview_token/],
      [{ ...valid, mode: "direct" }, /mode|Expected/],
    ];
    for (const [input, pattern] of attempts) {
      const error = await callDecoded("create_transaction", input, fake, db).then(
        () => null,
        (e: unknown) => String(e),
      );
      expect(error, JSON.stringify(input)).not.toBeNull();
      expect(error, JSON.stringify(input)).toMatch(pattern);
    }
    expect(fake.log).toHaveLength(0);
    expect(db.count("write_previews")).toBe(0);
    expect(db.count("undo_journal")).toBe(0);
  });

  it("the decoder refuses unknown keys and string booleans in nested batch items and split lines", async () => {
    const bad = [
      ["create_transactions", { budget_id: IDS.plan, mode: "preview", transactions: [{ ...item, amount: "-1.00", aproved: true }] }],
      ["create_transactions", { budget_id: IDS.plan, mode: "preview", transactions: [{ ...item, amount: "-1.00", approved: "false" }] }],
      ["create_transaction", { ...base, mode: "preview", amount: "-3.00", subtransactions: [{ amount: "-2.00", payee_name: "New" }, { amount: "-1.00" }] }],
      ["update_transactions", { budget_id: IDS.plan, mode: "preview", transaction_ids: [uid(601)], changes: { approved: "false" } }],
      ["update_transactions", { budget_id: IDS.plan, mode: "preview", items: [{ transaction_id: uid(601), categroy_id: IDS.dining }] }],
      ["create_transaction", { ...base, mode: "preview", amount: "-3.00", payee_name: "New Shop" }],
      ["undo_operation", { entry_id: uid(1), budget_id: IDS.plan, expected_fingerprint: "a".repeat(64), dryRun: true }],
    ] as const;
    for (const [name, input] of bad) {
      await expect(decodeInput(name, input), `${name} ${JSON.stringify(input)}`).rejects.toBeDefined();
    }
    await expect(decodeInput("create_transaction", { ...base, mode: "preview", amount: "-3.00" })).resolves.toMatchObject({ mode: "preview" });
  });
});

describe("#2 bulk undo stays inside one call's request budget", () => {
  async function created25(h: ReturnType<typeof harness>) {
    const result = await h.mutate(createTransactions, {
      budget_id: IDS.plan,
      transactions: Array.from({ length: 25 }, (_, i) => ({ ...item, amount: `-${i + 1}.00` })),
    });
    const entry = getEntry(h.db, OWNER, result.undo_entry_id);
    const ids = entry.undo?.type === "delete_transactions" ? entry.undo.rows.map((r) => r.id) : [];
    expect(ids).toHaveLength(25);
    return { entryId: result.undo_entry_id as string, ids };
  }

  it("undoes a 25-transaction create with one batched read and 25 deletes", async () => {
    const h = harness();
    const { entryId, ids } = await created25(h);
    const preview = await h.query(previewUndo, { entry_id: entryId, budget_id: IDS.plan });
    expect(preview.can_undo).toBe(true);
    expect(preview.write_requests).toBe(25);
    const start = h.ynab.log.length;
    const result = await h.call(undoCreateByDelete, { entry_id: entryId, budget_id: IDS.plan, expected_fingerprint: preview.expected_fingerprint });
    const used = h.ynab.log.slice(start);
    expect(result.undone).toBe(true);
    expect(used.filter((r) => r.method === "DELETE")).toHaveLength(25);
    expect(used.filter((r) => r.method === "GET").length).toBeLessThanOrEqual(2);
    expect(used.length).toBeLessThanOrEqual(LIMITS.maxRequestsPerCall);
    for (const id of ids) expect(h.ynab.transaction(id)?.deleted).toBe(true);
  });

  it("refuses before sending any DELETE when the writes would not fit the budget", async () => {
    const h = harness({ client: { retryDelayMs: 0, maxRequests: 20 } });
    const { entryId } = await created25(h);
    const preview = await h.query(previewUndo, { entry_id: entryId });
    expect(preview.can_undo).toBe(false);
    expect(preview.conflicts.join(" ")).toMatch(/more than one call/);
    await expect(h.call(undoCreateByDelete, { entry_id: entryId, budget_id: IDS.plan, expected_fingerprint: preview.expected_fingerprint })).rejects.toThrow(
      /needs 25 YNAB write request/,
    );
    expect(h.ynab.log.filter((r) => r.method === "DELETE")).toHaveLength(0);
    expect(getEntry(h.db, OWNER, entryId).status).toBe("recorded");
  });

  it("records exactly which IDs were deleted after a mid-batch failure, and the remainder can be resumed", async () => {
    const h = harness();
    const { entryId, ids } = await created25(h);
    h.ynab.fail("DELETE", new RegExp(`/transactions/${ids[9]}$`), "network");
    await expect(h.mutate(undoCreateByDelete, { entry_id: entryId })).rejects.toThrow(/UNCERTAIN UNDO.*request 10 of 25/);
    expect(h.ynab.log.filter((r) => r.method === "DELETE")).toHaveLength(10);
    const entry = getEntry(h.db, OWNER, entryId);
    expect(entry.status).toBe("undo_uncertain");
    const progress = entry.progress as UndoProgress;
    expect(progress.completed).toEqual(ids.slice(0, 9));
    expect(progress.in_flight).toBe(ids[9]);
    expect(progress.in_flight_outcome).toBe("uncertain");
    expect(progress.not_sent).toEqual(ids.slice(10));
    expect(progress.resume_entry_id).toBeTruthy();

    const resume = getEntry(h.db, OWNER, progress.resume_entry_id as string);
    expect(resume.status).toBe("recorded");
    expect(resume.undo?.type === "delete_transactions" && resume.undo.rows.map((r) => r.id)).toEqual(ids.slice(9));
    const done = await h.mutate(undoCreateByDelete, { entry_id: resume.id });
    expect(done.requests_sent).toBe(16);
    for (const id of ids) expect(h.ynab.transaction(id)?.deleted).toBe(true);
  });

  it("marks a definitive mid-batch refusal as undo_failed with the in-flight row not applied", async () => {
    const h = harness();
    const { entryId, ids } = await created25(h);
    h.ynab.fail("DELETE", new RegExp(`/transactions/${ids[4]}$`), 400);
    await expect(h.mutate(undoCreateByDelete, { entry_id: entryId })).rejects.toThrow(/PARTIAL UNDO/);
    const entry = getEntry(h.db, OWNER, entryId);
    expect(entry.status).toBe("undo_failed");
    expect(entry.progress).toMatchObject({ completed: ids.slice(0, 4), in_flight: ids[4], in_flight_outcome: "not_applied", not_sent: ids.slice(5) });
  });
});

describe("#3 a malformed 2xx keeps duplicate protection and journals the uncertain write", () => {
  for (const [label, raw] of [
    ["unparseable JSON", '{"data": {"transaction": '],
    ["JSON without the transaction", "{}"],
  ] as const) {
    it(`keeps the receipt uncertain on a 201 with ${label}`, async () => {
      const h = harness();
      h.ynab.respondRaw("POST", /\/transactions$/, 201, raw, { apply: true });
      const error = await h.mutate(createTransaction, { ...base, amount: "-21.00" }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UncertainOutcomeError);
      expect(receiptStatuses(h.db)).toEqual(["uncertain"]);
      expect(h.db.count("undo_journal", "status = 'outcome_uncertain'")).toBe(1);
      await expect(h.mutate(createTransaction, { ...base, amount: "-21.00" })).rejects.toThrow(/outcome is unknown/);
      expect(h.ynab.writes()).toHaveLength(1);
    });
  }

  it("keeps the receipt uncertain when the journal entry for a successful write cannot be saved", async () => {
    const h = harness();
    const preview = await h.call(createTransaction, { ...base, amount: "-22.00", mode: "preview" });
    h.db.exec("DROP TABLE undo_journal");
    await expect(h.call(createTransaction, { ...base, amount: "-22.00", mode: "execute", preview_token: preview.preview_token })).rejects.toThrow(
      /was applied in YNAB.*Duplicate protection was kept/,
    );
    expect(receiptStatuses(h.db)).toEqual(["uncertain"]);
    expect(h.ynab.writes()).toHaveLength(1);
  });

  it("frees the receipt only after a definitive refusal", async () => {
    const h = harness();
    h.ynab.fail("POST", /\/transactions$/, 422);
    await expect(h.mutate(createTransaction, { ...base, amount: "-23.00" })).rejects.toBeInstanceOf(YnabApiError);
    expect(receiptStatuses(h.db).filter((st) => st === "pending" || st === "uncertain")).toEqual([]);
    await expect(h.mutate(createTransaction, { ...base, amount: "-23.00" })).resolves.toMatchObject({ mode: "execute" });
  });
});

describe("#4 a money move re-reads both categories before reversing anything", () => {
  const amounts = (h: ReturnType<typeof harness>) => [
    h.ynab.monthAmounts(h.ynab.plan(), MONTH, IDS.groceries).budgeted,
    h.ynab.monthAmounts(h.ynab.plan(), MONTH, IDS.dining).budgeted,
  ];

  it("treats an ambiguous second PATCH that YNAB applied as a completed move, with no compensation", async () => {
    const h = harness();
    h.ynab.applyThenFail("PATCH", new RegExp(`/categories/${IDS.dining}$`), 500);
    const result = await h.mutate(moveCategoryBudget, move);
    expect(amounts(h)).toEqual([550_000, 150_000]);
    expect(h.ynab.writes()).toHaveLength(2);
    expect(result.warnings.join(" ")).toMatch(/whole move was applied/);
    expect(getEntry(h.db, OWNER, result.undo_entry_id).status).toBe("recorded");
  });

  it("reverses the first PATCH only when the destination proves the second did not apply", async () => {
    const h = harness();
    h.ynab.fail("PATCH", new RegExp(`/categories/${IDS.dining}$`), "network");
    await expect(h.mutate(moveCategoryBudget, move)).rejects.toThrow(/nothing moved/);
    expect(amounts(h)).toEqual([600_000, 100_000]);
    expect(h.ynab.writes()).toHaveLength(3);
    const [row] = h.db.exec<{ before_state: string; after_state: string; status: string }>("SELECT before_state, after_state, status FROM undo_journal").toArray();
    expect(row?.status).toBe("audit_only");
    expect(JSON.parse(row?.before_state ?? "null")).toMatchObject({ from: { budgeted: 600_000 }, to: { budgeted: 100_000 } });
    expect(JSON.parse(row?.after_state ?? "null")).toMatchObject({ from: { budgeted: 600_000 }, to: { budgeted: 100_000 } });
  });

  it("touches nothing and journals the observed balances when someone else changed the destination", async () => {
    const h = harness();
    const realFetch = h.ynab.fetch;
    h.options.fetch = async (url, init) => {
      if (init.method === "PATCH" && url.endsWith(IDS.dining)) {
        h.ynab.monthAmounts(h.ynab.plan(), MONTH, IDS.dining).budgeted = 777_000;
        throw new TypeError("connection reset");
      }
      return realFetch(url, init);
    };
    await expect(h.mutate(moveCategoryBudget, move)).rejects.toThrow(/Nothing was reversed/);
    expect(amounts(h)).toEqual([550_000, 777_000]);
    // The source PATCH reached the fake; the destination PATCH failed in this test's own fetch. No compensation followed.
    expect(h.ynab.writes().map((w) => w.path)).toEqual([expect.stringMatching(new RegExp(`${IDS.groceries}$`))]);
    const [row] = h.db.exec<{ after_state: string; status: string }>("SELECT after_state, status FROM undo_journal").toArray();
    expect(row?.status).toBe("outcome_uncertain");
    expect(JSON.parse(row?.after_state ?? "null")).toMatchObject({ from: { budgeted: 550_000 }, to: { budgeted: 777_000 } });
  });
});

describe("#5 preview fingerprints cover safety overrides and the state they were checked against", () => {
  it("binds allow_overspend", async () => {
    const h = harness();
    const preview = await h.call(moveCategoryBudget, { ...move, mode: "preview", allow_overspend: true });
    await expect(h.call(moveCategoryBudget, { ...move, mode: "execute", preview_token: preview.preview_token })).rejects.toBeInstanceOf(PreviewError);
    expect(h.ynab.writes()).toHaveLength(0);
  });

  it("binds allow_duplicate", async () => {
    const h = harness();
    const input = { ...base, amount: "-31.00" };
    const preview = await h.call(createTransaction, { ...input, mode: "preview" });
    await expect(h.call(createTransaction, { ...input, mode: "execute", allow_duplicate: true, preview_token: preview.preview_token })).rejects.toBeInstanceOf(PreviewError);
    expect(h.ynab.writes()).toHaveLength(0);
  });

  it("binds the available balances a move and an assignment were checked against", async () => {
    const h = harness();
    const preview = await h.call(moveCategoryBudget, { ...move, mode: "preview" });
    h.ynab.monthAmounts(h.ynab.plan(), MONTH, IDS.groceries).balance -= 5_000; // new spending, same assigned amount
    await expect(h.call(moveCategoryBudget, { ...move, mode: "execute", preview_token: preview.preview_token })).rejects.toBeInstanceOf(PreviewError);
    const assign = { budget_id: IDS.plan, month: MONTH, category_id: IDS.dining, budgeted: "120.00" };
    const second = await h.call(updateMonthCategory, { ...assign, mode: "preview" });
    h.ynab.monthAmounts(h.ynab.plan(), MONTH, IDS.dining).balance -= 1_000;
    await expect(h.call(updateMonthCategory, { ...assign, mode: "execute", preview_token: second.preview_token })).rejects.toBeInstanceOf(PreviewError);
    expect(h.ynab.writes()).toHaveLength(0);
  });

  it("binds the plan's currency precision", async () => {
    const h = harness();
    const input = { ...base, amount: "-32.00" };
    const preview = await h.call(createTransaction, { ...input, mode: "preview" });
    h.ynab.currencyOverrides.set(IDS.plan, { iso_code: "USD", decimal_digits: 3, decimal_separator: ".", group_separator: ",", symbol_first: true, currency_symbol: "$", display_symbol: true, example_format: "1.000" });
    await expect(h.call(createTransaction, { ...input, mode: "execute", preview_token: preview.preview_token })).rejects.toBeInstanceOf(PreviewError);
    expect(h.ynab.writes()).toHaveLength(0);
  });
});

describe("#6 undo sees edited splits and bank matches, and verifies YNAB's answer", () => {
  it("refuses to delete a created transaction that was since matched to a bank import or given an import_id", async () => {
    for (const drift of [{ matched_transaction_id: uid(8888) }, { import_id: "YNAB:-3000:2026-12-16:1" }]) {
      const h = harness();
      const created = await h.mutate(createTransaction, { ...base, amount: "-3.00" });
      Object.assign(h.ynab.transaction(created.transaction.id) as Transaction, drift);
      const preview = await h.query(previewUndo, { entry_id: created.undo_entry_id });
      expect(preview.can_undo).toBe(false);
      expect(preview.conflicts.join(" ")).toMatch(new RegExp(Object.keys(drift)[0] as string));
      await expect(h.mutate(undoCreateByDelete, { entry_id: created.undo_entry_id })).rejects.toThrow(/Undo refused/);
      expect(h.ynab.transaction(created.transaction.id)?.deleted).toBe(false);
    }
  });

  it("refuses to restore a split whose lines were edited since", async () => {
    const h = harness();
    const write = await h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(602), memo: "split memo" });
    const entry = getEntry(h.db, OWNER, write.undo_entry_id);
    expect(entry.undo?.type === "restore_transactions" && entry.undo.rows[0]?.expected.subtransactions).toHaveLength(2);
    const line = h.ynab.transaction(uid(602))?.subtransactions?.[0];
    if (line) line.category_id = IDS.rent;
    await expect(h.mutate(undoOperation, { entry_id: write.undo_entry_id })).rejects.toThrow(/split lines differ/);
    expect(h.ynab.transaction(uid(602))?.memo).toBe("split memo");
  });

  it("does not mark a delete undone when YNAB answers 200 with an empty body", async () => {
    const h = harness();
    const created = await h.mutate(createTransaction, { ...base, amount: "-4.00" });
    h.ynab.fail("DELETE", /\/transactions\/.+$/, 200, 1, { data: {} });
    await expect(h.mutate(undoCreateByDelete, { entry_id: created.undo_entry_id })).rejects.toThrow(/UNCERTAIN UNDO.*does not confirm/);
    const entry = getEntry(h.db, OWNER, created.undo_entry_id);
    expect(entry.status).toBe("undo_uncertain");
    expect(entry.progress).toMatchObject({ completed: [], in_flight: created.transaction.id, in_flight_outcome: "unconfirmed" });
  });

  it("does not mark a restore undone when YNAB's answer leaves out the transaction", async () => {
    const h = harness();
    const write = await h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(601), memo: "mine" });
    h.ynab.fail("PATCH", /\/transactions$/, 200, 1, { data: { transactions: [] } });
    await expect(h.mutate(undoOperation, { entry_id: write.undo_entry_id })).rejects.toThrow(/UNCERTAIN UNDO/);
    expect(getEntry(h.db, OWNER, write.undo_entry_id).status).toBe("undo_uncertain");
  });
});

describe("#7 exact IDs: undo needs budget_id, writes need payee_id", () => {
  it("undo requires the entry's exact budget_id and an expected_fingerprint", async () => {
    const h = harness();
    const write = await h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(601), memo: "mine" });
    const preview = await h.query(previewUndo, { entry_id: write.undo_entry_id });
    const writes = h.ynab.writes().length;
    const entry_id = write.undo_entry_id;
    await expect(h.call(undoOperation, { entry_id, expected_fingerprint: preview.expected_fingerprint })).rejects.toThrow(/budget_id/);
    await expect(h.call(undoOperation, { entry_id, budget_id: "last-used", expected_fingerprint: preview.expected_fingerprint })).rejects.toThrow(/alias/);
    await expect(h.call(undoOperation, { entry_id, budget_id: IDS.planJpy, expected_fingerprint: preview.expected_fingerprint })).rejects.toThrow(/belongs to plan/);
    await expect(h.call(undoOperation, { entry_id, budget_id: IDS.plan })).rejects.toThrow(/expected_fingerprint is required/);
    await expect(h.query(previewUndo, { entry_id, budget_id: IDS.planJpy })).rejects.toThrow(/belongs to plan/);
    expect(h.ynab.writes()).toHaveLength(writes);
    expect(getEntry(h.db, OWNER, entry_id).status).toBe("recorded");
    await expect(h.call(undoOperation, { entry_id, budget_id: IDS.plan, expected_fingerprint: preview.expected_fingerprint })).resolves.toMatchObject({ undone: true });
  });

  it("refuses payee names and missing payees on transaction, split and scheduled writes", async () => {
    const h = harness();
    const noPayee = { budget_id: IDS.plan, account_id: IDS.checking, date: "2026-12-16", mode: "preview" };
    await expect(h.call(createTransaction, { ...noPayee, amount: "-1.00", payee_name: "New Shop" })).rejects.toThrow(/payee_name is not accepted/);
    await expect(h.call(createTransaction, { ...noPayee, amount: "-1.00", payee_name: "New Shop", import_id: "YNAB:-1000:2026-12-16:1" })).rejects.toThrow(/payee_name/);
    await expect(h.call(createTransaction, { ...noPayee, amount: "-1.00" })).rejects.toThrow(/payee_id/);
    await expect(
      h.call(createTransaction, { ...noPayee, payee_id: IDS.grocer, amount: "-3.00", subtransactions: [{ amount: "-2.00", payee_name: "Other" }, { amount: "-1.00" }] }),
    ).rejects.toThrow(/payee_name/);
    await expect(h.call(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(601), payee_name: "Renamed", mode: "preview" })).rejects.toThrow(/payee_name/);
    const scheduled = { budget_id: IDS.plan, account_id: IDS.checking, date: "2027-01-15", frequency: "monthly", amount: "-9.99", mode: "preview" };
    await expect(h.call(createScheduledTransaction, { ...scheduled, payee_name: "Streamer" })).rejects.toThrow(/payee_name/);
    await expect(h.call(createScheduledTransaction, scheduled)).rejects.toThrow(/payee_id or transfer_account_id is required/);
    expect(h.ynab.writes()).toHaveLength(0);
    expect(h.db.count("write_previews")).toBe(0);
  });

  it("create_payee refuses a name that matches an existing payee, ignoring case and spaces", async () => {
    const h = harness();
    await expect(h.mutate(createPayee, { budget_id: IDS.plan, name: "  grocer " })).rejects.toThrow(/already exists/);
    expect(h.ynab.writes()).toHaveLength(0);
    const created = await h.mutate(createPayee, { budget_id: IDS.plan, name: "Bakery" });
    expect(created.payee.name).toBe("Bakery");
  });
});

describe("#9 bounded journal rows and receipt tables", () => {
  it("bounds the whole stored row, note included, in UTF-8 bytes", () => {
    const h = harness();
    const id = uid(70_000);
    h.db.transaction((tx) =>
      recordEntry(tx, OWNER, START, id, {
        budget_id: IDS.plan,
        tool: "test",
        summary: "😀".repeat(200_000),
        undo: { type: "restore_category_group", id: uid(1), restore: { name: "a" }, expected: { name: "b" } },
        before: "é".repeat(300_000),
        after: "x".repeat(100_000),
        note: "😀".repeat(600_000), // 2.4 MB of UTF-8
      }),
    );
    expect(rowBytes(h.db, id)).toBeLessThanOrEqual(LIMITS.undoMaxEntryBytes);
    const entry = getEntry(h.db, OWNER, id);
    expect(entry.status).toBe("recorded");
    expect((entry.note ?? "").length).toBeLessThanOrEqual(LIMITS.undoMaxNoteChars);

    // A failed undo later adds a note and progress; the row stays inside the bound.
    expect(reserveUndo(h.db, OWNER, id)).toBe(true);
    const many = Array.from({ length: 25 }, (_, i) => uid(80_000 + i));
    failUndo(h.db, OWNER, START, id, "undo_uncertain", "😀".repeat(500_000), { completed: many, in_flight: null, in_flight_outcome: null, not_sent: many, resume_entry_id: null });
    expect(rowBytes(h.db, id)).toBeLessThanOrEqual(LIMITS.undoMaxEntryBytes);
  });

  it("keeps at most the per-account receipt ceiling, keeping pending receipts first", () => {
    const h = harness();
    let n = 0;
    const newId = () => uid(90_000 + n++);
    const pending = reserveReceipts(h.db, OWNER, START, IDS.plan, "test", ["keep-me"], false, newId);
    for (let batch = 0; batch < 30; batch++) {
      const keys = Array.from({ length: 20 }, (_, i) => `k-${batch}-${i}`);
      const ids = reserveReceipts(h.db, OWNER, START + batch, IDS.plan, "test", keys, false, newId);
      settleReceipts(h.db, ids, "completed");
    }
    expect(h.db.count("write_receipts", "owner = ?", OWNER)).toBeLessThanOrEqual(LIMITS.maxReceiptsPerOwner);
    expect(h.db.count("write_receipts", "id = ?", pending[0] as string)).toBe(1);
  });
});

describe("#10 bulk creates are verified field by field", () => {
  it("reports changed accounts, amounts, dates, categories, memos and split allocations", () => {
    const now = START;
    const prepared = [
      prepareNewTransaction({ ...item, amount: "-10.00", category_id: IDS.groceries, memo: "a" }, 2, now),
      prepareNewTransaction({ ...item, amount: "-30.00", subtransactions: [{ amount: "-20.00", category_id: IDS.groceries }, { amount: "-10.00", category_id: IDS.dining }] }, 2, now),
    ];
    const txn = (over: Partial<Transaction>): Transaction =>
      ({ id: uid(95_000), account_id: IDS.checking, date: "2026-12-16", amount: -10_000, payee_id: IDS.grocer, category_id: IDS.groceries, memo: "a", cleared: "uncleared", approved: false, deleted: false, subtransactions: [], ...over }) as Transaction;
    const good = [
      txn({}),
      txn({ id: uid(95_001), amount: -30_000, category_id: null, memo: null, subtransactions: [
        { id: uid(1), transaction_id: uid(95_001), amount: -20_000, category_id: IDS.groceries, deleted: false },
        { id: uid(2), transaction_id: uid(95_001), amount: -10_000, category_id: IDS.dining, deleted: false },
      ] as Transaction["subtransactions"] }),
    ];
    expect(bulkCreateMismatches(prepared, good, [])).toEqual([]);
    const bad = [
      txn({ category_id: IDS.dining, memo: "changed" }),
      txn({ id: uid(95_001), amount: -30_000, category_id: null, memo: null, subtransactions: [
        { id: uid(1), transaction_id: uid(95_001), amount: -25_000, category_id: IDS.groceries, deleted: false },
        { id: uid(2), transaction_id: uid(95_001), amount: -5_000, category_id: IDS.dining, deleted: false },
      ] as Transaction["subtransactions"] }),
    ];
    const issues = bulkCreateMismatches(prepared, bad, []).join(" ");
    expect(issues).toMatch(/category_id/);
    expect(issues).toMatch(/memo/);
    expect(issues).toMatch(/split/);
    expect(bulkCreateMismatches(prepared, [txn({ amount: -11_000 }), good[1] as Transaction], []).join(" ")).toMatch(/missing from YNAB's response|matches none/);
    expect(bulkCreateMismatches(prepared, [txn({ account_id: IDS.savings }), good[1] as Transaction], []).join(" ")).toMatch(/matches none|missing/);
  });
});

describe("#11 strict booleans in bulk items", () => {
  it('refuses approved: "false" in handler code as well as in the schema', async () => {
    const h = harness();
    await expect(h.call(createTransactions, { budget_id: IDS.plan, mode: "preview", transactions: [{ ...item, amount: "-1.00", approved: "false" }] })).rejects.toThrow(/JSON boolean/);
    await expect(h.call(updateTransactions, { budget_id: IDS.plan, mode: "preview", transaction_ids: [uid(601)], changes: { approved: "false" } })).rejects.toThrow(/JSON boolean/);
    await expect(h.call(updateTransactions, { budget_id: IDS.plan, mode: "preview", items: [{ transaction_id: uid(601), approved: "true" }] })).rejects.toThrow(/JSON boolean/);
    await expect(h.call(moveCategoryBudget, { ...move, mode: "preview", allow_overspend: "true" })).rejects.toThrow(/JSON boolean/);
    expect(h.ynab.writes()).toHaveLength(0);
  });
});

describe("#12 financial writes fail closed on missing currency precision", () => {
  for (const [label, format] of [
    ["missing", null],
    ["unsupported", { iso_code: "XYZ", decimal_digits: 4 }],
  ] as const) {
    it(`refuses writes when currency_format is ${label}, but still reads`, async () => {
      const h = harness();
      h.ynab.currencyOverrides.set(IDS.plan, format);
      await expect(h.call(createTransaction, { ...base, amount: "-1.00", mode: "preview" })).rejects.toBeInstanceOf(SafetyError);
      await expect(h.call(moveCategoryBudget, { ...move, mode: "preview" })).rejects.toThrow(/decimal_digits|currency/);
      expect(h.ynab.writes()).toHaveLength(0);
      const accounts = await h.query(listAccounts, { budget_id: IDS.plan });
      expect(accounts.accounts.length).toBeGreaterThan(0);
    });
  }
});

describe("#13 split exposure counts every line", () => {
  it("refuses a zero-total split whose lines exceed the per-item cap", async () => {
    const h = harness();
    const lines = [
      { amount: "9000000.00", category_id: IDS.groceries },
      { amount: "-9000000.00", category_id: IDS.dining },
    ];
    await expect(h.call(createTransaction, { ...base, amount: "0.00", subtransactions: lines, mode: "preview" })).rejects.toThrow(/cap/);
    await expect(h.call(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(607), amount: "0.00", subtransactions: lines, mode: "preview" })).rejects.toThrow(/cap/);
    const batch = Array.from({ length: 6 }, (_, i) => ({
      ...item,
      amount: "0.00",
      memo: `split ${i}`,
      subtransactions: [
        { amount: "4500000.00", category_id: IDS.groceries },
        { amount: "-4500000.00", category_id: IDS.dining },
      ],
    }));
    await expect(h.call(createTransactions, { budget_id: IDS.plan, transactions: batch, mode: "preview" })).rejects.toThrow(/batch safety cap/);
    expect(h.ynab.writes()).toHaveLength(0);
  });
});

describe("#14 response bodies are read with a streaming byte cap", () => {
  const makeClient = (response: () => Response, options: { maxResponseBytes?: number; timeoutMs?: number } = {}) =>
    new YnabClient({ fetch: async () => response(), headers: () => ({ authorization: "Bearer exsec2_handle" }), retryDelayMs: 0, ...options });

  function endless(counter: { pulls: number }): ReadableStream<Uint8Array> {
    return new ReadableStream({
      pull(controller) {
        counter.pulls += 1;
        controller.enqueue(new Uint8Array(64 * 1024).fill(0x20));
      },
    });
  }

  it("stops reading an oversized read as soon as the cap is passed", async () => {
    const counter = { pulls: 0 };
    const c = makeClient(() => new Response(endless(counter), { status: 200 }), { maxResponseBytes: 256 * 1024 });
    await expect(c.get("/plans")).rejects.toBeInstanceOf(SafetyError);
    expect(counter.pulls).toBeLessThan(10);
  });

  it("treats an oversized 2xx to a write as an uncertain outcome", async () => {
    const counter = { pulls: 0 };
    const c = makeClient(() => new Response(endless(counter), { status: 201 }), { maxResponseBytes: 128 * 1024 });
    await expect(c.post("/plans/x/transactions", {})).rejects.toBeInstanceOf(UncertainOutcomeError);
  });

  it("keeps the timeout armed while the body is read", async () => {
    const stalled = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"data":'));
          },
          pull() {
            return new Promise(() => {}); // never sends the rest
          },
        }),
        { status: 201 },
      );
    const c = makeClient(stalled, { timeoutMs: 30 });
    const started = Date.now();
    await expect(c.post("/plans/x/transactions", {})).rejects.toBeInstanceOf(UncertainOutcomeError);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("#15 error messages never echo YNAB's prose", () => {
  it("maps statuses and error IDs to the app's own messages", async () => {
    const upstream = { error: { id: "404.2", name: "resource_not_found_zz", detail: `Payee "Private Pharmacy" in plan ${IDS.plan} was not found` } };
    const c = new YnabClient({
      fetch: async () => new Response(JSON.stringify(upstream), { status: 404 }),
      headers: () => ({ authorization: "Bearer exsec2_handle" }),
      retryDelayMs: 0,
    });
    const error = (await c.get(`/plans/${IDS.plan}/payees/x`).catch((e: unknown) => e)) as YnabApiError;
    expect(error).toBeInstanceOf(YnabApiError);
    expect(error.status).toBe(404);
    expect(error.message).toMatch(/404/);
    expect(error.message).not.toContain("Private Pharmacy");
    expect(error.message).not.toContain("resource_not_found_zz");
    expect(error.message).not.toContain(IDS.plan);
  });
});

describe("#16 bulk updates and clears journal complete before/after snapshots", () => {
  it("update_transactions and clear_transactions record every row before and after", async () => {
    const h = harness();
    const ids = [uid(601), uid(608)];
    const bulk = await h.mutate(updateTransactions, { budget_id: IDS.plan, transaction_ids: ids, changes: { approved: true } });
    const entry = getEntry(h.db, OWNER, bulk.undo_entry_id);
    expect((entry.before as Array<{ id: string; approved: boolean }>).map((r) => [r.id, r.approved])).toEqual(ids.map((id) => [id, false]));
    expect((entry.after as Array<{ id: string; approved: boolean }>).map((r) => [r.id, r.approved])).toEqual(ids.map((id) => [id, true]));
    expect(entry.before).toEqual(expect.arrayContaining([expect.objectContaining({ subtransactions: expect.any(Array), matched_transaction_id: null })]));

    const uncleared = h.ynab.plan().transactions.filter((t) => t.account_id === IDS.checking && t.cleared === "uncleared" && !t.deleted).slice(0, 2);
    const clear = await h.mutate(clearTransactions, { budget_id: IDS.plan, account_id: IDS.checking, transaction_ids: uncleared.map((t) => t.id) });
    const cleared = getEntry(h.db, OWNER, clear.undo_entry_id);
    expect((cleared.before as Array<{ cleared: string }>).every((r) => r.cleared === "uncleared")).toBe(true);
    expect((cleared.after as Array<{ cleared: string }>).every((r) => r.cleared === "cleared")).toBe(true);
    const row = cleared.undo?.type === "restore_transactions" ? cleared.undo.rows[0] : undefined;
    expect(row?.expected).toMatchObject({ cleared: "cleared", subtransactions: expect.any(Array) });
    for (const key of ["import_id", "matched_transaction_id", "transfer_account_id", "transfer_transaction_id"]) expect(row?.expected).toHaveProperty(key);
  });
});

describe("#8, #17, #18 deploy script and documentation", () => {
  it("deploy.sh has no default organization and refuses to run without one", () => {
    const script = readFileSync(join(ROOT, "deploy.sh"), "utf8");
    expect(script).not.toMatch(/ORG[A-Z_]*:-[A-Za-z0-9]/);
    expect(script).toMatch(/git archive/);
    const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: process.env["HOME"] ?? "/tmp" };
    const run = spawnSync("bash", [join(ROOT, "deploy.sh")], { env, encoding: "utf8" });
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/--org/);
  });

  it("README documents the sanitized manual deploy, workflows and the OAuth grant caveat", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    expect(readme).toMatch(/git archive --format=tar HEAD -- index.ts LICENSE README.md src migrations/);
    expect(readme).toMatch(/dependencies: pkg\.dependencies/);
    expect(readme).not.toMatch(/cp -R index\.ts src migrations package\.json/);
    expect(readme).toMatch(/## Workflows/);
    expect(readme).toMatch(/step\.runMutation/);
    expect(readme).toMatch(/does not change an existing OAuth grant/);
    expect(readme).not.toMatch(/dry_run/);
  });
});
