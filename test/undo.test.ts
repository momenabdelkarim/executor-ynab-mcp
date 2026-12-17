import { describe, expect, it } from "vitest";
import { LIMITS } from "../src/config.ts";
import { getEntry, listEntries, recordEntry } from "../src/store/journal.ts";
import { moveCategoryBudget } from "../src/tools/categories.ts";
import { updatePayee } from "../src/tools/payees.ts";
import { createScheduledTransaction, deleteScheduledTransaction, updateScheduledTransaction } from "../src/tools/scheduled.ts";
import { createTransaction, deleteTransaction, updateTransactions, updateTransaction } from "../src/tools/transactions-write.ts";
import { getUndoEntry, listUndoHistory, previewUndo, undoCreateByDelete, undoOperation } from "../src/tools/undo.ts";
import { IDS, uid } from "./helpers/fake-ynab.ts";
import { harness, OWNER } from "./helpers/harness.ts";

describe("undo journal storage", () => {
  it("records entries newest first and prunes to the newest 200 per account", () => {
    const h = harness();
    for (let i = 0; i < LIMITS.undoMaxEntries + 15; i++) {
      h.db.transaction((tx) => recordEntry(tx, OWNER, 1000 + i, uid(20_000 + i), { budget_id: IDS.plan, tool: "test", summary: `entry ${i}`, undo: null }));
    }
    h.db.transaction((tx) => recordEntry(tx, "other_owner", 5, uid(30_000), { budget_id: IDS.plan, tool: "test", summary: "other", undo: null }));
    expect(h.db.count("undo_journal", "owner = ?", OWNER)).toBe(LIMITS.undoMaxEntries);
    expect(h.db.count("undo_journal", "owner = ?", "other_owner")).toBe(1);
    const { entries, total } = listEntries(h.db, OWNER, { limit: 3, offset: 0 });
    expect(total).toBe(LIMITS.undoMaxEntries);
    expect(entries.map((e) => e.summary)).toEqual([`entry ${LIMITS.undoMaxEntries + 14}`, `entry ${LIMITS.undoMaxEntries + 13}`, `entry ${LIMITS.undoMaxEntries + 12}`]);
    expect(() => getEntry(h.db, OWNER, uid(20_000))).toThrow(/No undo journal entry/);
  });

  it("keeps entries far below SQLite's 2 MB row limit by dropping oversized snapshots", () => {
    const h = harness();
    const huge = "x".repeat(LIMITS.undoMaxEntryBytes + 10);
    h.db.transaction((tx) =>
      recordEntry(tx, OWNER, 1, uid(40_000), { budget_id: IDS.plan, tool: "test", summary: "big", undo: { type: "restore_category_group", id: uid(1), restore: { name: "a" }, expected: { name: "b" } }, before: huge }),
    );
    const entry = getEntry(h.db, OWNER, uid(40_000));
    expect(entry.before).toBeNull();
    expect(entry.status).toBe("recorded");
    expect(entry.note).toMatch(/dropped/);
  });

  it("lists, filters and reads entries through the tools", async () => {
    const h = harness();
    await h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(601), memo: "one" });
    await h.mutate(createTransaction, { budget_id: IDS.plan, account_id: IDS.checking, date: "2026-12-16", amount: "-3.00", payee_id: IDS.grocer });
    const history = await h.query(listUndoHistory, {});
    expect(history.total).toBe(2);
    expect(history.entries[0].undo_tool).toBe("undo_create_by_delete");
    expect(history.entries[0].approval_required).toBe(true);
    expect(history.entries[1].undo_tool).toBe("undo_operation");
    const entry = await h.query(getUndoEntry, { entry_id: history.entries[1].id });
    expect(entry.undo_plan.type).toBe("restore_transactions");
    expect(entry.after).toBeDefined();
  });
});

