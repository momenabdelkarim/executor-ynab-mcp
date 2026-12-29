/**
 * Dated transaction IDs (`<uuid>_YYYY-MM-DD`). YNAB gives this form both to a transaction a
 * recurring schedule has already posted (a real transaction, which writes may change) and to an
 * upcoming occurrence (only a preview of the schedule, which writes must refuse without ever
 * falling back to the schedule). These tests seed posted dated-ID transactions per test, so the
 * shared fake YNAB seed data and its totals stay unchanged.
 */
import { describe, expect, it } from "vitest";
import { UncertainOutcomeError } from "../src/core/errors.ts";
import { getEntry } from "../src/store/journal.ts";
import { getTransaction } from "../src/tools/transactions-read.ts";
import { clearTransactions } from "../src/tools/reconciliation.ts";
import { createTransactions, deleteTransaction, updateTransaction, updateTransactions } from "../src/tools/transactions-write.ts";
import { previewUndo, undoCreateByDelete, undoOperation } from "../src/tools/undo.ts";
import type { Transaction } from "../src/ynab/types.ts";
import { IDS, uid } from "./helpers/fake-ynab.ts";
import { harness, OWNER, type Harness } from "./helpers/harness.ts";

/** Posted by the paycheck schedule, inside the 365-day list window. */
const POSTED = `${IDS.schedPay}_2026-12-10`;
/** Posted by the rent schedule, older than the 365-day list window (2025-12-17 onwards). */
const OLD = `${IDS.schedRent}_2025-06-01`;
/** A second posted one inside the window. */
const POSTED_2 = `${IDS.schedTransfer}_2026-11-20`;
/** The paycheck schedule's next occurrence: only a preview of the schedule, never posted. */
const UPCOMING = `${IDS.schedPay}_2026-12-24`;
/** No schedule and no transaction anywhere. */
const MISSING = `${uid(999)}_2026-12-01`;
/** Posted, then deleted. */
const DELETED = `${IDS.schedRent}_2026-11-01`;

/** Posted with genuinely uppercase hex in the ID (must be preserved verbatim, never lowercased). */
const UPPER_POSTED = `${uid(0xabcdef).toUpperCase()}_2026-12-08`;

function assertScheduledRefusal(error: unknown): void {
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message).toMatch(/dated scheduled-transaction ID/i);
  expect(message).toMatch(/scheduled-transaction tools/i);
  expect(message).toMatch(/update_scheduled_transaction/);
  expect(message).toMatch(/delete_scheduled_transaction/);
}

function posted(id: string, date: string, amount: number, extra: Partial<Transaction> = {}): Transaction {
  return { id, date, amount, memo: null, cleared: "uncleared", approved: false, flag_color: null, account_id: IDS.checking, payee_id: null, category_id: null, transfer_account_id: null, import_id: null, deleted: false, subtransactions: [], ...extra };
}

function seeded(): Harness {
  const h = harness();
  h.ynab.plan().transactions.push(
    posted(POSTED, "2026-12-10", 1_500_000, { payee_id: IDS.employer, category_id: IDS.rta }),
    posted(OLD, "2025-06-01", -1_500_000, { payee_id: IDS.landlord, category_id: IDS.rent }),
    posted(POSTED_2, "2026-11-20", -200_000, { payee_id: IDS.landlord, category_id: IDS.rent, memo: "posted" }),
    posted(DELETED, "2026-11-01", -1_500_000, { payee_id: IDS.landlord, category_id: IDS.rent, deleted: true }),
  );
  return h;
}

/** Make YNAB answer a single read of `id` with a different transaction. */
function resolveElsewhere(h: Harness, id: string, times = 10): void {
  const other = { ...(h.ynab.transaction(uid(601)) as Transaction) };
  h.ynab.respondRaw("GET", new RegExp(`/transactions/${id}$`), 200, JSON.stringify({ data: { transaction: other, server_knowledge: 1 } }), { times });
}

const account = { budget_id: IDS.plan, account_id: IDS.checking };

