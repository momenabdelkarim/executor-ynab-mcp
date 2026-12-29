/**
 * Input validation shared by every tool. Writes only ever take exact YNAB IDs: there is no name
 * lookup, fuzzy or otherwise, on any write path. Entity IDs are UUIDs; only transaction IDs may
 * also take YNAB's dated form `<uuid>_YYYY-MM-DD` (a transaction posted by a recurring schedule). Plan aliases ("last-used", "default") point at
 * whichever plan was used last and are refused on every write.
 */
import { LIMITS } from "../config.ts";
import { InputError, SafetyError } from "./errors.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A dated transaction ID, `<uuid>_YYYY-MM-DD`: a scheduled transaction's occurrence on that date. */
const DATED_TRANSACTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_(\d{4}-\d{2}-\d{2})$/i;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
export const PLAN_ALIASES = ["last-used", "default"] as const;

export type EntityKind =
  | "account"
  | "category"
  | "category_group"
  | "payee"
  | "payee_location"
  | "transaction"
  | "scheduled_transaction"
  | "transfer account";

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/** A plan (budget) ID for a write: an exact UUID. Aliases are refused. */
export function writeBudgetId(value: unknown): string {
  if (typeof value === "string" && (PLAN_ALIASES as readonly string[]).includes(value.trim().toLowerCase())) {
    throw new SafetyError(
      `budget_id "${value}" is an alias that can point at a different plan from one call to the next. ` +
        "Writes need the exact plan UUID; call list_budgets to find it.",
    );
  }
  if (!isUuid(value)) throw new InputError("budget_id must be the exact plan UUID from list_budgets.");
  return value.toLowerCase();
}

/** A plan (budget) ID for a read: an exact UUID, or the "last-used"/"default" alias. */
export function readBudgetId(value: unknown): string {
  if (typeof value === "string" && (PLAN_ALIASES as readonly string[]).includes(value)) return value;
  if (!isUuid(value)) {
    throw new InputError('budget_id must be a plan UUID from list_budgets (reads also accept "last-used" or "default").');
  }
  return value.toLowerCase();
}

/** An exact entity ID (UUID). Names are never accepted in place of an ID. */
export function exactId(kind: EntityKind, value: unknown, field = `${kind.replace(" ", "_")}_id`): string {
  if (!isUuid(value)) {
    throw new InputError(
      `${field} must be an exact ${kind} UUID. Names are not accepted here; look the ID up with a list or search tool first.`,
    );
  }
  return value.toLowerCase();
}

/** An optional exact entity ID; `null` is passed through where YNAB accepts null to clear a field. */
export function optionalExactId(kind: EntityKind, value: unknown, field?: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return exactId(kind, value, field);
}

/**
 * Whether a value is a dated transaction ID, `<uuid>_YYYY-MM-DD` with a real calendar date. YNAB
 * gives this form both to a transaction a recurring schedule has already posted (a real
 * transaction) and to an upcoming occurrence (only a preview of the schedule, not a transaction).
 */
export function isDatedTransactionId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = DATED_TRANSACTION_ID.exec(value);
  return match !== null && isIsoDate(match[1] as string);
}

/** A transaction ID for a read: a UUID (lowercased), or a dated ID such as `<uuid>_2026-01-31` kept verbatim (posted or upcoming). */
export function readTransactionId(value: unknown, field = "transaction_id"): string {
  if (isUuid(value)) return value.toLowerCase();
  if (isDatedTransactionId(value)) return value;
  throw new InputError(`${field} must be an exact transaction ID: a UUID, or a dated ID <uuid>_YYYY-MM-DD with a real date.`);
}

/**
 * A transaction ID for a write: a UUID (lowercased), or the dated ID (`<uuid>_YYYY-MM-DD`) of a
 * transaction a recurring schedule has posted. A dated ID is passed to YNAB verbatim (exact
 * characters and date suffix kept, never stripped or altered). It is only ever written after YNAB
 * returns it as a real, non-deleted transaction with that exact ID (see `checkWritableTransaction`);
 * an upcoming occurrence is refused, never redirected to its schedule. Every other entity kind
 * stays a strict UUID (`exactId`).
 */
export function writeTransactionId(value: unknown, field = "transaction_id"): string {
  if (isUuid(value)) return value.toLowerCase();
  if (isDatedTransactionId(value)) return value;
  throw new InputError(
    `${field} must be an exact transaction ID: a UUID, or a posted scheduled transaction's dated ID <uuid>_YYYY-MM-DD with a real date. Names are not accepted here; look the ID up with list_transactions or search_transactions first.`,
  );
}

