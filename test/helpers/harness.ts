/**
 * Runs tool specs the way Executor does, against the fake YNAB API and in-memory SQLite: each
 * call builds fresh services (a new client, so per-call request budgets apply), queries get a
 * read-only SQL reader, mutations the writable database. The clock is fixed and adjustable.
 */
import { readServices, writeServices, type ServiceOptions } from "../../src/services.ts";
import type { QuerySpec, MutationSpec } from "../../src/tools/define.ts";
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
  mutate<I>(spec: MutationSpec<I>, input: I): Promise<any>;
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
  return {
    ynab,
    db,
    clock,
    options,
    query: (spec, input) => spec.run(readServices(options, db.reader()), input),
    mutate: (spec, input) => spec.run(writeServices(options, db), input),
  };
}