describe("update_transaction with a posted dated ID", () => {
  it("previews, executes verbatim (including uppercase dated IDs) and undoes", async () => {
    const h = seeded();
    h.ynab.plan().transactions.push(posted(UPPER_POSTED, "2026-12-08", -50_000, { payee_id: IDS.grocer, category_id: IDS.groceries }));
    const preview = await h.call(updateTransaction, { budget_id: IDS.plan, transaction_id: UPPER_POSTED, memo: "bonus", mode: "preview" });
    expect(preview.mode).toBe("preview");
    expect(h.ynab.writes()).toHaveLength(0);
    const result = await h.call(updateTransaction, { budget_id: IDS.plan, transaction_id: UPPER_POSTED, memo: "bonus", mode: "execute", preview_token: preview.preview_token });
    expect(result.verification.ok).toBe(true);
    expect(h.ynab.writes()).toHaveLength(1);
    expect(h.ynab.writes()[0]?.body).toEqual({ transactions: [{ id: UPPER_POSTED, memo: "bonus" }] });
    expect(h.ynab.transaction(UPPER_POSTED)?.memo).toBe("bonus");
    const entry = getEntry(h.db, OWNER, result.undo_entry_id);
    expect(entry.undo).toMatchObject({ type: "restore_transactions", rows: [{ id: UPPER_POSTED, restore: { memo: null } }] });

    const undoPreview = await h.query(previewUndo, { entry_id: result.undo_entry_id });
    expect(undoPreview.conflicts).toEqual([]);
    await h.mutate(undoOperation, { entry_id: result.undo_entry_id });
    expect(h.ynab.transaction(UPPER_POSTED)?.memo).toBeNull();
    expect(h.ynab.writes()[1]?.body).toEqual({ transactions: [{ id: UPPER_POSTED, memo: null }] });
  });

  it("refuses execute if the posted transaction was deleted after the preview", async () => {
    const h = seeded();
    const preview = await h.call(updateTransaction, { budget_id: IDS.plan, transaction_id: POSTED, memo: "x", mode: "preview" });
    h.ynab.transaction(POSTED)!.deleted = true;
    const error = await h.call(updateTransaction, { budget_id: IDS.plan, transaction_id: POSTED, memo: "x", mode: "execute", preview_token: preview.preview_token }).catch((e: unknown) => e);
    assertScheduledRefusal(error);
    expect(h.ynab.writes()).toHaveLength(0);
  });

  it("treats a response for a different transaction (or extra row) as outcome_uncertain with no undo", async () => {
    const h = seeded();
    const other = { ...(h.ynab.transaction(uid(601)) as Transaction), memo: "later" };
    h.ynab.respondRaw("PATCH", /\/transactions$/, 200, JSON.stringify({ data: { transaction_ids: [other.id], transactions: [other], server_knowledge: 1 } }), { apply: true });
    const error = await h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: POSTED, memo: "requested" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UncertainOutcomeError);
    const rows = h.db.exec<{ status: string; undoable: number }>("SELECT status, undoable FROM undo_journal").toArray();
    expect(rows).toEqual([{ status: "outcome_uncertain", undoable: 0 }]);

    const h2 = seeded();
    const postedCopy = { ...(h2.ynab.transaction(POSTED) as Transaction), memo: "requested" };
    h2.ynab.respondRaw("PATCH", /\/transactions$/, 200, JSON.stringify({ data: { transaction_ids: [POSTED, other.id], transactions: [postedCopy, other], server_knowledge: 1 } }), { apply: true });
    const err2 = await h2.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: POSTED, memo: "requested" }).catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(UncertainOutcomeError);
    expect(h2.db.exec<{ status: string; undoable: number }>("SELECT status, undoable FROM undo_journal").toArray()).toEqual([{ status: "outcome_uncertain", undoable: 0 }]);
  });
});

