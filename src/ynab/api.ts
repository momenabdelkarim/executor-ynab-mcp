/** Typed wrappers over every YNAB v1 endpoint this app uses (paths per spec 1.95: /plans/...). */
import { ynabPath, type YnabClient } from "./client.ts";
import type {
  Account,
  Category,
  CategoryGroup,
  CategoryGroupWithCategories,
  MonthDetail,
  MonthSummary,
  MoneyMovement,
  MoneyMovementGroup,
  Payee,
  PayeeLocation,
  PlanSettings,
  PlanSummary,
  SaveScheduledTransactionBody,
  SaveTransactionBody,
  ScheduledTransaction,
  Transaction,
} from "./types.ts";

type Data<T> = { data: T };

export async function getUser(c: YnabClient): Promise<{ id: string }> {
  return (await c.get<Data<{ user: { id: string } }>>("/user")).data.user;
}

export async function listPlans(c: YnabClient, includeAccounts: boolean): Promise<{ plans: PlanSummary[]; default_plan: PlanSummary | null }> {
  const r = await c.get<Data<{ plans: PlanSummary[]; default_plan?: PlanSummary | null }>>("/plans", includeAccounts ? { include_accounts: true } : undefined);
  return { plans: r.data.plans, default_plan: r.data.default_plan ?? null };
}

export interface PlanExport extends PlanSummary {
  accounts?: Account[];
  payees?: Payee[];
  payee_locations?: PayeeLocation[];
  category_groups?: CategoryGroup[];
  categories?: Category[];
  months?: MonthDetail[];
  transactions?: Transaction[];
  subtransactions?: unknown[];
  scheduled_transactions?: ScheduledTransaction[];
  scheduled_subtransactions?: unknown[];
}

export async function getPlan(c: YnabClient, budgetId: string, lastKnowledge?: number): Promise<{ plan: PlanExport; server_knowledge: number }> {
  return (await c.get<Data<{ plan: PlanExport; server_knowledge: number }>>(ynabPath`/plans/${budgetId}`, { last_knowledge_of_server: lastKnowledge })).data;
}

export async function getSettings(c: YnabClient, budgetId: string): Promise<PlanSettings> {
  return (await c.get<Data<{ settings: PlanSettings }>>(ynabPath`/plans/${budgetId}/settings`)).data.settings;
}

export async function listAccounts(c: YnabClient, budgetId: string, lastKnowledge?: number): Promise<{ accounts: Account[]; server_knowledge: number }> {
  return (await c.get<Data<{ accounts: Account[]; server_knowledge: number }>>(ynabPath`/plans/${budgetId}/accounts`, { last_knowledge_of_server: lastKnowledge })).data;
}

export async function getAccount(c: YnabClient, budgetId: string, accountId: string): Promise<Account> {
  return (await c.get<Data<{ account: Account }>>(ynabPath`/plans/${budgetId}/accounts/${accountId}`)).data.account;
}

export async function createAccount(c: YnabClient, budgetId: string, account: { name: string; type: string; balance: number }): Promise<Account> {
  return (await c.post<Data<{ account: Account }>>(ynabPath`/plans/${budgetId}/accounts`, { account })).data.account;
}

export async function listCategories(c: YnabClient, budgetId: string, lastKnowledge?: number): Promise<{ category_groups: CategoryGroupWithCategories[]; server_knowledge: number }> {
  return (await c.get<Data<{ category_groups: CategoryGroupWithCategories[]; server_knowledge: number }>>(ynabPath`/plans/${budgetId}/categories`, { last_knowledge_of_server: lastKnowledge })).data;
}

export async function getCategory(c: YnabClient, budgetId: string, categoryId: string): Promise<Category> {
  return (await c.get<Data<{ category: Category }>>(ynabPath`/plans/${budgetId}/categories/${categoryId}`)).data.category;
}

export async function getMonthCategory(c: YnabClient, budgetId: string, month: string, categoryId: string): Promise<Category> {
  return (await c.get<Data<{ category: Category }>>(ynabPath`/plans/${budgetId}/months/${month}/categories/${categoryId}`)).data.category;
}

export async function patchMonthCategory(c: YnabClient, budgetId: string, month: string, categoryId: string, budgeted: number): Promise<Category> {
  return (await c.patch<Data<{ category: Category }>>(ynabPath`/plans/${budgetId}/months/${month}/categories/${categoryId}`, { category: { budgeted } })).data.category;
}

export interface SaveCategoryBody {
  name?: string | null;
  note?: string | null;
  category_group_id?: string;
  goal_target?: number | null;
  goal_target_date?: string | null;
  goal_needs_whole_amount?: boolean | null;
  goal_frequency?: string;
}

