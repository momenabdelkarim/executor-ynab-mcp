import { describe, expect, it } from "vitest";
import { getEntry } from "../src/store/journal.ts";
import { listTransactions, searchTransactions, getTransaction } from "../src/tools/transactions-read.ts";
import { createTransaction, createTransactions, deleteTransaction, updateTransaction, updateTransactions } from "../src/tools/transactions-write.ts";
import { IDS, uid } from "./helpers/fake-ynab.ts";
import { harness, OWNER } from "./helpers/harness.ts";

const item = { account_id: IDS.checking, date: "2026-12-16", payee_id: IDS.grocer };
const base = { budget_id: IDS.plan, ...item };
/** No payee: for transfers, which take transfer_account_id instead. */
const bare = { budget_id: IDS.plan, account_id: IDS.checking, date: "2026-12-16" };

describe("create_transaction", () => {
  it("creates with exact decimal money, uncleared by default, and no generated import_id", async () => {
    const h = harness();
    const result = await h.mutate(createTransaction, { ...base, amount: "-12.34", payee_id: IDS.grocer, category_id: IDS.groceries, memo: "milk" });
    expect(result.mode).toBe("execute");
    expect(result.preview_verified).toBe(true);
    expect(result.transaction.amount).toBe("-12.34");
    expect(result.transaction.amount_milliunits).toBe(-12340);
    expect(result.verification.ok).toBe(true);
    const [post] = h.ynab.writes();
    expect(post?.method).toBe("POST");
    expect(post?.body).toEqual({
      transaction: { account_id: IDS.checking, date: "2026-12-16", amount: -12340, payee_id: IDS.grocer, category_id: IDS.groceries, memo: "milk", cleared: "uncleared" },
    });
    expect(result.undo_tool).toBe("undo_create_by_delete");
    const entry = getEntry(h.db, OWNER, result.undo_entry_id);
    expect(entry.undo?.type).toBe("delete_transactions");
    expect(result).not.toHaveProperty("raw");
  });

  it("uses the plan's currency digits: JPY has none", async () => {
    const h = harness();
    const ok = await h.mutate(createTransaction, { budget_id: IDS.planJpy, account_id: IDS.jpyCash, date: "2026-12-16", amount: "-1500", payee_id: IDS.grocer, category_id: IDS.jpyFood });
    expect(ok.transaction.amount).toBe("-1500");
    expect(ok.transaction.amount_milliunits).toBe(-1_500_000);
    await expect(h.mutate(createTransaction, { budget_id: IDS.planJpy, account_id: IDS.jpyCash, date: "2026-12-16", amount: "-15.5", payee_id: IDS.grocer })).rejects.toThrow(/more decimal places/);
  });

  it("uses the plan's currency digits: KWD has three", async () => {
    const h = harness();
    const ok = await h.mutate(createTransaction, { budget_id: IDS.planKwd, account_id: IDS.kwdCash, date: "2026-12-16", amount: "-1.234", payee_id: IDS.grocer });
    expect(ok.transaction.amount_milliunits).toBe(-1234);
  });

  it('refuses the "last-used" and "default" aliases and sends nothing', async () => {
    const h = harness();
    for (const alias of ["last-used", "default"]) {
      await expect(h.mutate(createTransaction, { ...base, budget_id: alias, amount: "-1.00" })).rejects.toThrow(/exact plan UUID/);
    }
    expect(h.ynab.log).toHaveLength(0);
  });

  it("refuses names in place of IDs", async () => {
    const h = harness();
    await expect(h.mutate(createTransaction, { ...base, amount: "-1.00", category_id: "Groceries" })).rejects.toThrow(/exact category UUID/);
    await expect(h.mutate(createTransaction, { ...base, account_id: "Checking", amount: "-1.00" })).rejects.toThrow(/exact account UUID/);
    expect(h.ynab.writes()).toHaveLength(0);
  });

  it("refuses closed accounts, future dates and NaN amounts", async () => {
    const h = harness();
    await expect(h.mutate(createTransaction, { ...base, account_id: IDS.closed, amount: "-1.00" })).rejects.toThrow(/closed/);
    await expect(h.mutate(createTransaction, { ...base, date: "2027-01-05", amount: "-1.00" })).rejects.toThrow(/future/);
    await expect(h.mutate(createTransaction, { ...base, amount: Number.NaN })).rejects.toThrow(/NaN/);
    expect(h.ynab.writes()).toHaveLength(0);
  });

  it("validates import_id and reports YNAB duplicates", async () => {
    const h = harness();
    await expect(h.mutate(createTransaction, { ...base, amount: "-1.00", import_id: "x".repeat(37) })).rejects.toThrow(/at most 36/);
    const first = await h.mutate(createTransaction, { ...base, amount: "-1.00", import_id: "YNAB:-1000:2026-12-16:1" });
    expect(first.transaction.import_id).toBe("YNAB:-1000:2026-12-16:1");
    const batch = await h.mutate(createTransactions, { budget_id: IDS.plan, transactions: [{ ...item, amount: "-1.00", import_id: "YNAB:-1000:2026-12-16:1" }] });
    expect(batch.duplicate_import_ids).toEqual(["YNAB:-1000:2026-12-16:1"]);
    expect(batch.transactions).toHaveLength(0);
  });

  it("creates splits whose lines sum exactly, with no parent category", async () => {
    const h = harness();
    const result = await h.mutate(createTransaction, {
      ...base,
      amount: "-30.00",
      payee_id: IDS.grocer,
      subtransactions: [
        { amount: "-20.00", category_id: IDS.groceries },
        { amount: "-10.00", category_id: IDS.dining, memo: "lunch" },
      ],
    });
    expect(result.transaction.subtransactions).toHaveLength(2);
    expect(result.transaction.category_id).toBeNull();
    await expect(
      h.mutate(createTransaction, { ...base, amount: "-30.00", subtransactions: [{ amount: "-20.00" }, { amount: "-9.99" }] }),
    ).rejects.toThrow(/sum exactly/);
    await expect(
      h.mutate(createTransaction, { ...base, amount: "-30.00", category_id: IDS.dining, subtransactions: [{ amount: "-20.00" }, { amount: "-10.00" }] }),
    ).rejects.toThrow(/split has no category/);
    await expect(h.mutate(createTransaction, { ...base, account_id: IDS.brokerage, amount: "-3.00", subtransactions: [{ amount: "-2.00" }, { amount: "-1.00" }] })).rejects.toThrow(/tracking account/);
  });

  it("creates transfers by exact account ID", async () => {
    const h = harness();
    const result = await h.mutate(createTransaction, { ...bare, amount: "-50.00", transfer_account_id: IDS.savings });
    expect(result.transaction.payee_id).toBe(IDS.tpSavings);
    expect(result.transaction.transfer_account_id).toBe(IDS.savings);
    await expect(h.mutate(createTransaction, { ...bare, amount: "-50.00", transfer_account_id: IDS.savings, category_id: IDS.dining })).rejects.toThrow(/no category/);
    await expect(h.mutate(createTransaction, { ...bare, amount: "-50.00", transfer_account_id: IDS.closed })).rejects.toThrow(/closed/);
    await expect(h.mutate(createTransaction, { ...base, amount: "-50.00", transfer_account_id: IDS.savings })).rejects.toThrow(/payee_id or transfer_account_id|only one of/);
  });

  it("refuses an identical create within 15 minutes unless allow_duplicate", async () => {
    const h = harness();
    const input = { ...base, amount: "-9.99", payee_id: IDS.grocer };
    await h.mutate(createTransaction, input);
    await expect(h.mutate(createTransaction, input)).rejects.toThrow(/likely duplicate/);
    const again = await h.mutate(createTransaction, { ...input, allow_duplicate: true });
    expect(again.transaction.id).toBeDefined();
    h.clock.now += 16 * 60_000;
    await expect(h.mutate(createTransaction, input)).resolves.toBeDefined();
    expect(h.ynab.writes()).toHaveLength(3);
  });

  it("does not retry a failed create, and treats a 5xx outcome as uncertain", async () => {
    const h = harness();
    h.ynab.fail("POST", /\/transactions$/, 503);
    await expect(h.mutate(createTransaction, { ...base, amount: "-5.00" })).rejects.toThrow(/not retried/);
    expect(h.ynab.writes()).toHaveLength(1);
    await expect(h.mutate(createTransaction, { ...base, amount: "-5.00" })).rejects.toThrow(/outcome is unknown/);
    expect(h.ynab.writes()).toHaveLength(1);
  });

  it("does not retry after a network failure, and a definite refusal frees the receipt", async () => {
    const h = harness();
    h.ynab.fail("POST", /\/transactions$/, "network");
    await expect(h.mutate(createTransaction, { ...base, amount: "-6.00" })).rejects.toThrow(/may or may not have been applied/);
    expect(h.ynab.writes()).toHaveLength(1);
    h.ynab.fail("POST", /\/transactions$/, 400);
    await expect(h.mutate(createTransaction, { ...base, amount: "-7.00" })).rejects.toThrow(/400/);
    await expect(h.mutate(createTransaction, { ...base, amount: "-7.00" })).resolves.toBeDefined();
  });

  it("does not retry on 429", async () => {
    const h = harness();
    h.ynab.fail("POST", /\/transactions$/, 429);
    await expect(h.mutate(createTransaction, { ...base, amount: "-8.00" })).rejects.toThrow(/rate limit/);
    expect(h.ynab.writes()).toHaveLength(1);
  });
});