/** A list of transaction IDs for a write: at least one, at most `max`, no duplicates (case-insensitive). */
export function writeTransactionIdList(values: readonly unknown[], field: string, max: number = LIMITS.maxBatchSize): string[] {
  if (!Array.isArray(values) || values.length === 0) throw new InputError(`${field} must list at least one transaction ID.`);
  if (values.length > max) throw new SafetyError(`${field} lists ${values.length} IDs; the limit per call is ${max}.`);
  const ids = values.map((value, index) => writeTransactionId(value, `${field}[${index}]`));
  if (new Set(ids.map((id) => id.toLowerCase())).size !== ids.length) throw new InputError(`${field} contains duplicate IDs.`);
  return ids;
}

/** A list of exact IDs: at least one, at most `max`, no duplicates. */
export function exactIdList(kind: EntityKind, values: readonly unknown[], field: string, max: number = LIMITS.maxBatchSize): string[] {
  if (!Array.isArray(values) || values.length === 0) throw new InputError(`${field} must list at least one ${kind} ID.`);
  if (values.length > max) throw new SafetyError(`${field} lists ${values.length} IDs; the limit per call is ${max}.`);
  const ids = values.map((value, index) => exactId(kind, value, `${field}[${index}]`));
  if (new Set(ids).size !== ids.length) throw new InputError(`${field} contains duplicate IDs.`);
  return ids;
}

/** Whether a string is a real calendar date in ISO `YYYY-MM-DD` form. */
export function isIsoDate(value: string): boolean {
  const match = ISO_DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** An ISO date (`YYYY-MM-DD`) between 1970 and 2099. */
export function isoDate(value: unknown, field = "date"): string {
  if (typeof value !== "string" || !isIsoDate(value)) throw new InputError(`${field} must be a real date in YYYY-MM-DD form.`);
  const year = Number(value.slice(0, 4));
  if (year < 1970 || year > 2099) throw new InputError(`${field} must be between 1970 and 2099.`);
  return value;
}

/** Today's date in UTC as `YYYY-MM-DD`. */
export function todayUtc(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Add days to an ISO date. */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (both ISO dates). */
export function daysBetween(from: string, to: string): number {
  const toTime = (value: string) => {
    const [y, m, d] = value.split("-").map(Number) as [number, number, number];
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toTime(to) - toTime(from)) / 86_400_000);
}

/**
 * A transaction date: not in the future. One day of slack lets a caller ahead of UTC enter
 * today's local date; YNAB makes the final check.
 */
export function transactionDate(value: unknown, now: number, field = "date"): string {
  const date = isoDate(value, field);
  if (date > addDays(todayUtc(now), 1)) {
    throw new InputError(`${field} ${date} is in the future. Use create_scheduled_transaction for future transactions.`);
  }
  return date;
}

/** A scheduled transaction date: in the future and at most five years ahead. */
export function scheduledDate(value: unknown, now: number, field = "date"): string {
  const date = isoDate(value, field);
  const today = todayUtc(now);
  if (date < addDays(today, -1)) throw new InputError(`${field} must be today or later for a scheduled transaction.`);
  if (date > addDays(today, 5 * 366)) throw new InputError(`${field} must be at most five years ahead.`);
  return date;
}

/** A plan month for a read: `YYYY-MM-01` or "current". */
export function readMonth(value: unknown, field = "month"): string {
  if (value === "current") return value;
  return writeMonth(value, field);
}

/** A plan month for a write: an exact `YYYY-MM-01`. "current" is refused because it shifts at month end. */
export function writeMonth(value: unknown, field = "month"): string {
  if (value === "current") {
    throw new SafetyError(`${field} "current" can change between preview and write at a month boundary; give the exact month as YYYY-MM-01.`);
  }
  const date = isoDate(value, field);
  if (!date.endsWith("-01")) throw new InputError(`${field} must be the first day of the month, such as 2026-12-01.`);
  return date;
}

/** First day of the month containing `date`. */
export function monthOf(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

/**
 * An `import_id`. YNAB caps it at 36 characters; this app also limits it to letters, digits and
 * `:` `-` `_` `.` so it matches YNAB's own `YNAB:<milliunits>:<date>:<n>` format. It is never
 * generated: omit it for manual entries that should match a later bank import.
 */
export function importId(value: unknown, field = "import_id"): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new InputError(`${field} must be a string.`);
  if (value.length === 0) throw new InputError(`${field} must not be empty; omit it instead.`);
  if (value.length > 36) throw new InputError(`${field} is ${value.length} characters; YNAB allows at most 36.`);
  if (!/^[A-Za-z0-9:_.\-]+$/.test(value)) {
    throw new InputError(`${field} may contain only letters, digits and : - _ . characters.`);
  }
  return value;
}

/** Bounded free text. `null` clears the field where YNAB allows it. */
export function boundedText(value: unknown, field: string, max: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") throw new InputError(`${field} must be a string.`);
  if (value.length > max) throw new InputError(`${field} is ${value.length} characters; the limit is ${max}.`);
  return value;
}

/**
 * Transaction and scheduled transaction writes name their payee by exact ID only. YNAB resolves a
 * `payee_name` by rename rules, then by an existing payee with that name, then by creating one, so
 * a name could silently attach a transaction to the wrong payee. A brand-new payee is created
 * explicitly with create_payee first, and its ID is used here.
 */
export function refusePayeeName(input: object, at: string): void {
  if ((input as Record<string, unknown>)["payee_name"] !== undefined) {
    throw new InputError(
      `${at}: payee_name is not accepted; writes take exact IDs only. Use payee_id (find it with search_payees), or create a new payee with create_payee and use its payee_id. For a transfer use transfer_account_id.`,
    );
  }
}

/** A strict boolean: `true` or `false`, never a string such as "false". */
export function strictBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new InputError(`${field} must be true or false (a JSON boolean, not a string).`);
  return value;
}

