/** Plan month and money movement tools (all read-only). */
import { boolean, object } from "apps";
import { readBudgetId, readMonth, serverKnowledge } from "../core/validate.ts";
import * as api from "../ynab/api.ts";
import { formatMoneyMovement, formatMonthDetail, formatMonthSummary } from "../ynab/format.ts";
import { defineQuery, type ToolGroup } from "./define.ts";
import { budgetIdRead, lastKnowledge, month } from "./schemas.ts";

export const listMonths = defineQuery({
  name: "list_months",
  title: "List plan months",
  description: "Every plan month with income, assigned, activity, Ready to Assign (to_be_budgeted) and age of money. Supports delta sync.",
  input: object({ budget_id: budgetIdRead(), last_knowledge_of_server: lastKnowledge().optional() }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const knowledge = serverKnowledge(input.last_knowledge_of_server);
    const [{ months, server_knowledge }, currency] = await Promise.all([api.listMonths(s.ynab, budgetId, knowledge), s.currency(budgetId)]);
    return {
      months: months.filter((m) => knowledge !== undefined || !m.deleted).map((m) => formatMonthSummary(m, currency.decimal_digits)),
      server_knowledge,
    };
  },
});

export const getMonth = defineQuery({
  name: "get_month",
  title: "Get plan month",
  description: 'One month\'s totals and every category\'s assigned, activity and available amounts for that month ("current" allowed).',
  input: object({ budget_id: budgetIdRead(), month: month('Plan month, or "current".'), include_hidden: boolean({ description: "Include hidden categories." }).optional() }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const monthValue = readMonth(input.month);
    const [detail, currency] = await Promise.all([api.getMonth(s.ynab, budgetId, monthValue), s.currency(budgetId)]);
    return { month: formatMonthDetail(detail, currency.decimal_digits, input.include_hidden === true) };
  },
});

export const listMoneyMovements = defineQuery({
  name: "list_money_movements",
  title: "List money movements",
  description: "Assignments moved between categories (YNAB's money movement history), for all months or one month.",
  input: object({ budget_id: budgetIdRead(), month: month('Plan month, or "current". Omit for all months.').optional() }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const monthValue = input.month === undefined ? undefined : readMonth(input.month);
    const [{ money_movements, server_knowledge }, currency] = await Promise.all([api.listMoneyMovements(s.ynab, budgetId, monthValue), s.currency(budgetId)]);
    return { money_movements: money_movements.map((m) => formatMoneyMovement(m, currency.decimal_digits)), server_knowledge };
  },
});

export const listMoneyMovementGroups = defineQuery({
  name: "list_money_movement_groups",
  title: "List money movement groups",
  description: "Groups of money movements made together, for all months or one month.",
  input: object({ budget_id: budgetIdRead(), month: month('Plan month, or "current". Omit for all months.').optional() }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const monthValue = input.month === undefined ? undefined : readMonth(input.month);
    return api.listMoneyMovementGroups(s.ynab, budgetId, monthValue);
  },
});

export const monthGroup: ToolGroup = {
  key: "months",
  title: "Months and money movements",
  description: "Plan months (Ready to Assign, income, assigned, activity) and money movement history.",
  tools: [listMonths, getMonth, listMoneyMovements, listMoneyMovementGroups],
};