describe("create_transactions", () => {
  it("creates a batch as one request and one journal entry", async () => {
    const h = harness();
    const result = await h.mutate(createTransactions, {
      budget_id: IDS.plan,
      transactions: [
        { ...item, amount: "-1.00", payee_id: IDS.grocer },
        { ...item, amount: "-2.00", payee_id: IDS.grocer },
        { ...item, amount: "100.00", payee_id: IDS.employer, category_id: IDS.rta },
      ],
    });
    expect(result.transactions).toHaveLength(3);
    expect(h.ynab.writes()).toHaveLength(1);
    const entry = getEntry(h.db, OWNER, result.undo_entry_id);
    expect(entry.undo?.type === "delete_transactions" && entry.undo.rows.length).toBe(3);
  });

  it("refuses more than 25, unknown fields, identical rows and oversized totals", async () => {
    const h = harness();
    const many = Array.from({ length: 26 }, (_, i) => ({ ...item, amount: `-${i + 1}.00` }));
    await expect(h.mutate(createTransactions, { budget_id: IDS.plan, transactions: many })).rejects.toThrow(/At most 25/);
    await expect(h.mutate(createTransactions, { budget_id: IDS.plan, transactions: [{ ...item, amount: "-1.00", category: "Groceries" } as never] })).rejects.toThrow(/unknown field/);
    await expect(h.mutate(createTransactions, { budget_id: IDS.plan, transactions: [{ ...item, amount: "-1.00" }, { ...item, amount: "-1.00" }] })).rejects.toThrow(/identical/);
    const big = Array.from({ length: 6 }, () => ({ ...item, amount: "-9000000.00", memo: Math.random().toString() }));
    await expect(h.mutate(createTransactions, { budget_id: IDS.plan, transactions: big })).rejects.toThrow(/batch safety cap/);
    expect(h.ynab.writes()).toHaveLength(0);
  });
});