export async function createCategory(c: YnabClient, budgetId: string, category: SaveCategoryBody): Promise<Category> {
  return (await c.post<Data<{ category: Category }>>(ynabPath`/plans/${budgetId}/categories`, { category })).data.category;
}

export async function patchCategory(c: YnabClient, budgetId: string, categoryId: string, category: SaveCategoryBody): Promise<Category> {
  return (await c.patch<Data<{ category: Category }>>(ynabPath`/plans/${budgetId}/categories/${categoryId}`, { category })).data.category;
}

export async function createCategoryGroup(c: YnabClient, budgetId: string, name: string): Promise<CategoryGroup> {
  return (await c.post<Data<{ category_group: CategoryGroup }>>(ynabPath`/plans/${budgetId}/category_groups`, { category_group: { name } })).data.category_group;
}

export async function patchCategoryGroup(c: YnabClient, budgetId: string, groupId: string, name: string): Promise<CategoryGroup> {
  return (await c.patch<Data<{ category_group: CategoryGroup }>>(ynabPath`/plans/${budgetId}/category_groups/${groupId}`, { category_group: { name } })).data.category_group;
}

export async function listPayees(c: YnabClient, budgetId: string, lastKnowledge?: number): Promise<{ payees: Payee[]; server_knowledge: number }> {
  return (await c.get<Data<{ payees: Payee[]; server_knowledge: number }>>(ynabPath`/plans/${budgetId}/payees`, { last_knowledge_of_server: lastKnowledge })).data;
}

export async function getPayee(c: YnabClient, budgetId: string, payeeId: string): Promise<Payee> {
  return (await c.get<Data<{ payee: Payee }>>(ynabPath`/plans/${budgetId}/payees/${payeeId}`)).data.payee;
}

export async function createPayee(c: YnabClient, budgetId: string, name: string): Promise<Payee> {
  return (await c.post<Data<{ payee: Payee }>>(ynabPath`/plans/${budgetId}/payees`, { payee: { name } })).data.payee;
}

export interface SavePayeeBody {
  name?: string;
  hidden?: boolean;
  categorization?: string;
  default_category_id?: string | null;
}

export async function patchPayee(c: YnabClient, budgetId: string, payeeId: string, payee: SavePayeeBody): Promise<Payee> {
  return (await c.patch<Data<{ payee: Payee }>>(ynabPath`/plans/${budgetId}/payees/${payeeId}`, { payee })).data.payee;
}

export async function listPayeeLocations(c: YnabClient, budgetId: string, payeeId?: string): Promise<PayeeLocation[]> {
  const path = payeeId ? ynabPath`/plans/${budgetId}/payees/${payeeId}/payee_locations` : ynabPath`/plans/${budgetId}/payee_locations`;
  return (await c.get<Data<{ payee_locations: PayeeLocation[] }>>(path)).data.payee_locations;
}

export async function getPayeeLocation(c: YnabClient, budgetId: string, locationId: string): Promise<PayeeLocation> {
  return (await c.get<Data<{ payee_location: PayeeLocation }>>(ynabPath`/plans/${budgetId}/payee_locations/${locationId}`)).data.payee_location;
}

export async function listMonths(c: YnabClient, budgetId: string, lastKnowledge?: number): Promise<{ months: MonthSummary[]; server_knowledge: number }> {
  return (await c.get<Data<{ months: MonthSummary[]; server_knowledge: number }>>(ynabPath`/plans/${budgetId}/months`, { last_knowledge_of_server: lastKnowledge })).data;
}

export async function getMonth(c: YnabClient, budgetId: string, month: string): Promise<MonthDetail> {
  return (await c.get<Data<{ month: MonthDetail }>>(ynabPath`/plans/${budgetId}/months/${month}`)).data.month;
}

export async function listMoneyMovements(c: YnabClient, budgetId: string, month?: string): Promise<{ money_movements: MoneyMovement[]; server_knowledge: number }> {
  const path = month ? ynabPath`/plans/${budgetId}/months/${month}/money_movements` : ynabPath`/plans/${budgetId}/money_movements`;
  return (await c.get<Data<{ money_movements: MoneyMovement[]; server_knowledge: number }>>(path)).data;
}

export async function listMoneyMovementGroups(c: YnabClient, budgetId: string, month?: string): Promise<{ money_movement_groups: MoneyMovementGroup[]; server_knowledge: number }> {
  const path = month ? ynabPath`/plans/${budgetId}/months/${month}/money_movement_groups` : ynabPath`/plans/${budgetId}/money_movement_groups`;
  return (await c.get<Data<{ money_movement_groups: MoneyMovementGroup[]; server_knowledge: number }>>(path)).data;
}

