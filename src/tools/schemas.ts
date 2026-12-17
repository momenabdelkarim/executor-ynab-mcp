/**
 * Input schemas. Every tool input is a strict JSON Schema object: unknown keys are refused at
 * every level, including inside array items and nested objects, and booleans must be real JSON
 * booleans. This matters for money. Executor's `object()` decoder silently drops keys it does not
 * know, so a misspelt `dryRun: true` used to vanish on the way in and the call ran as a real write.
 * These schemas go to Executor through the public `jsonSchema()` constructor (see `toAppsSchema`),
 * whose validator rejects unknown keys instead.
 *
 * Handlers validate every value again in code (with clearer messages), so the same rules hold in
 * tests and on every path.
 */
import { jsonSchema, type Schema } from "apps";
import { LIMITS } from "../config.ts";
import { WRITE_MODES } from "../core/validate.ts";

type Json = Record<string, unknown>;

/** A JSON Schema fragment with the TypeScript type it validates. */
export interface Field<T, Optional extends boolean = false> {
  readonly json: Json;
  readonly isOptional: Optional;
  optional(): Field<T, true>;
  /** Phantom marker for the validated type; never set. */
  readonly __type?: T;
}

// Field types are heterogeneous; the helpers below only need their shared shape.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyField = Field<any, boolean>;
export type Fields = Readonly<Record<string, AnyField>>;
type FieldType<F> = F extends Field<infer T, boolean> ? T : never;
type RequiredKeys<F extends Fields> = { [K in keyof F]: F[K] extends Field<unknown, true> ? never : K }[keyof F];
type OptionalKeys<F extends Fields> = { [K in keyof F]: F[K] extends Field<unknown, true> ? K : never }[keyof F];
type Simplify<T> = { [K in keyof T]: T[K] } & {};
export type ObjectValue<F extends Fields> = Simplify<
  { [K in RequiredKeys<F>]: FieldType<F[K]> } & { [K in OptionalKeys<F>]?: FieldType<F[K]> | undefined }
>;

function field<T>(json: Json): Field<T, false> {
  const optional: Field<T, true> = { json, isOptional: true, optional: () => optional };
  return { json, isOptional: false, optional: () => optional };
}

/** Wrap a raw JSON Schema with the TypeScript type it validates. */
export function typed<T>(raw: Json): Field<T> {
  return field<T>(raw);
}

/** A strict object: unknown keys are refused. */
export function object<const F extends Fields>(fields: F, extra: Json = {}): Field<ObjectValue<F>> {
  const properties: Json = {};
  const required: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    properties[key] = value.json;
    if (!value.isOptional) required.push(key);
  }
  return field<ObjectValue<F>>({ type: "object", properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false, ...extra });
}

export function string(options: { description?: string; minLength?: number; maxLength?: number; pattern?: string } = {}): Field<string> {
  return field<string>({ type: "string", ...options });
}

export function boolean(options: { description?: string } = {}): Field<boolean> {
  return field<boolean>({ type: "boolean", ...options });
}

export function number(options: { description?: string } = {}): Field<number> {
  return field<number>({ type: "number", ...options });
}

export function array<T>(item: Field<T, boolean>, options: { description?: string; minItems?: number; maxItems?: number } = {}): Field<T[]> {
  return field<T[]>({ type: "array", items: item.json, ...options });
}

/** The Executor schema for a tool input. Built with `jsonSchema()`, whose decoder refuses unknown keys. */
export function toAppsSchema<T>(input: Field<T, boolean>): Schema<T> {
  return jsonSchema(input.json) as unknown as Schema<T>;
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

export function enumOf<const T extends readonly string[]>(values: T, description: string): Field<T[number]> {
  return typed<T[number]>({ type: "string", enum: [...values], description });
}

export function nullableEnum<const T extends readonly string[]>(values: T, description: string): Field<T[number] | "" | null> {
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

const PREVIEW_TOKEN_PATTERN = "^[0-9a-f]{64}$";

/**
 * Fields every routine (non-delete) write takes. `mode` is required and has no default: a preview
 * never writes, and an execute needs the token of a matching preview.
 */
export const previewFields = {
  mode: enumOf(
    WRITE_MODES,
    'Required. "preview": compute the exact write from fresh YNAB state, store a single-use preview_token (10 minutes) and change nothing. "execute": send exactly the previewed write; needs preview_token.',
  ),
  preview_token: string({
    description: 'Required with mode "execute": the token from a mode "preview" call of this same tool with the same arguments. The write runs only if fresh state still produces exactly the previewed request.',
    pattern: PREVIEW_TOKEN_PATTERN,
  }).optional(),
};

/** JSON Schema rules tying `preview_token` to `mode`, for `object(fields, previewRules)`. */
export const previewRules: Json = {
  allOf: [
    { if: { properties: { mode: { const: "execute" } }, required: ["mode"] }, then: { required: ["preview_token"] } },
    { if: { properties: { mode: { const: "preview" } }, required: ["mode"] }, then: { not: { required: ["preview_token"] } } },
  ],
};

/** A strict write input: `fields` plus the preview fields and the rules tying them together. */
export function writeInput<const F extends Fields>(fields: F) {
  return object({ ...fields, ...previewFields }, previewRules);
}

export const subtransactionItem = object({
  amount: typed<string | number>({ type: ["string", "number"], description: "Line amount, signed like the transaction." }),
  category_id: typed<string | null>({ type: ["string", "null"], description: "Exact category UUID for this line." }).optional(),
  payee_id: typed<string | null>({ type: ["string", "null"], description: "Exact payee UUID for this line." }).optional(),
  memo: typed<string | null>({ type: ["string", "null"], maxLength: 500, description: "Line memo." }).optional(),
});

export const subtransactionItems = array(subtransactionItem, {
  minItems: 2,
  maxItems: LIMITS.maxSubtransactions,
  description:
    "Split lines. Their amounts must add up exactly to the transaction amount, and their summed absolute amounts count against the per-item cap. Each line: amount (required), category_id, payee_id (exact UUID), memo.",
});