describe("update_transaction", () => {
  it("changes fields, verifies them, and journals the previous values", async () => {
    const h = harness();
    const result = await h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(601), category_id: IDS.dining, memo: "snacks", approved: true });
    expect(result.transaction.category_id).toBe(IDS.dining);
    expect(result.verification.ok).toBe(true);
    const entry = getEntry(h.db, OWNER, result.undo_entry_id);
    expect(entry.undo).toMatchObject({ type: "restore_transactions", rows: [{ id: uid(601), restore: { category_id: IDS.groceries, memo: null, approved: false } }] });
    expect(result.undo_tool).toBe("undo_operation");
  });

  it("refuses changes YNAB would silently ignore on a split", async () => {
    const h = harness();
    await expect(h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(602), amount: "-130.00" })).rejects.toThrow(/split/);
    await expect(h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(602), category_id: IDS.dining })).rejects.toThrow(/split/);
    const memo = await h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(602), memo: "ok on splits" });
    expect(memo.transaction.memo).toBe("ok on splits");
  });

  it("turns a transaction into a split (recorded, not undoable)", async () => {
    const h = harness();
    const result = await h.mutate(updateTransaction, {
      budget_id: IDS.plan,
      transaction_id: uid(601),
      subtransactions: [
        { amount: "-40.00", category_id: IDS.groceries },
        { amount: "-5.67", category_id: IDS.dining },
      ],
    });
    expect(result.transaction.subtransactions).toHaveLength(2);
    expect(result.undo_tool).toBeNull();
    await expect(
      h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(607), subtransactions: [{ amount: "-20.00" }, { amount: "-4.00" }] }),
    ).rejects.toThrow(/sum exactly/);
  });

  it("refuses a no-op and unknown transactions", async () => {
    const h = harness();
    await expect(h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(601) })).rejects.toThrow(/at least one field/);
    await expect(h.mutate(updateTransaction, { budget_id: IDS.plan, transaction_id: uid(9999), memo: "x" })).rejects.toThrow(/404/);
  });
});

