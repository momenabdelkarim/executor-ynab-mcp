/**
 * Runs tool specs the way Executor does, against the fake YNAB API and in-memory SQLite: each
 * call builds fresh services (a new client, so per-call request budgets apply), queries get a
 * read-only SQL reader, mutations the writable database. The clock is fixed and adjustable.
 *
 * `mutate` is the convenient path most tests use: for a routine write given without `mode` it
 * makes two calls, `mode: "preview"` then `mode: "execute"` with the returned token, as a client
 * would; for an undo given without `expected_fingerprint` it runs preview_undo first and passes
 * the entry's budget_id and fingerprint. `call` runs exactly the input given, nothing added.
 */
import { readServices, writeServices, type ServiceOptions } from "../../src/services.ts";
import type { QuerySpec, MutationSpec } from "../../src/tools/define.ts";
import { previewUndo } from "../../src/tools/undo.ts";
import { getEntry } from "../../src/store/journal.ts";
import { FakeYnab } from "./fake-ynab.ts";
import { TestSql } from "./sqlite.ts";

export const START = Date.parse("2026-12-17T12:00:00Z");
export const OWNER = "acc_test_owner";

export interface Harness {
  ynab: FakeYnab;
  db: TestSql;
  clock: { now: number };
  options: ServiceOptions;
  query<I>(spec: QuerySpec<I>, input: I): Promise<any>;
  /** Preview then execute a routine write (or preview then run an undo), as a client would. */
  mutate<I>(spec: MutationSpec<I>, input: Partial<I> & Record<string, unknown>): Promise<any>;
  /** Run exactly this input once, without decoding (handler-level checks only). */
  call<I>(spec: MutationSpec<I>, input: Record<string, unknown>): Promise<any>;
}

function takesMode(spec: MutationSpec<unknown>): boolean {
  const json = (spec.input as unknown as { json: { properties?: Record<string, unknown> } }).json;
  return Boolean(json.properties && "mode" in json.properties);
}

export function harness(overrides: Partial<ServiceOptions> = {}): Harness {
  const ynab = new FakeYnab();
  const db = new TestSql();
  const clock = { now: START };
  const options: ServiceOptions = {
    fetch: ynab.fetch,
    headers: () => ({ authorization: "Bearer exsec2_test_handle" }),
    owner: OWNER,
    now: () => clock.now,
    client: { retryDelayMs: 0 },
    ...overrides,
  };
  const call = <I>(spec: MutationSpec<I>, input: unknown) => spec.run(writeServices(options, db), input as I);
  const query = <I>(spec: QuerySpec<I>, input: I) => spec.run(readServices(options, db.reader()), input);
  return {
    ynab,
    db,
    clock,
    options,
    query,
    call,
    mutate: async (spec, input) => {
      const raw = input as Record<string, unknown>;
      if (spec.name === "undo_operation" || spec.name === "undo_create_by_delete") {
        const entryId = String(raw["entry_id"]);
        let fingerprint = raw["expected_fingerprint"];
        if (fingerprint === undefined) {
          const preview = (await query(previewUndo, { entry_id: entryId })) as { expected_fingerprint: string | null };
          fingerprint = preview.expected_fingerprint ?? "0".repeat(64);
        }
        const budgetId = raw["budget_id"] ?? getEntry(db, options.owner, entryId).budget_id;
        return call(spec, { ...raw, budget_id: budgetId, expected_fingerprint: fingerprint });
      }
      if (!takesMode(spec as MutationSpec<unknown>) || raw["mode"] !== undefined) return call(spec, raw);
      const preview = (await call(spec, { ...raw, mode: "preview" })) as { preview_token: string };
      return call(spec, { ...raw, mode: "execute", preview_token: preview.preview_token });
    },
  };
}