describe("undo_operation", () => {
  it("restores an update after a preview, and records the undo", async () => {
    const h = harness();
    const write = await h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(601), memo: "changed", category_id: IDS.dining });
    const preview = await h.query(previewUndo, { entry_id: write.undo_entry_id });
    expect(preview.can_undo).toBe(true);
    expect(preview.approval_required).toBe(false);
    expect(preview.requests[0].body).toEqual({ transactions: [{ id: uid(601), memo: null, category_id: IDS.groceries }] });
    const writesBefore = h.ynab.writes().length;
    const result = await h.mutate(undoOperation, { entry_id: write.undo_entry_id, expected_fingerprint: preview.expected_fingerprint });
    expect(result.undone).toBe(true);
    expect(h.ynab.writes().length).toBe(writesBefore + 1);
    expect(h.ynab.transaction(uid(601))).toMatchObject({ memo: null, category_id: IDS.groceries });
    const original = getEntry(h.db, OWNER, write.undo_entry_id);
    expect(original.status).toBe("undone");
    expect(original.undone_by).toBe(result.audit_entry_id);
    await expect(h.mutate(undoOperation, { entry_id: write.undo_entry_id })).rejects.toThrow(/already undone/);
  });

  it("restores a bulk update", async () => {
    const h = harness();
    const write = await h.mutate(updateTransactions, { budget_id: IDS.plan, transaction_ids: [uid(601), uid(608)], changes: { approved: true } });
    await h.mutate(undoOperation, { entry_id: write.undo_entry_id });
    expect(h.ynab.transaction(uid(601))?.approved).toBe(false);
    expect(h.ynab.transaction(uid(608))?.approved).toBe(false);
  });

  it("refuses, changing nothing, when the data was edited since the original write", async () => {
    const h = harness();
    const write = await h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(601), memo: "mine" });
    h.ynab.transaction(uid(601))!.memo = "edited in YNAB later";
    const preview = await h.query(previewUndo, { entry_id: write.undo_entry_id });
    expect(preview.can_undo).toBe(false);
    expect(preview.conflicts[0]).toMatch(/memo/);
    const writes = h.ynab.writes().length;
    await expect(h.mutate(undoOperation, { entry_id: write.undo_entry_id })).rejects.toThrow(/Undo refused/);
    expect(h.ynab.writes().length).toBe(writes);
    expect(getEntry(h.db, OWNER, write.undo_entry_id).status).toBe("recorded");
  });

  it("refuses a stale expected_fingerprint", async () => {
    const h = harness();
    const write = await h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(601), memo: "mine" });
    const preview = await h.query(previewUndo, { entry_id: write.undo_entry_id });
    h.ynab.transaction(uid(601))!.date = "2026-12-04"; // changes state that is not one of the restored fields
    await expect(h.mutate(undoOperation, { entry_id: write.undo_entry_id, expected_fingerprint: preview.expected_fingerprint })).rejects.toThrow(/Stale undo preview/);
    expect(getEntry(h.db, OWNER, write.undo_entry_id).status).toBe("recorded");
  });

  it("recreates a deleted transaction, and that recreation can itself be undone", async () => {
    const h = harness();
    const deleted = await h.mutate(deleteTransaction, { budget_id: IDS.plan, transaction_id: uid(606) });
    const undo = await h.mutate(undoOperation, { entry_id: deleted.undo_entry_id });
    const recreated = h.ynab.plan().transactions.filter((t) => !t.deleted && t.amount === -15_990 && t.date === "2026-12-12");
    expect(recreated).toHaveLength(1);
    expect(recreated[0]?.id).not.toBe(uid(606));
    expect(recreated[0]?.import_id).toBeNull();
    expect(undo.audit_undo_tool).toBe("undo_create_by_delete");
  });

  it("restores both categories of a money move", async () => {
    const h = harness();
    const move = await h.mutate(moveCategoryBudget, { budget_id: IDS.plan, month: "2026-12-01", from_category_id: IDS.groceries, to_category_id: IDS.dining, amount: "50.00" });
    const amounts = () => [h.ynab.monthAmounts(h.ynab.plan(), "2026-12-01", IDS.groceries).budgeted, h.ynab.monthAmounts(h.ynab.plan(), "2026-12-01", IDS.dining).budgeted];
    expect(amounts()).toEqual([550_000, 150_000]);
    await h.mutate(undoOperation, { entry_id: move.undo_entry_id });
    expect(amounts()).toEqual([600_000, 100_000]);
  });

  it("restores payees and scheduled transactions, and recreates deleted scheduled ones", async () => {
    const h = harness();
    const payee = await h.mutate(updatePayee, { budget_id: IDS.plan, payee_id: IDS.grocer, name: "Corner Grocer" });
    await h.mutate(undoOperation, { entry_id: payee.undo_entry_id });
    expect(h.ynab.plan().payees.find((p) => p.id === IDS.grocer)?.name).toBe("Grocer");

    const sched = await h.mutate(updateScheduledTransaction, { budget_id: IDS.plan, scheduled_transaction_id: IDS.schedRent, amount: "-1600.00" });
    await h.mutate(undoOperation, { entry_id: sched.undo_entry_id });
    expect(h.ynab.plan().scheduled.find((s) => s.id === IDS.schedRent)?.amount).toBe(-1_500_000);

    const removed = await h.mutate(deleteScheduledTransaction, { budget_id: IDS.plan, scheduled_transaction_id: IDS.schedRent });
    await h.mutate(undoOperation, { entry_id: removed.undo_entry_id });
    expect(h.ynab.plan().scheduled.filter((s) => !s.deleted && s.amount === -1_500_000 && s.frequency === "monthly")).toHaveLength(1);
  });

  it("refuses entries that need the approval-gated tool", async () => {
    const h = harness();
    const created = await h.mutate(createTransaction, { budget_id: IDS.plan, account_id: IDS.checking, date: "2026-12-16", amount: "-3.00", payee_id: IDS.grocer });
    await expect(h.mutate(undoOperation, { entry_id: created.undo_entry_id })).rejects.toThrow(/undo_create_by_delete/);
    expect(h.ynab.transaction(created.transaction.id)?.deleted).toBe(false);
  });

  it("marks an undo uncertain when its write fails in transit, and never retries it", async () => {
    const h = harness();
    const write = await h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(601), memo: "mine" });
    h.ynab.fail("PATCH", /\/transactions$/, "network");
    const writes = h.ynab.writes().length;
    await expect(h.mutate(undoOperation, { entry_id: write.undo_entry_id })).rejects.toThrow(/UNCERTAIN UNDO/);
    expect(h.ynab.writes().length).toBe(writes + 1);
    expect(getEntry(h.db, OWNER, write.undo_entry_id).status).toBe("undo_uncertain");
    await expect(h.mutate(undoOperation, { entry_id: write.undo_entry_id })).rejects.toThrow(/cannot be undone/);
  });

  it("returns the entry to recorded after a definite refusal of its first write", async () => {
    const h = harness();
    const write = await h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(601), memo: "mine" });
    h.ynab.fail("PATCH", /\/transactions$/, 400);
    await expect(h.mutate(undoOperation, { entry_id: write.undo_entry_id })).rejects.toThrow(/400/);
    expect(getEntry(h.db, OWNER, write.undo_entry_id).status).toBe("recorded");
    await expect(h.mutate(undoOperation, { entry_id: write.undo_entry_id })).resolves.toMatchObject({ undone: true });
  });

  it("validates entry IDs and keeps accounts apart", async () => {
    const h = harness();
    await expect(h.mutate(undoOperation, { entry_id: "latest" })).rejects.toThrow(/entry_id must be/);
    const write = await h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(601), memo: "mine" });
    const other = harness({ owner: "other_owner" });
    await expect(other.mutate(undoOperation, { entry_id: write.undo_entry_id })).rejects.toThrow(/No undo journal entry/);
  });
});

