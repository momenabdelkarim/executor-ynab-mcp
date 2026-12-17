/** User and plan (budget) tools. YNAB now calls budgets "plans"; the API paths are /plans/... */
import { boolean, object, string } from "apps";
import { LIMITS } from "../config.ts";
import { InputError } from "../core/errors.ts";
import { boundedInt, readBudgetId, serverKnowledge } from "../core/validate.ts";
import { currencyFromSettings } from "../services.ts";
import * as api from "../ynab/api.ts";
import { formatAccount, formatCategory, formatMonthSummary, formatPayee, formatScheduled, formatTransaction, money, page } from "../ynab/format.ts";
import { sumMilliunits } from "../core/money.ts";
import type { PlanSummary } from "../ynab/types.ts";
import { defineQuery, type ToolGroup } from "./define.ts";
import { budgetIdRead, lastKnowledge, limit } from "./schemas.ts";

function planInfo(p: PlanSummary): Record<string, unknown> {
  return {
    id: p.id,
    name: p.name,
    last_modified_on: p.last_modified_on ?? null,
    first_month: p.first_month ?? null,
    last_month: p.last_month ?? null,
    date_format: p.date_format?.format ?? null,
    currency: p.currency_format
      ? {
          iso_code: p.currency_format.iso_code,
          decimal_digits: p.currency_format.decimal_digits,
          symbol: p.currency_format.currency_symbol ?? null,
          example: p.currency_format.example_format ?? null,
        }
      : null,
  };
}

export const getUser = defineQuery({
  name: "get_user",
  title: "Get YNAB user",
  description: "Return the YNAB user ID of the connected token. Useful to confirm the account is connected.",
  input: object({}),
  run: async (s) => ({ user: await api.getUser(s.ynab) }),
});

export const listBudgets = defineQuery({
  name: "list_budgets",
  title: "List budgets (plans)",
  description:
    "List every plan (budget) with its exact UUID, months and currency. Use the UUID as budget_id everywhere; writes accept only the exact UUID.",
  input: object({ include_accounts: boolean({ description: "Also include each plan's accounts with balances." }).optional() }),
  run: async (s, input) => {
    const { plans, default_plan } = await api.listPlans(s.ynab, input.include_accounts === true);
    return {
      budgets: plans.map((p) => ({
        ...planInfo(p),
        ...(input.include_accounts
          ? { accounts: (p.accounts ?? []).filter((a) => !a.deleted).map((a) => formatAccount(a, p.currency_format?.decimal_digits ?? 2)) }
          : {}),
      })),
      default_budget_id: default_plan?.id ?? null,
    };
  },
});

export const getBudgetSummary = defineQuery({
  name: "get_budget_summary",
  title: "Get budget summary",
  description:
    "Summary of one plan: name, months, currency, open accounts with balances, and the current month's Ready to Assign, income, assigned and activity. Four requests; no full export.",
  input: object({ budget_id: budgetIdRead() }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const [{ plans, default_plan }, { accounts }, currency, month] = await Promise.all([
      api.listPlans(s.ynab, false),
      api.listAccounts(s.ynab, budgetId),
      s.currency(budgetId),
      api.getMonth(s.ynab, budgetId, "current"),
    ]);
    const plan = budgetId === "default" ? default_plan : plans.find((p) => p.id === budgetId);
    if (!plan && budgetId !== "last-used") throw new InputError(`No plan with id ${budgetId}. Call list_budgets.`);
    const digits = currency.decimal_digits;
    const open = accounts.filter((a) => !a.deleted && !a.closed);
    return {
      budget: plan ? planInfo(plan) : { id: budgetId, note: 'YNAB resolved "last-used"; call list_budgets for exact plan IDs.' },
      currency,
      current_month: formatMonthSummary(month, digits),
      open_accounts: open.map((a) => formatAccount(a, digits)),
      ...money("on_budget_balance", sumMilliunits(open.filter((a) => a.on_budget).map((a) => a.balance)), digits),
    };
  },
});

const SECTIONS = ["accounts", "categories", "payees", "months", "transactions", "scheduled_transactions"] as const;

export const getBudgetDetails = defineQuery({
  name: "get_budget_details",
  title: "Get budget details (full export or delta)",
  description:
    "YNAB's full plan export: accounts, categories, payees, months, transactions and scheduled transactions, each capped at `limit` rows. Pass last_knowledge_of_server to get only what changed since then (delta sync). Choose sections to keep the response small.",
  input: object({
    budget_id: budgetIdRead(),
    sections: string({ description: `Comma-separated sections to include: ${SECTIONS.join(", ")}. Default: accounts,categories,payees,months.` }).optional(),
    last_knowledge_of_server: lastKnowledge().optional(),
    limit: limit().optional(),
  }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const knowledge = serverKnowledge(input.last_knowledge_of_server);
    const rows = boundedInt(input.limit, "limit", 1, LIMITS.maxRows, LIMITS.defaultRows);
    const wanted = (input.sections ?? "accounts,categories,payees,months").split(",").map((x) => x.trim()).filter(Boolean);
    for (const section of wanted) {
      if (!(SECTIONS as readonly string[]).includes(section)) throw new InputError(`Unknown section "${section}". Use: ${SECTIONS.join(", ")}.`);
    }
    const [{ plan, server_knowledge }, settings] = await Promise.all([api.getPlan(s.ynab, budgetId, knowledge), s.currency(budgetId)]);
    const digits = settings.decimal_digits;
    const out: Record<string, unknown> = { budget: planInfo(plan), server_knowledge, delta: knowledge !== undefined };
    const capped = <T>(name: string, list: T[] | undefined, fmt: (x: T) => unknown) => {
      const p = page(list ?? [], rows, 0);
      out[name] = p.rows.map(fmt);
      out[`${name}_total`] = p.total;
      if (p.has_more) out[`${name}_truncated`] = true;
    };
    if (wanted.includes("accounts")) capped("accounts", plan.accounts, (a) => formatAccount(a, digits));
    if (wanted.includes("categories")) capped("categories", plan.categories, (c) => formatCategory(c, digits));
    if (wanted.includes("payees")) capped("payees", plan.payees, formatPayee);
    if (wanted.includes("months")) capped("months", plan.months, (m) => formatMonthSummary(m, digits));
    if (wanted.includes("transactions")) capped("transactions", plan.transactions, (t) => formatTransaction(t, digits));
    if (wanted.includes("scheduled_transactions")) capped("scheduled_transactions", plan.scheduled_transactions, (t) => formatScheduled(t, digits));
    return out;
  },
});

export const getBudgetSettings = defineQuery({
  name: "get_budget_settings",
  title: "Get budget settings",
  description: "The plan's date format and currency format, including decimal_digits, which decides how amounts are parsed (0 for JPY, 2 for USD, 3 for KWD).",
  input: object({ budget_id: budgetIdRead() }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const settings = await api.getSettings(s.ynab, budgetId);
    return { settings, currency: currencyFromSettings(settings) };
  },
});

export const planGroups: ToolGroup[] = [
  { key: "user", title: "YNAB user", description: "The connected YNAB user.", tools: [getUser] },
  {
    key: "budgets",
    title: "Budgets (plans)",
    description: "List plans and read their summary, full export (with delta sync) and settings.",
    tools: [listBudgets, getBudgetSummary, getBudgetDetails, getBudgetSettings],
  },
];
