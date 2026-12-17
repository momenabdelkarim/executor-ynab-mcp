/**
 * Runs a tool the way the Executor host does: the request input is first decoded with the
 * operation's own schema by the installed `apps` SDK (`Schema.decodeUnknownEffect(tool.input)`,
 * as the host's dispatcher does), and only the decoded value reaches the handler.
 */
import { Effect, Schema } from "effect";
import { allTools, buildOperation } from "../../src/app.ts";
import { FakeYnab } from "./fake-ynab.ts";
import { TestSql } from "./sqlite.ts";

export type Native = {
  kind: "query" | "mutation";
  input: unknown;
  run: (ctx: unknown, input: unknown) => Effect.Effect<unknown, unknown>;
};

export function native(op: object): Native {
  const value = Object.getOwnPropertySymbols(op)
    .map((s) => (op as Record<symbol, unknown>)[s])
    .find((v) => v && typeof v === "object" && "run" in (v as object));
  return value as Native;
}

export function executorContext(fake: FakeYnab, db: TestSql) {
  return {
    user: { accounts: { ynab: { id: "acc_1", headers: () => ({ authorization: "Bearer exsec2_handle" }) } } },
    fetch: (input: string, init?: RequestInit) => fake.fetch(input, init ?? {}),
    signal: new AbortController().signal,
    cache: {
      forAccount: () => ({
        get: async ({ load }: { load: (ctx: { fetch: typeof fetch; signal: AbortSignal }) => Promise<unknown> }) =>
          load({ fetch: ((input: string, init: RequestInit) => fake.fetch(input, init)) as unknown as typeof fetch, signal: new AbortController().signal }),
      }),
    },
    sql: db,
  };
}

function operation(name: string): Native {
  const spec = allTools.find((t) => t.name === name);
  if (!spec) throw new Error(`no tool ${name}`);
  return native(buildOperation(spec));
}

const decodeWith = (schema: unknown) =>
  (Schema as unknown as { decodeUnknownEffect: (s: unknown) => (i: unknown) => Effect.Effect<unknown, unknown> }).decodeUnknownEffect(schema);

/** Decode only. Resolves with the decoded input, rejects with the SDK's decode error. */
export function decodeInput(name: string, input: unknown): Promise<unknown> {
  return Effect.runPromise(decodeWith(operation(name).input)(input));
}

/** Decode with the SDK, then run the handler with the decoded input. */
export function callDecoded(name: string, input: unknown, fake: FakeYnab, db: TestSql): Promise<unknown> {
  const op = operation(name);
  return Effect.runPromise(Effect.flatMap(decodeWith(op.input)(input), (decoded) => op.run(executorContext(fake, db), decoded)));
}
