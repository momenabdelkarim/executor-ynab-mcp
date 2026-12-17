/**
 * What a tool handler needs, independent of Executor's context types so handlers can be tested
 * with a mock `fetch` and a real SQLite database. `index.ts` builds these from `ctx`.
 */
import { number, object, string, type AppCache, type Sql, type SqlReader } from "apps";
import { LIMITS } from "./config.ts";
import { DEFAULT_DECIMAL_DIGITS, normalizeDigits } from "./core/money.ts";
import { PLAN_ALIASES } from "./core/validate.ts";
import { YnabClient, ynabPath, type FetchLike, type YnabClientOptions } from "./ynab/client.ts";
import type { PlanSettings } from "./ynab/types.ts";

/** A plan's currency, as this app formats and parses amounts for it. */
export interface CurrencyInfo {
  decimal_digits: number;
  iso_code: string;
  currency_symbol: string;
  /** "plan" when read from YNAB, "default" when YNAB reported no currency format. */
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
  /** The currency of a plan, cached per account for an hour. */
  currency(budgetId: string): Promise<CurrencyInfo>;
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
  if (!format || typeof format.decimal_digits !== "number") {
    return { decimal_digits: DEFAULT_DECIMAL_DIGITS, iso_code: "UNKNOWN", currency_symbol: "", source: "default" };
  }
  return {
    decimal_digits: normalizeDigits(format.decimal_digits),
    iso_code: format.iso_code ?? "UNKNOWN",
    currency_symbol: format.currency_symbol ?? "",
    source: "plan",
  };
}

async function readCurrency(client: YnabClient, budgetId: string): Promise<CurrencyInfo> {
  const response = await client.get<{ data: { settings: PlanSettings } }>(ynabPath`/plans/${budgetId}/settings`);
  return currencyFromSettings(response.data.settings);
}

function buildServices<S extends SqlReader>(options: ServiceOptions, sql: S): Services & { sql: S } {
  const clientOptions = { fetch: options.fetch, headers: options.headers, ...(options.signal ? { signal: options.signal } : {}), ...options.client };
  const ynab = new YnabClient(clientOptions);
  const memo = new Map<string, Promise<CurrencyInfo>>();
  return {
    ynab,
    sql,
    owner: options.owner,
    now: options.now ?? (() => Date.now()),
    currency(budgetId: string) {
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
      pending.catch(() => memo.delete(budgetId));
      return pending;
    },
  };
}

export function readServices(options: ServiceOptions, sql: SqlReader): ReadServices {
  return buildServices(options, sql);
}

export function writeServices(options: ServiceOptions, sql: Sql): WriteServices {
  return buildServices(options, sql);
}