describe("update_transactions with dated IDs", () => {
  it("updates a small mixed batch (single reads) and undoes it", async () => {
    const h = seeded();
    const ids = [uid(601), POSTED, OLD];
    const result = await h.mutate(updateTransactions, { budget_id: IDS.plan, transaction_ids: ids, changes: { flag_color: "blue" } });
    expect(result.verification.ok).toBe(true);
    expect(h.ynab.writes()[0]?.body).toEqual({ transactions: ids.map((id) => ({ id, flag_color: "blue" })) });
    for (const id of ids) expect(h.ynab.transaction(id)?.flag_color).toBe("blue");
    await h.mutate(undoOperation, { entry_id: result.undo_entry_id });
    for (const id of ids) expect(h.ynab.transaction(id)?.flag_color).toBeNull();
  });

  it("updates more than three IDs via the 365-day window plus single reads for older dated IDs, and undoes", async () => {
    const h = seeded();
    const ids = [uid(601), uid(606), POSTED, POSTED_2, OLD];
    const result = await h.mutate(updateTransactions, {
      budget_id: IDS.plan,
      items: ids.map((id, index) => ({ transaction_id: id, memo: `m${index}` })),
    });
    expect(result.verification.ok).toBe(true);
    const reads = h.ynab.log.filter((r) => r.method === "GET" && r.path.includes("/transactions"));
    // The plan-wide list found all but the old one, which was read on its own (once per preview and execute).
    expect(reads.filter((r) => r.path.endsWith("/transactions") && r.query["since_date"] === "2025-12-17").length).toBeGreaterThanOrEqual(2);
    expect(reads.filter((r) => r.path.endsWith(`/transactions/${OLD}`))).toHaveLength(2);
    expect(reads.filter((r) => r.path.endsWith(`/transactions/${POSTED}`))).toHaveLength(0);
    expect(h.ynab.writes()[0]?.body).toEqual({ transactions: ids.map((id, index) => ({ id, memo: `m${index}` })) });
    expect(h.ynab.transaction(OLD)?.memo).toBe("m4");
    await h.mutate(undoOperation, { entry_id: result.undo_entry_id });
    expect(h.ynab.transaction(OLD)?.memo).toBeNull();
    expect(h.ynab.transaction(POSTED_2)?.memo).toBe("posted");
  });

  it("treats IDs that differ only in case as duplicates and reports transaction_ids[i] on invalid IDs", async () => {
    const h = seeded();
    const mixed = `${uid(0xabcdef).toUpperCase()}_2026-12-08`;
    await expect(h.mutate(updateTransactions, { budget_id: IDS.plan, transaction_ids: [mixed, mixed.toLowerCase()], changes: { approved: true } })).rejects.toThrow(/twice/);
    await expect(h.mutate(updateTransactions, { budget_id: IDS.plan, transaction_ids: [uid(601), `${uid(1)}_2026-02-30`], changes: { approved: true } })).rejects.toThrow(/transaction_ids\[1\]/);
    expect(h.ynab.writes()).toHaveLength(0);
  });

  it("treats extra or duplicate rows in the PATCH response as outcome_uncertain", async () => {
    const h = seeded();
    const a = { ...(h.ynab.transaction(POSTED) as Transaction), approved: true };
    const extra = { ...(h.ynab.transaction(uid(600)) as Transaction) };
    h.ynab.respondRaw("PATCH", /\/transactions$/, 200, JSON.stringify({ data: { transaction_ids: [a.id, extra.id], transactions: [a, extra], server_knowledge: 1 } }), { apply: true });
    const error = await h.mutate(updateTransactions, { budget_id: IDS.plan, transaction_ids: [POSTED], changes: { approved: true } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UncertainOutcomeError);
    expect(h.db.exec<{ status: string; undoable: number }>("SELECT status, undoable FROM undo_journal").toArray()).toEqual([{ status: "outcome_uncertain", undoable: 0 }]);
  });
});

describe("clear_transactions with dated IDs", () => {
  it("clears a mixed batch and undoes it", async () => {
    const h = seeded();
    const result = await h.mutate(clearTransactions, { ...account, transaction_ids: [uid(606), POSTED], expected_total: "1484.01" });
    expect(result.cleared_count).toBe(2);
    expect(h.ynab.writes()[0]?.body).toEqual({ transactions: [{ id: uid(606), cleared: "cleared" }, { id: POSTED, cleared: "cleared" }] });
    await h.mutate(undoOperation, { entry_id: result.undo_entry_id });
    expect(h.ynab.transaction(POSTED)?.cleared).toBe("uncleared");
    expect(h.ynab.transaction(uid(606))?.cleared).toBe("uncleared");
  });

  it("clears more than three IDs, including one outside the 365-day window, and undoes", async () => {
    const h = seeded();
    const ids = [uid(601), uid(606), uid(607), POSTED, OLD];
    const result = await h.mutate(clearTransactions, { ...account, transaction_ids: ids });
    expect(result.cleared_count).toBe(5);
    expect(h.ynab.log.filter((r) => r.method === "GET" && r.path.endsWith(`/transactions/${OLD}`)).length).toBeGreaterThan(0);
    for (const id of ids) expect(h.ynab.transaction(id)?.cleared).toBe("cleared");
    const entry = getEntry(h.db, OWNER, result.undo_entry_id);
    expect((entry.undo as { rows: Array<{ id: string }> }).rows.map((r) => r.id)).toEqual(ids);
    await h.mutate(undoOperation, { entry_id: result.undo_entry_id });
    for (const id of ids) expect(h.ynab.transaction(id)?.cleared).toBe("uncleared");
  });

  it("treats IDs that differ only in case as duplicates", async () => {
    const h = seeded();
    const mixed = `${uid(0xabcdef).toUpperCase()}_2026-12-08`;
    await expect(h.mutate(clearTransactions, { ...account, transaction_ids: [mixed, mixed.toLowerCase()] })).rejects.toThrow(/duplicate/);
    expect(h.ynab.writes()).toHaveLength(0);
  });

  it("refuses extra unrelated rows in PATCH response so undo can never touch an unrelated transaction", async () => {
    const h = seeded();
    const clearedPosted = { ...(h.ynab.transaction(POSTED) as Transaction), cleared: "cleared" };
    const unrelated = { ...(h.ynab.transaction(uid(600)) as Transaction) };
    h.ynab.respondRaw("PATCH", /\/transactions$/, 200, JSON.stringify({ data: { transaction_ids: [POSTED, unrelated.id], transactions: [clearedPosted, unrelated], server_knowledge: 1 } }), { apply: true });
    const error = await h.mutate(clearTransactions, { ...account, transaction_ids: [POSTED] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UncertainOutcomeError);
    expect(h.db.exec<{ status: string; undoable: number }>("SELECT status, undoable FROM undo_journal").toArray()).toEqual([{ status: "outcome_uncertain", undoable: 0 }]);
  });
});

describe("delete_transaction with a posted dated ID", () => {
  it("deletes verbatim; undo recreates it under a new plain ID", async () => {
    const h = seeded();
    const result = await h.mutate(deleteTransaction, { budget_id: IDS.plan, transaction_id: POSTED });
    expect(h.ynab.writes()).toEqual([expect.objectContaining({ method: "DELETE", path: `/plans/${IDS.plan}/transactions/${POSTED}` })]);
    expect(h.ynab.transaction(POSTED)?.deleted).toBe(true);
    const entry = getEntry(h.db, OWNER, result.undo_entry_id);
    expect(entry.undo).toMatchObject({ type: "recreate_transaction", original_id: POSTED, body: { amount: 1_500_000, date: "2026-12-10" } });
    expect(entry.note).toMatch(/new plain transaction ID, not .*not tied to the scheduled transaction/);

    const preview = await h.query(previewUndo, { entry_id: result.undo_entry_id });
    expect(preview.conflicts).toEqual([]);
    expect(preview.warnings.join(" ")).toMatch(/plain transaction with a new ID, not tied to that schedule/);
    await h.mutate(undoOperation, { entry_id: result.undo_entry_id });
    const recreated = h.ynab.plan().transactions.filter((t) => !t.deleted && t.amount === 1_500_000 && t.date === "2026-12-10");
    expect(recreated).toHaveLength(1);
    expect(recreated[0]?.id).not.toBe(POSTED);
    expect(recreated[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.ynab.writes().filter((w) => w.method === "DELETE")).toHaveLength(1);
  });

  it("refuses to recreate when YNAB answers for the original ID with a different transaction or empty 200", async () => {
    const h = seeded();
    const result = await h.mutate(deleteTransaction, { budget_id: IDS.plan, transaction_id: POSTED });
    resolveElsewhere(h, POSTED);
    const preview = await h.query(previewUndo, { entry_id: result.undo_entry_id });
    expect(preview.conflicts.join(" ")).toMatch(/different transaction/);
    await expect(h.mutate(undoOperation, { entry_id: result.undo_entry_id })).rejects.toThrow();
    expect(h.ynab.writes()).toHaveLength(1);

    const h2 = seeded();
    const res2 = await h2.mutate(deleteTransaction, { budget_id: IDS.plan, transaction_id: POSTED });
    h2.ynab.respondRaw("GET", new RegExp(`/transactions/${POSTED}$`), 200, JSON.stringify({ data: {} }), { times: 5 });
    const preview2 = await h2.query(previewUndo, { entry_id: res2.undo_entry_id });
    expect(preview2.can_undo).toBe(false);
    expect(preview2.conflicts.join(" ")).toMatch(/unusable response/);
    await expect(h2.mutate(undoOperation, { entry_id: res2.undo_entry_id })).rejects.toThrow();
    expect(h2.ynab.writes()).toHaveLength(1);
  });

  it("treats unconfirmed DELETE responses as outcome_uncertain with no undo", async () => {
    for (const [label, raw] of [
      ["missing transaction", JSON.stringify({ data: {} })],
      ["deleted: false", JSON.stringify({ data: { transaction: posted(POSTED, "2026-12-10", 1_500_000, { deleted: false }) } })],
      ["different transaction ID", JSON.stringify({ data: { transaction: posted(uid(601), "2026-12-03", -45_670, { deleted: true }) } })],
    ] as const) {
      const h = seeded();
      h.ynab.respondRaw("DELETE", new RegExp(`/transactions/${POSTED}$`), 200, raw);
      const error = await h.mutate(deleteTransaction, { budget_id: IDS.plan, transaction_id: POSTED }).catch((e: unknown) => e);
      expect(error, label).toBeInstanceOf(UncertainOutcomeError);
      expect(h.db.exec<{ status: string; undoable: number }>("SELECT status, undoable FROM undo_journal").toArray(), label).toEqual([{ status: "outcome_uncertain", undoable: 0 }]);
    }
  });

  it("marks recreate undo uncertain when POST returns a missing ID, the original dated ID, or deleted: true", async () => {
    for (const [label, payload] of [
      ["missing ID", { account_id: IDS.checking, date: "2026-12-10", amount: 1_500_000, deleted: false }],
      ["original dated ID", posted(POSTED, "2026-12-10", 1_500_000, { deleted: false })],
      ["deleted: true", posted(uid(9999), "2026-12-10", 1_500_000, { deleted: true })],
    ] as const) {
      const h = seeded();
      const del = await h.mutate(deleteTransaction, { budget_id: IDS.plan, transaction_id: POSTED });
      h.ynab.respondRaw("POST", /\/transactions$/, 201, JSON.stringify({ data: { transaction: payload, server_knowledge: 1 } }));
      const error = await h.mutate(undoOperation, { entry_id: del.undo_entry_id }).catch((e: unknown) => e);
      expect(error, label).toBeInstanceOf(UncertainOutcomeError);
      expect(getEntry(h.db, OWNER, del.undo_entry_id).status, label).toBe("undo_uncertain");
    }
  });
});

describe("readForUndo never mistakes a mismatched GET for confirmed deletion", () => {
  it("blocks undo_create_by_delete when a fallback GET returns a different transaction", async () => {
    const h = seeded();
    const created = await h.mutate(createTransactions, {
      budget_id: IDS.plan,
      transactions: [
        { account_id: IDS.checking, date: "2026-12-10", amount: "-11.00", payee_id: IDS.grocer },
        { account_id: IDS.checking, date: "2026-12-11", amount: "-12.00", payee_id: IDS.grocer },
      ],
    });
    const [firstId, secondId] = created.transactions.map((t: { id: string }) => t.id);
    // Make the plan-wide list omit firstId so readForUndo falls back to GET /transactions/{firstId},
    // and make that single GET return an unrelated transaction.
    const realFetch = h.ynab.fetch;
    h.options.fetch = async (url, init) => {
      const parsed = new URL(url);
      if ((init.method ?? "GET") === "GET" && parsed.pathname.endsWith("/transactions")) {
        const res = await realFetch(url, init);
        const body = (await res.json()) as { data: { transactions: Transaction[]; server_knowledge: number } };
        body.data.transactions = body.data.transactions.filter((t) => t.id !== firstId);
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      }
      if ((init.method ?? "GET") === "GET" && parsed.pathname.endsWith(`/transactions/${firstId}`)) {
        const other = h.ynab.transaction(uid(601)) as Transaction;
        return new Response(JSON.stringify({ data: { transaction: other, server_knowledge: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return realFetch(url, init);
    };
    const preview = await h.query(previewUndo, { entry_id: created.undo_entry_id });
    expect(preview.can_undo).toBe(false);
    expect(preview.conflicts.join(" ")).toMatch(new RegExp(`${firstId}.*${uid(601)}`));
    await expect(h.mutate(undoCreateByDelete, { entry_id: created.undo_entry_id })).rejects.toThrow();
    expect(h.ynab.transaction(firstId)?.deleted).toBe(false);
    expect(h.ynab.transaction(secondId)?.deleted).toBe(false);
  });
});

describe("dated IDs that are not posted transactions are refused with zero writes", () => {
  type Case = { name: string; id: string; setup?: (h: Harness) => void };
  const cases: Case[] = [
    { name: "an upcoming occurrence of a schedule", id: UPCOMING },
    { name: "a missing dated ID", id: MISSING },
    { name: "a deleted posted transaction", id: DELETED },
    {
      name: "a posted dated ID with missing deleted flag (list and single GET)",
      id: POSTED,
      setup: (h) => {
        delete (h.ynab.transaction(POSTED) as unknown as Record<string, unknown>)["deleted"];
      },
    },
    {
      name: "a posted dated ID with null deleted flag outside the 365-day window",
      id: OLD,
      setup: (h) => {
        (h.ynab.transaction(OLD) as unknown as Record<string, unknown>)["deleted"] = null;
      },
    },
    // OLD is outside the 365-day list window, so every path reads it on its own and sees the spoofed answer.
    { name: "a dated ID YNAB resolves to a different transaction", id: OLD, setup: (h) => resolveElsewhere(h, OLD) },
  ];

  for (const c of cases) {
    describe(c.name, () => {
      const prepare = () => {
        const h = seeded();
        c.setup?.(h);
        return h;
      };
      const refused = async (h: Harness, run: Promise<unknown>) => {
        const error = await run.catch((e: unknown) => e);
        assertScheduledRefusal(error);
        expect(h.ynab.writes()).toHaveLength(0);
        // Never falls back to the schedule.
        expect(h.ynab.log.some((r) => r.path.includes("scheduled_transactions"))).toBe(false);
      };

      it("update_transaction (preview)", async () => {
        const h = prepare();
        await refused(h, h.call(updateTransaction, { budget_id: IDS.plan, transaction_id: c.id, memo: "x", mode: "preview" }));
      });

      it("update_transactions (small batch)", async () => {
        const h = prepare();
        await refused(h, h.mutate(updateTransactions, { budget_id: IDS.plan, transaction_ids: [uid(601), c.id], changes: { approved: true } }));
      });

      it("update_transactions (more than three IDs)", async () => {
        const h = prepare();
        await refused(h, h.mutate(updateTransactions, { budget_id: IDS.plan, transaction_ids: [uid(601), uid(606), uid(607), POSTED_2, c.id], changes: { approved: true } }));
      });

      it("clear_transactions (small batch)", async () => {
        const h = prepare();
        await refused(h, h.mutate(clearTransactions, { ...account, transaction_ids: [uid(606), c.id] }));
      });

      it("clear_transactions (more than three IDs)", async () => {
        const h = prepare();
        await refused(h, h.mutate(clearTransactions, { ...account, transaction_ids: [uid(601), uid(606), uid(607), uid(608), c.id] }));
      });

      it("delete_transaction", async () => {
        const h = prepare();
        await refused(h, h.mutate(deleteTransaction, { budget_id: IDS.plan, transaction_id: c.id }));
      });
    });
  }

  it("get_transaction still reads an upcoming occurrence as its schedule", async () => {
    const h = seeded();
    const result = await h.query(getTransaction, { budget_id: IDS.plan, transaction_id: UPCOMING });
    expect(result.transaction).toBeNull();
    expect(result.scheduled_occurrence.occurrence_date).toBe("2026-12-24");
  });

  it("refuses dated IDs with impossible dates before any request", async () => {
    const h = seeded();
    await expect(h.call(updateTransaction, { budget_id: IDS.plan, transaction_id: `${IDS.schedPay}_2026-02-30`, memo: "x", mode: "preview" })).rejects.toThrow(/real date/);
    await expect(h.mutate(deleteTransaction, { budget_id: IDS.plan, transaction_id: `${IDS.schedPay}_2026-13-01` })).rejects.toThrow(/real date/);
    expect(h.ynab.log).toHaveLength(0);
  });
});

describe("other entity IDs stay strict UUIDs", () => {
  it("refuses a dated ID for account, category and payee fields", async () => {
    const h = seeded();
    await expect(h.call(updateTransaction, { budget_id: IDS.plan, transaction_id: POSTED, category_id: `${IDS.rent}_2026-12-01`, mode: "preview" })).rejects.toThrow(/category UUID/);
    await expect(h.call(updateTransaction, { budget_id: IDS.plan, transaction_id: POSTED, payee_id: `${IDS.grocer}_2026-12-01`, mode: "preview" })).rejects.toThrow(/payee UUID/);
    await expect(h.mutate(clearTransactions, { budget_id: IDS.plan, account_id: `${IDS.checking}_2026-12-01`, transaction_ids: [POSTED] })).rejects.toThrow(/account UUID/);
    expect(h.ynab.writes()).toHaveLength(0);
  });
});