describe("undo_create_by_delete", () => {
  it("deletes what a create made", async () => {
    const h = harness();
    const created = await h.mutate(createTransaction, { budget_id: IDS.plan, account_id: IDS.checking, date: "2026-12-16", amount: "-3.00", payee_id: IDS.grocer });
    const preview = await h.query(previewUndo, { entry_id: created.undo_entry_id });
    expect(preview.approval_required).toBe(true);
    expect(preview.requests).toEqual([{ method: "DELETE", path: `/plans/${IDS.plan}/transactions/${created.transaction.id}` }]);
    await h.mutate(undoCreateByDelete, { entry_id: created.undo_entry_id, expected_fingerprint: preview.expected_fingerprint });
    expect(h.ynab.transaction(created.transaction.id)?.deleted).toBe(true);
  });

  it("deletes a created scheduled transaction", async () => {
    const h = harness();
    const created = await h.mutate(createScheduledTransaction, { budget_id: IDS.plan, account_id: IDS.checking, date: "2027-01-15", frequency: "monthly", amount: "-9.99", payee_id: IDS.streaming, category_id: IDS.dining });
    await h.mutate(undoCreateByDelete, { entry_id: created.undo_entry_id });
    expect(h.ynab.plan().scheduled.find((s) => s.id === created.scheduled_transaction.id)?.deleted).toBe(true);
  });

  it("refuses when the created transaction was edited since", async () => {
    const h = harness();
    const created = await h.mutate(createTransaction, { budget_id: IDS.plan, account_id: IDS.checking, date: "2026-12-16", amount: "-3.00", payee_id: IDS.grocer });
    h.ynab.transaction(created.transaction.id)!.amount = -4000;
    await expect(h.mutate(undoCreateByDelete, { entry_id: created.undo_entry_id })).rejects.toThrow(/edited since it was created/);
    expect(h.ynab.transaction(created.transaction.id)?.deleted).toBe(false);
  });

  it("refuses non-destructive entries", async () => {
    const h = harness();
    const write = await h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(601), memo: "mine" });
    await expect(h.mutate(undoCreateByDelete, { entry_id: write.undo_entry_id })).rejects.toThrow(/use undo_operation/);
  });
});
