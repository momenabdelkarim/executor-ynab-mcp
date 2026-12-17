/**
 * What a tool handler needs, independent of Executor's context types so handlers can be tested
 * with a mock `fetch` and a real SQLite database. `index.ts` builds these from `ctx`.
 */
import { number, object, string, type AppCache, type Sql, type SqlReader } from "apps";
import { LIMITS } from "./config.ts";
import { SafetyError } from "./core/errors.ts";
import { DEFAULT_DECIMAL_DIGITS, isSupportedDigits } from "./core/money.ts";
import { PLAN_ALIASES } from "./core/validate.ts";
import { YnabClient, ynabPath, type FetchLike, type YnabClientOptions } from "./ynab/client.ts";
import type { PlanSettings } from "./ynab/types.ts";

/** A plan's currency, as this app formats and parses amounts for it. */
export interface CurrencyInfo {
  decimal_digits: number;
  iso_code: string;
  currency_symbol: string;
  /**
   * "plan" when read from YNAB; "missing" when YNAB reported no usable `decimal_digits`;
   * "unsupported" when it reported a precision milliunits cannot hold exactly. Reads then format
   * with 2 decimals and say so; writes refuse (see `writeServices`).
   */
  source: string;
}

const CurrencyInfoSchema = object({
  decimal_digits: number(),
  iso_code: string(),
  currency_symbol: string(),
  source: string(),
});

/** The part of Executor's `AppCache` this app uses (scoped to the account with `forAccount`). */
export type CacheLike = Pick<AppCache, "get">;

export interface Services {
  ynab: YnabClient;
  /** Partitions this app's SQLite rows by connected YNAB account. */
  owner: string;
  now(): number;
  /**
   * The currency of a plan, cached per account for an hour. For writes it fails closed: a plan
   * whose currency precision is missing or unsupported is refused, never guessed.
   */
  currency(budgetId: string): Promise<CurrencyInfo>;
  /** Every currency this call read, for binding previews to the precision their amounts used. */
  currenciesUsed(): Array<{ budget_id: string; decimal_digits: number; iso_code: string; source: string }>;
}

export interface ReadServices extends Services {
  sql: SqlReader;
}

export interface WriteServices extends Services {
  sql: Sql;
}

export interface ServiceOptions {
  fetch: FetchLike;
  headers: () => Record<string, string>;
  signal?: AbortSignal;
  owner: string;
  cache?: CacheLike;
  now?: () => number;
  client?: Partial<Pick<YnabClientOptions, "timeoutMs" | "maxRequests" | "retryDelayMs">>;
}

export function currencyFromSettings(settings: PlanSettings): CurrencyInfo {
  const format = settings.currency_format;
  const iso = typeof format?.iso_code === "string" ? format.iso_code : "UNKNOWN";
  const symbol = typeof format?.currency_symbol === "string" ? format.currency_symbol : "";
  const digits = format?.decimal_digits;
  if (!format || typeof digits !== "number" || !Number.isInteger(digits)) {
    return { decimal_digits: DEFAULT_DECIMAL_DIGITS, iso_code: iso, currency_symbol: symbol, source: "missing" };
  }
  if (!isSupportedDigits(digits)) {
    return { decimal_digits: DEFAULT_DECIMAL_DIGITS, iso_code: iso, currency_symbol: symbol, source: "unsupported" };
  }
  return { decimal_digits: digits, iso_code: iso, currency_symbol: symbol, source: "plan" };
}

/** Refuse to write with a currency whose precision YNAB did not report exactly. */
export function assertWritableCurrency(budgetId: string, currency: CurrencyInfo): CurrencyInfo {
  if (currency.source === "plan" && isSupportedDigits(currency.decimal_digits)) return currency;
  const why = currency.source === "unsupported" ? "a currency precision this app cannot represent exactly" : "no currency precision (currency_format.decimal_digits)";
  throw new SafetyError(
    `YNAB reported ${why} for plan ${budgetId}. Writes are refused rather than guessing how many decimals its amounts have. Check the plan's currency settings in YNAB.`,
  );
}

async function readCurrency(client: YnabClient, budgetId: string): Promise<CurrencyInfo> {
  const response = await client.get<{ data: { settings: PlanSettings } }>(ynabPath`/plans/${budgetId}/settings`);
  return currencyFromSettings(response.data.settings);
}

function buildServices<S extends SqlReader>(options: ServiceOptions, sql: S, failClosed: boolean): Services & { sql: S } {
  const clientOptions = { fetch: options.fetch, headers: options.headers, ...(options.signal ? { signal: options.signal } : {}), ...options.client };
  const ynab = new YnabClient(clientOptions);
  const memo = new Map<string, Promise<CurrencyInfo>>();
  const used = new Map<string, CurrencyInfo>();
  const load = (budgetId: string): Promise<CurrencyInfo> => {
    const existing = memo.get(budgetId);
    if (existing) return existing;
    let pending: Promise<CurrencyInfo>;
    if ((PLAN_ALIASES as readonly string[]).includes(budgetId) || !options.cache) {
      pending = readCurrency(ynab, budgetId);
    } else {
      pending = options.cache.get<CurrencyInfo>({
        key: ["plan-currency", budgetId],
        schema: CurrencyInfoSchema,
        freshFor: LIMITS.settingsFreshFor,
        staleFor: LIMITS.settingsStaleFor,
        load: ({ fetch, signal }) =>
          readCurrency(
            new YnabClient({ ...clientOptions, fetch: (input, init) => fetch(input, init), signal }),
            budgetId,
          ),
      });
    }
    memo.set(budgetId, pending);
    pending.then((info) => used.set(budgetId, info)).catch(() => memo.delete(budgetId));
    return pending;
  };
  return {
    ynab,
    sql,
    owner: options.owner,
    now: options.now ?? (() => Date.now()),
    async currency(budgetId: string) {
      const info = await load(budgetId);
      used.set(budgetId, info);
      return failClosed ? assertWritableCurrency(budgetId, info) : info;
    },
    currenciesUsed() {
      return [...used.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([budget_id, info]) => ({ budget_id, decimal_digits: info.decimal_digits, iso_code: info.iso_code, source: info.source }));
    },
  };
}

export function readServices(options: ServiceOptions, sql: SqlReader): ReadServices {
  return buildServices(options, sql, false);
}

/** Services for mutations. Their `currency` fails closed on a missing or unsupported precision. */
export function writeServices(options: ServiceOptions, sql: Sql): WriteServices {
  return buildServices(options, sql, true);
}