export const CLEARED_STATUSES = ["cleared", "uncleared", "reconciled"] as const;
export type ClearedStatus = (typeof CLEARED_STATUSES)[number];
export const FLAG_COLORS = ["red", "orange", "yellow", "green", "blue", "purple"] as const;
export type FlagColor = (typeof FLAG_COLORS)[number];
export const FREQUENCIES = [
  "never",
  "daily",
  "weekly",
  "everyOtherWeek",
  "twiceAMonth",
  "every4Weeks",
  "monthly",
  "everyOtherMonth",
  "every3Months",
  "every4Months",
  "twiceAYear",
  "yearly",
  "everyOtherYear",
] as const;
export type Frequency = (typeof FREQUENCIES)[number];
export const ACCOUNT_TYPES = ["checking", "savings", "cash", "creditCard", "otherAsset", "otherLiability"] as const;
export type SaveAccountType = (typeof ACCOUNT_TYPES)[number];

/** One of a fixed set of values. */
export function oneOf<const T extends readonly string[]>(values: T, value: unknown, field: string): T[number] {
  if (typeof value !== "string" || !values.includes(value)) {
    throw new InputError(`${field} must be one of: ${values.join(", ")}.`);
  }
  return value as T[number];
}

/** A flag color; `null` or "" removes the flag. */
export function flagColor(value: unknown): FlagColor | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  return oneOf(FLAG_COLORS, value, "flag_color");
}

/** A bounded positive integer option, such as a row limit. */
export function boundedInt(value: unknown, field: string, min: number, max: number, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new InputError(`${field} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

/** An optional delta cursor (`last_knowledge_of_server`). */
export function serverKnowledge(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new InputError("last_knowledge_of_server must be a non-negative whole number from a previous response.");
  }
  return value;
}

export const WRITE_MODES = ["preview", "execute"] as const;
export type WriteMode = (typeof WRITE_MODES)[number];

/**
 * The execution intent of a routine write, which must be explicit: `mode: "preview"` computes and
 * stores a single-use preview and changes nothing; `mode: "execute"` sends the write, and only
 * with the `preview_token` of a matching preview. There is no default, so a misspelt or dropped
 * field can never turn a preview into a real write.
 */
export function writeMode(input: { mode?: unknown; preview_token?: unknown }): WriteMode {
  const mode = input.mode;
  if (mode === undefined) {
    throw new InputError('mode is required: "preview" to see exactly what would be written, then "execute" with the preview_token it returns.');
  }
  if (mode !== "preview" && mode !== "execute") throw new InputError('mode must be "preview" or "execute".');
  if (mode === "preview") {
    if (input.preview_token !== undefined) throw new InputError('mode "preview" takes no preview_token; pass the token with mode "execute".');
    return "preview";
  }
  if (input.preview_token === undefined) {
    throw new InputError('mode "execute" needs the preview_token from a mode "preview" call of this same tool with the same arguments.');
  }
  if (typeof input.preview_token !== "string" || !/^[0-9a-f]{64}$/.test(input.preview_token)) {
    throw new InputError("preview_token must be the token returned by a preview of this same tool.");
  }
  return "execute";
}
