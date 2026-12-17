/** Account tools. */
import { boolean, object } from "apps";
import { InputError } from "../core/errors.ts";
import { toMilliunits } from "../core/money.ts";
import { ACCOUNT_TYPES, boundedText, exactId, oneOf, readBudgetId, serverKnowledge, writeBudgetId } from "../core/validate.ts";
import * as api from "../ynab/api.ts";
import { ynabPath } from "../ynab/client.ts";
import { describeAmount, formatAccount } from "../ynab/format.ts";
import type { Account } from "../ynab/types.ts";
import { defineMutation, defineQuery, type ToolGroup } from "./define.ts";
import { amount, budgetIdRead, budgetIdWrite, enumOf, id, lastKnowledge, previewFields, text } from "./schemas.ts";
import { runWrite } from "./write.ts";

export const listAccounts = defineQuery({
  name: "list_accounts",
  title: "List accounts",
  description: "Accounts with exact IDs and balances (cleared, uncleared, total). Closed and deleted accounts are hidden unless include_closed. Supports delta sync.",
  input: object({
    budget_id: budgetIdRead(),
    include_closed: boolean({ description: "Include closed accounts." }).optional(),
    last_knowledge_of_server: lastKnowledge().optional(),
  }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const knowledge = serverKnowledge(input.last_knowledge_of_server);
    const [{ accounts, server_knowledge }, currency] = await Promise.all([api.listAccounts(s.ynab, budgetId, knowledge), s.currency(budgetId)]);
    const visible = knowledge !== undefined ? accounts : accounts.filter((a) => !a.deleted && (input.include_closed || !a.closed));
    return { accounts: visible.map((a) => formatAccount(a, currency.decimal_digits)), server_knowledge, currency: currency.iso_code };
  },
});

export const getAccount = defineQuery({
  name: "get_account",
  title: "Get account",
  description: "One account by exact ID.",
  input: object({ budget_id: budgetIdRead(), account_id: id("Exact account UUID.") }),
  run: async (s, input) => {
    const budgetId = readBudgetId(input.budget_id);
    const accountId = exactId("account", input.account_id);
    const [account, currency] = await Promise.all([api.getAccount(s.ynab, budgetId, accountId), s.currency(budgetId)]);
    return { account: formatAccount(account, currency.decimal_digits) };
  },
});

export const createAccount = defineMutation({
  name: "create_account",
  title: "Create account",
  description:
    "Create an unlinked account with an opening balance. YNAB's API cannot delete accounts, so this is journaled for audit only (close it in YNAB to reverse). Supports dry_run/preview_token.",
  input: object({
    budget_id: budgetIdWrite(),
    name: text(200, "Account name."),
    type: enumOf(ACCOUNT_TYPES, "Account type."),
    balance: amount("Opening balance (negative for a credit card or liability balance)."),
    ...previewFields,
  }),
  run: async (s, input) => {
    const budgetId = writeBudgetId(input.budget_id);
    const name = boundedText(input.name, "name", 200);
    if (!name || !name.trim()) throw new InputError("name must not be blank.");
    const type = oneOf(ACCOUNT_TYPES, input.type, "type");
    const currency = await s.currency(budgetId);
    const balance = toMilliunits(input.balance, currency.decimal_digits, { field: "balance" });
    const body = { name, type, balance };
    return runWrite(s, input, {
      tool: "create_account",
      budget_id: budgetId,
      summary: `Create ${type} account "${name}" with opening balance ${describeAmount(balance, currency.decimal_digits, currency.iso_code)}.`,
      requests: [{ method: "POST", path: ynabPath`/plans/${budgetId}/accounts`, body: { account: body } }],
      finish: ([response]) => {
        const account = (response as { data: { account: Account } }).data.account;
        return { account: formatAccount(account, currency.decimal_digits) };
      },
      verify: (result) => {
        const account = result.account as { name: string; balance_milliunits: number };
        const issues: string[] = [];
        if (account.name !== name) issues.push(`name is "${account.name}", expected "${name}"`);
        if (account.balance_milliunits !== balance) issues.push(`balance is ${account.balance_milliunits}, expected ${balance} milliunits`);
        return issues;
      },
      journal: (result) => ({
        budget_id: budgetId,
        tool: "create_account",
        summary: `Created account "${name}" (${type}).`,
        undo: null,
        after: result.account,
        note: "YNAB's API cannot delete or close accounts; close it in YNAB if needed.",
      }),
    });
  },
});

export const accountGroup: ToolGroup = {
  key: "accounts",
  title: "Accounts",
  description: "Read accounts and create unlinked accounts.",
  tools: [listAccounts, getAccount, createAccount],
};