describe("update_transactions", () => {
  it("applies one set of changes to many IDs in one request", async () => {
    const h = harness();
    const ids = [uid(601), uid(606), uid(607), uid(608)];
    const result = await h.mutate(updateTransactions, { budget_id: IDS.plan, transaction_ids: ids, changes: { approved: true, flag_color: "blue" } });
    expect(result.transactions).toHaveLength(4);
    expect(h.ynab.writes()).toHaveLength(1);
    expect(h.ynab.writes()[0]?.body).toEqual({ transactions: ids.map((id) => ({ id, approved: true, flag_color: "blue" })) });
    for (const id of ids) expect(h.ynab.transaction(id)?.approved).toBe(true);
    const entry = getEntry(h.db, OWNER, result.undo_entry_id);
    expect(entry.undo?.type === "restore_transactions" && entry.undo.rows.length).toBe(4);
  });

  it("applies per-item changes, categorizing in bulk", async () => {
    const h = harness();
    const result = await h.mutate(updateTransactions, {
      budget_id: IDS.plan,
      items: [
        { transaction_id: uid(608), category_id: IDS.dining, approved: true },
        { transaction_id: uid(601), memo: "weekly shop", cleared: "cleared" },
      ],
    });
    expect(result.verification.ok).toBe(true);
    expect(h.ynab.transaction(uid(608))?.category_id).toBe(IDS.dining);
    expect(h.ynab.transaction(uid(601))?.cleared).toBe("cleared");
  });

  it("refuses ambiguous, duplicate, unknown-field and oversized batches", async () => {
    const h = harness();
    await expect(h.mutate(updateTransactions, { budget_id: IDS.plan, transaction_ids: [uid(601)], changes: { approved: true }, items: [{ transaction_id: uid(601), memo: "x" }] })).rejects.toThrow(/either/);
    await expect(h.mutate(updateTransactions, { budget_id: IDS.plan, transaction_ids: [uid(601), uid(601)], changes: { approved: true } })).rejects.toThrow(/twice/);
    await expect(h.mutate(updateTransactions, { budget_id: IDS.plan, items: [{ transaction_id: uid(601), categroy_id: IDS.dining } as never] })).rejects.toThrow(/unknown field/);
    await expect(h.mutate(updateTransactions, { budget_id: IDS.plan, transaction_ids: Array.from({ length: 26 }, (_, i) => uid(5000 + i)), changes: { approved: true } })).rejects.toThrow(/At most 25/);
    expect(h.ynab.writes()).toHaveLength(0);
  });
});

describe("delete_transaction", () => {
  it("deletes and journals a recreate plan", async () => {
    const h = harness();
    const result = await h.mutate(deleteTransaction, { budget_id: IDS.plan, transaction_id: uid(606) });
    expect(result.deleted_transaction.id).toBe(uid(606));
    expect(h.ynab.transaction(uid(606))?.deleted).toBe(true);
    const entry = getEntry(h.db, OWNER, result.undo_entry_id);
    expect(entry.undo).toMatchObject({ type: "recreate_transaction", original_id: uid(606), body: { amount: -15_990, account_id: IDS.checking } });
    await expect(h.mutate(deleteTransaction, { budget_id: IDS.plan, transaction_id: uid(606) })).rejects.toThrow(/already deleted/);
  });
});

describe("transaction reads", () => {
  it("lists with filters and caps", async () => {
    const h = harness();
    const result = await h.query(listTransactions, { budget_id: "last-used", account_id: IDS.checking, cleared: "uncleared", limit: 2 });
    expect(result.returned).toBe(2);
    expect(result.has_more).toBe(true);
    expect(result.transactions.every((t: { cleared: string }) => t.cleared === "uncleared")).toBe(true);
    const outflows = await h.query(listTransactions, { budget_id: IDS.plan, min_amount: "-20.00", max_amount: "-10.00" });
    expect(outflows.transactions.map((t: { id: string }) => t.id).sort()).toEqual([uid(606), uid(609), uid(610), uid(611)].sort());
  });

  it("searches text across split lines and by exact amount", async () => {
    const h = harness();
    const byText = await h.query(searchTransactions, { budget_id: IDS.plan, query: "coffee" });
    expect(byText.transactions.map((t: { id: string }) => t.id)).toEqual([uid(602)]);
    const byAmount = await h.query(searchTransactions, { budget_id: IDS.plan, amount: "20.00" });
    expect(byAmount.transactions.map((t: { id: string }) => t.id)).toContain(uid(602));
  });

  it("gets one transaction, or the scheduled transaction behind an occurrence ID", async () => {
    const h = harness();
    const one = await h.query(getTransaction, { budget_id: IDS.plan, transaction_id: uid(602) });
    expect(one.transaction.subtransactions).toHaveLength(2);
    const occurrence = await h.query(getTransaction, { budget_id: IDS.plan, transaction_id: `${IDS.schedRent}_2027-01-01` });
    expect(occurrence.scheduled_occurrence.scheduled_transaction.id).toBe(IDS.schedRent);
  });
});