export type TransactionScope =
  | { kind: "plan" }
  | { kind: "account"; id: string }
  | { kind: "category"; id: string }
  | { kind: "payee"; id: string }
  | { kind: "month"; month: string };

export interface TransactionQuery {
  since_date?: string;
  until_date?: string;
  type?: "unapproved" | "uncategorized";
  last_knowledge_of_server?: number;
}

export async function listTransactions(c: YnabClient, budgetId: string, scope: TransactionScope, query: TransactionQuery = {}): Promise<{ transactions: Transaction[]; server_knowledge: number | null }> {
  let path: string;
  switch (scope.kind) {
    case "plan":
      path = ynabPath`/plans/${budgetId}/transactions`;
      break;
    case "account":
      path = ynabPath`/plans/${budgetId}/accounts/${scope.id}/transactions`;
      break;
    case "category":
      path = ynabPath`/plans/${budgetId}/categories/${scope.id}/transactions`;
      break;
    case "payee":
      path = ynabPath`/plans/${budgetId}/payees/${scope.id}/transactions`;
      break;
    case "month":
      path = ynabPath`/plans/${budgetId}/months/${scope.month}/transactions`;
      break;
  }
  const r = await c.get<Data<{ transactions: Transaction[]; server_knowledge?: number }>>(path, { ...query });
  return { transactions: r.data.transactions, server_knowledge: r.data.server_knowledge ?? null };
}

export async function getTransaction(c: YnabClient, budgetId: string, transactionId: string): Promise<Transaction> {
  return (await c.get<Data<{ transaction: Transaction }>>(ynabPath`/plans/${budgetId}/transactions/${transactionId}`)).data.transaction;
}

export interface SaveTransactionsResult {
  transaction_ids: string[];
  transaction?: Transaction;
  transactions?: Transaction[];
  duplicate_import_ids?: string[];
  server_knowledge: number;
}

export async function createTransactions(c: YnabClient, budgetId: string, transactions: SaveTransactionBody[]): Promise<SaveTransactionsResult> {
  return (await c.post<Data<SaveTransactionsResult>>(ynabPath`/plans/${budgetId}/transactions`, { transactions })).data;
}

export async function patchTransactions(c: YnabClient, budgetId: string, transactions: SaveTransactionBody[]): Promise<SaveTransactionsResult> {
  return (await c.patch<Data<SaveTransactionsResult>>(ynabPath`/plans/${budgetId}/transactions`, { transactions })).data;
}

export async function deleteTransaction(c: YnabClient, budgetId: string, transactionId: string): Promise<Transaction> {
  return (await c.delete<Data<{ transaction: Transaction }>>(ynabPath`/plans/${budgetId}/transactions/${transactionId}`)).data.transaction;
}

export async function listScheduled(c: YnabClient, budgetId: string, lastKnowledge?: number): Promise<{ scheduled_transactions: ScheduledTransaction[]; server_knowledge: number }> {
  return (await c.get<Data<{ scheduled_transactions: ScheduledTransaction[]; server_knowledge: number }>>(ynabPath`/plans/${budgetId}/scheduled_transactions`, { last_knowledge_of_server: lastKnowledge })).data;
}

export async function getScheduled(c: YnabClient, budgetId: string, id: string): Promise<ScheduledTransaction> {
  return (await c.get<Data<{ scheduled_transaction: ScheduledTransaction }>>(ynabPath`/plans/${budgetId}/scheduled_transactions/${id}`)).data.scheduled_transaction;
}

export async function createScheduled(c: YnabClient, budgetId: string, body: SaveScheduledTransactionBody): Promise<ScheduledTransaction> {
  return (await c.post<Data<{ scheduled_transaction: ScheduledTransaction }>>(ynabPath`/plans/${budgetId}/scheduled_transactions`, { scheduled_transaction: body })).data.scheduled_transaction;
}

export async function putScheduled(c: YnabClient, budgetId: string, id: string, body: SaveScheduledTransactionBody): Promise<ScheduledTransaction> {
  return (await c.put<Data<{ scheduled_transaction: ScheduledTransaction }>>(ynabPath`/plans/${budgetId}/scheduled_transactions/${id}`, { scheduled_transaction: body })).data.scheduled_transaction;
}

export async function deleteScheduled(c: YnabClient, budgetId: string, id: string): Promise<ScheduledTransaction> {
  return (await c.delete<Data<{ scheduled_transaction: ScheduledTransaction }>>(ynabPath`/plans/${budgetId}/scheduled_transactions/${id}`)).data.scheduled_transaction;
}
