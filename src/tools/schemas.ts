/**
 * Input schema building blocks. Executor validates these at the tool boundary; handlers validate
 * again in code (with clearer messages) so the same rules hold in tests and on every path.
 */
import { array, boolean, jsonSchema, number, string, type Schema } from "apps";
import { LIMITS } from "../config.ts";

/** Wrap a raw JSON Schema with the TypeScript type it validates. */
export function typed<T>(raw: Record<string, unknown>): Schema<T> {
  return jsonSchema(raw) as unknown as Schema<T>;
}

export const budgetIdRead = () =>
  string({
    description: 'Plan (budget) UUID from list_budgets. Reads also accept "last-used" or "default".',
    minLength: 1,
  });

export const budgetIdWrite = () =>
  string({
    description: 'Exact plan (budget) UUID from list_budgets. Writes refuse the "last-used" and "default" aliases.',
    minLength: 1,
  });

export const id = (description: string) => string({ description, minLength: 1 });

export const nullableId = (description: string) => typed<string | null>({ type: ["string", "null"], description });

export const ids = (description: string, max: number = LIMITS.maxBatchSize) =>
  typed<string[]>({ type: "array", items: { type: "string" }, minItems: 1, maxItems: max, description });

export const amount = (description: string) =>
  typed<string | number>({
    type: ["string", "number"],
    description: `${description} Currency units, not milliunits. Prefer a decimal string such as "-12.34"; it must not have more decimals than the plan's currency.`,
  });

export const date = (description: string) => string({ description: `${description} Format YYYY-MM-DD.`, minLength: 10 });

export const month = (description: string) => string({ description: `${description} Format YYYY-MM-01.`, minLength: 7 });

export function enumOf<const T extends readonly string[]>(values: T, description: string): Schema<T[number]> {
  return typed<T[number]>({ type: "string", enum: [...values], description });
}

export function nullableEnum<const T extends readonly string[]>(values: T, description: string): Schema<T[number] | "" | null> {
  return typed<T[number] | "" | null>({ type: ["string", "null"], enum: [...values, "", null], description });
}

export const nullableText = (max: number, description: string) =>
  typed<string | null>({ type: ["string", "null"], maxLength: max, description });

export const text = (max: number, description: string) => typed<string>({ type: "string", maxLength: max, description });

export const flag = (description: string) => boolean({ description });

export const integer = (description: string) => number({ description });

export const limit = () => number({ description: `Rows to return (default ${LIMITS.defaultRows}, max ${LIMITS.maxRows}).` });
export const offset = () => number({ description: "Rows to skip; pass next_offset from the previous page." });
export const lastKnowledge = () =>
  number({ description: "Delta sync cursor: server_knowledge from a previous response. Only entities changed since then are returned." });

/** Fields every routine (non-delete) write accepts. */
export const previewFields = {
  dry_run: boolean({
    description: "Preview only: compute the exact write from fresh YNAB state, store a single-use preview_token (10 minutes) and change nothing.",
  }).optional(),
  preview_token: string({
    description: "Token from a dry run of this same tool with the same arguments. The write runs only if fresh state still produces exactly the previewed request.",
  }).optional(),
};

export const subtransactionItems = typed<
  Array<{ amount: string | number; category_id?: string | null; payee_id?: string | null; payee_name?: string | null; memo?: string | null }>
>({
  type: "array",
  minItems: 2,
  maxItems: LIMITS.maxSubtransactions,
  description:
    "Split lines. Their amounts must add up exactly to the transaction amount. Each line: amount (required), category_id, payee_id or payee_name, memo.",
  items: {
    type: "object",
    required: ["amount"],
    properties: {
      amount: { type: ["string", "number"] },
      category_id: { type: ["string", "null"] },
      payee_id: { type: ["string", "null"] },
      payee_name: { type: ["string", "null"], maxLength: 200 },
      memo: { type: ["string", "null"], maxLength: 500 },
    },
    additionalProperties: false,
  },
});

export { array };
