/**
 * Tool specifications, independent of Executor's operation constructors so handlers can be unit
 * tested directly. `src/app.ts` turns each spec into a `query` or `mutation`; only specs marked
 * `destructive` (YNAB deletions) get `approval: always()`.
 */
import type { ReadServices, WriteServices } from "../services.ts";
import type { Field } from "./schemas.ts";

export interface QuerySpec<I> {
  kind: "query";
  name: string;
  title: string;
  description: string;
  /** A strict JSON Schema object (unknown keys refused); see schemas.ts. */
  input: Field<I>;
  run: (s: ReadServices, input: I) => Promise<unknown>;
}

export interface MutationSpec<I> {
  kind: "mutation";
  name: string;
  title: string;
  description: string;
  /** A strict JSON Schema object (unknown keys refused); see schemas.ts. */
  input: Field<I>;
  /** Deletes data in YNAB. Gets `approval: always()`; nothing else does. */
  destructive?: boolean;
  /** Repeating the call with the same input leaves the same end state. */
  idempotent?: boolean;
  /** Writes only this app's SQLite, never YNAB. */
  localOnly?: boolean;
  run: (s: WriteServices, input: I) => Promise<unknown>;
}

// Specs are heterogeneous in their input types; the registry only needs their shared shape.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ToolSpec = QuerySpec<any> | MutationSpec<any>;

export function defineQuery<I>(spec: Omit<QuerySpec<I>, "kind">): QuerySpec<I> {
  return { kind: "query", ...spec };
}

export function defineMutation<I>(spec: Omit<MutationSpec<I>, "kind">): MutationSpec<I> {
  return { kind: "mutation", ...spec };
}

export interface ToolGroup {
  key: string;
  title: string;
  description: string;
  tools: ToolSpec[];
}
