/** The parts of YNAB API v1 (spec 1.95) entities this app reads. Amounts are milliunits. */

export interface CurrencyFormat {
  iso_code: string;
  example_format?: string;
  decimal_digits: number;
  decimal_separator?: string;
  symbol_first?: boolean;
  group_separator?: string;
  currency_symbol?: string;
  display_symbol?: boolean;
}

export interface PlanSummary {
  id: string;
  name: string;
  last_modified_on?: string;
  first_month?: string;
  last_month?: string;
  date_format?: { format: string } | null;
  currency_format?: CurrencyFormat | null;
  accounts?: Account[];
}

export interface PlanSettings {
  date_format: { format: string } | null;
  currency_format: CurrencyFormat | null;
}

export type AccountType =
  | "checking"
  | "savings"
  | "cash"
  | "creditCard"
  | "lineOfCredit"
  | "otherAsset"
  | "otherLiability"
  | "mortgage"
  | "autoLoan"
  | "studentLoan"
  | "personalLoan"
  | "medicalDebt"
  | "otherDebt";

export interface Account {
  id: string;
  name: string;
  type: AccountType;
  on_budget: boolean;
  closed: boolean;
  note?: string | null;
  balance: number;
  cleared_balance: number;
  uncleared_balance: number;
  transfer_payee_id: string | null;
  direct_import_linked?: boolean;
  direct_import_in_error?: boolean;
  last_reconciled_at?: string | null;
  deleted: boolean;
}

export interface CategoryGroup {
  id: string;
  name: string;
  hidden: boolean;
  internal?: boolean;
  deleted: boolean;
}

export interface Category {
  id: string;
  category_group_id: string;
  category_group_name?: string;
  name: string;
  hidden: boolean;
  internal?: boolean;
  note?: string | null;
  budgeted: number;
  activity: number;
  balance: number;
  goal_type?: string | null;
  goal_needs_whole_amount?: boolean | null;
  goal_day?: number | null;
  goal_cadence?: number | null;
  goal_cadence_frequency?: number | null;
  goal_creation_month?: string | null;
  goal_target?: number | null;
  goal_target_date?: string | null;
  goal_percentage_complete?: number | null;
  goal_months_to_budget?: number | null;
  goal_under_funded?: number | null;
  goal_overall_funded?: number | null;
  goal_overall_left?: number | null;
  goal_snoozed_at?: string | null;
  deleted: boolean;
}

export interface CategoryGroupWithCategories extends CategoryGroup {
  categories: Category[];
}

export interface Payee {
  id: string;
  name: string;
  transfer_account_id?: string | null;
  deleted: boolean;
  hidden?: boolean;
  categorization?: "history" | "fixed" | "none";
  default_category_id?: string | null;
}

export interface PayeeLocation {
  id: string;
  payee_id: string;
  latitude: string;
  longitude: string;
  deleted: boolean;
}

export interface MonthSummary {
  month: string;
  note?: string | null;
  income: number;
  budgeted: number;
  activity: number;
  to_be_budgeted: number;
  age_of_money?: number | null;
  deleted: boolean;
}

export interface MonthDetail extends MonthSummary {
  categories: Category[];
}

export type ClearedStatus = "cleared" | "uncleared" | "reconciled";

export interface SubTransaction {
  id: string;
  transaction_id: string;
  amount: number;
  memo?: string | null;
  payee_id?: string | null;
  payee_name?: string | null;
  category_id?: string | null;
  category_name?: string | null;
  transfer_account_id?: string | null;
  transfer_transaction_id?: string | null;
  deleted: boolean;
}

export interface Transaction {
  id: string;
  date: string;
  amount: number;
  memo?: string | null;
  cleared: ClearedStatus;
  approved: boolean;
  flag_color?: string | null;
  flag_name?: string | null;
  account_id: string;
  account_name?: string;
  payee_id?: string | null;
  payee_name?: string | null;
  category_id?: string | null;
  category_name?: string | null;
  transfer_account_id?: string | null;
  transfer_transaction_id?: string | null;
  matched_transaction_id?: string | null;
  import_id?: string | null;
  import_payee_name?: string | null;
  import_payee_name_original?: string | null;
  debt_transaction_type?: string | null;
  deleted: boolean;
  subtransactions?: SubTransaction[];
  /** Present on hybrid (category/payee) transaction lists. */
  type?: "transaction" | "subtransaction";
  parent_transaction_id?: string | null;
}

export interface ScheduledSubTransaction {
  id: string;
  scheduled_transaction_id: string;
  amount: number;
  memo?: string | null;
  payee_id?: string | null;
  payee_name?: string | null;
  category_id?: string | null;
  category_name?: string | null;
  transfer_account_id?: string | null;
  deleted: boolean;
}

export interface ScheduledTransaction {
  id: string;
  date_first: string;
  date_next: string;
  frequency: string;
  amount: number;
  memo?: string | null;
  flag_color?: string | null;
  flag_name?: string | null;
  account_id: string;
  account_name?: string;
  payee_id?: string | null;
  payee_name?: string | null;
  category_id?: string | null;
  category_name?: string | null;
  transfer_account_id?: string | null;
  deleted: boolean;
  subtransactions?: ScheduledSubTransaction[];
}

export interface MoneyMovement {
  id: string;
  month?: string | null;
  moved_at?: string | null;
  note?: string | null;
  money_movement_group_id?: string | null;
  performed_by_user_id?: string | null;
  from_category_id?: string | null;
  to_category_id?: string | null;
  amount: number;
}

export interface MoneyMovementGroup {
  id: string;
  group_created_at: string;
  month: string;
  note?: string | null;
  performed_by_user_id?: string | null;
}

/** Body of a new or updated transaction, as sent to YNAB. */
export interface SaveTransactionBody {
  id?: string;
  account_id?: string;
  date?: string;
  amount?: number;
  payee_id?: string | null;
  payee_name?: string | null;
  category_id?: string | null;
  memo?: string | null;
  cleared?: ClearedStatus;
  approved?: boolean;
  flag_color?: string | null;
  import_id?: string;
  subtransactions?: SaveSubTransactionBody[];
}

export interface SaveSubTransactionBody {
  amount: number;
  payee_id?: string | null;
  payee_name?: string | null;
  category_id?: string | null;
  memo?: string | null;
}

/** Body of a scheduled transaction, as sent to YNAB (PUT replaces the whole record). */
export interface SaveScheduledTransactionBody {
  account_id: string;
  date: string;
  amount?: number;
  payee_id?: string | null;
  payee_name?: string | null;
  category_id?: string | null;
  memo?: string | null;
  flag_color?: string | null;
  frequency?: string;
}
