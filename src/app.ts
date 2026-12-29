/**
 * Turns the tool specs into Executor operations and routers. The safety model lives in the specs
 * and `runWrite`; this file only adds Executor wiring:
 *
 * - queries for reads, mutations for writes;
 * - `approval: always()` on the specs marked `destructive` (deleting in YNAB) and on nothing else;
 * - services built from the invocation's YNAB account, fetch, cancellation signal, cache and SQLite;
 * - outputs made JSON-safe and errors sanitized before they leave the app.
 */
import { mutation, ProviderError, query, router, type MutationContext, type QueryContext } from "apps";
import { always } from "apps/operations/approval";
import { describeError, YnabApiError } from "./core/errors.ts";
import { ynab } from "./provider.ts";
import { readServices, writeServices, type ServiceOptions } from "./services.ts";
import { accountGroup } from "./tools/accounts.ts";
import { analyticsGroup } from "./tools/analytics.ts";
import { categoryGroup } from "./tools/categories.ts";
import type { MutationSpec, QuerySpec, ToolGroup, ToolSpec } from "./tools/define.ts";
import { monthGroup } from "./tools/months.ts";
import { payeeGroup } from "./tools/payees.ts";
import { planGroups } from "./tools/plans.ts";
import { reconciliationGroup } from "./tools/reconciliation.ts";
import { scheduledGroup } from "./tools/scheduled.ts";
import { transactionReadTools } from "./tools/transactions-read.ts";
import { transactionWriteTools } from "./tools/transactions-write.ts";
import { toAppsSchema } from "./tools/schemas.ts";
import { undoGroup } from "./tools/undo.ts";

export const requirements = { user: { accounts: { ynab } } };

type Query = QueryContext<typeof requirements>;
type Mutation = MutationContext<typeof requirements>;

export const toolGroups: ToolGroup[] = [
  ...planGroups,
  accountGroup,
  categoryGroup,
  payeeGroup,
  monthGroup,
  {
    key: "transactions",
    title: "Transactions",
    description: "List, search and read transactions; create (single, split, transfer, bulk), update (single, bulk) and delete them.",
    tools: [...transactionReadTools, ...transactionWriteTools],
  },
  scheduledGroup,
  reconciliationGroup,
  analyticsGroup,
  undoGroup,
];

export const allTools: ToolSpec[] = toolGroups.flatMap((group) => group.tools);

function serviceOptions(ctx: Query | Mutation): ServiceOptions {
  const account = ctx.user.accounts.ynab;
  return {
    fetch: (input, init) => ctx.fetch(input, init),
    headers: () => account.headers(),
    signal: ctx.signal,
    owner: String(account.id),
    cache: ctx.cache.forAccount(account),
  };
}

/** Results leave as plain JSON; errors leave sanitized, with a revoked token reported as such. */
async function boundary(work: () => Promise<unknown>): Promise<unknown> {
  try {
    const result = await work();
    return result === undefined ? null : JSON.parse(JSON.stringify(result));
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (error instanceof YnabApiError && error.status === 401) throw new ProviderError({ reason: "unauthorized", status: 401 });
    const safe = new Error(describeError(error));
    safe.name = error instanceof Error ? error.name : "Error";
    throw safe;
  }
}

function buildQuery(spec: QuerySpec<unknown>) {
  return query(
    { title: spec.title, description: spec.description, input: toAppsSchema(spec.input), annotations: { title: spec.title, readOnlyHint: true, openWorldHint: true } },
    async (ctx: Query, input: unknown) => boundary(() => spec.run(readServices(serviceOptions(ctx), ctx.sql), input)),
  );
}

function buildMutation(spec: MutationSpec<unknown>) {
  const options = {
    title: spec.title,
    description: spec.description,
    input: toAppsSchema(spec.input),
    annotations: {
      title: spec.title,
      readOnlyHint: false,
      destructiveHint: spec.destructive === true,
      idempotentHint: spec.idempotent === true,
      openWorldHint: spec.localOnly !== true,
    },
  };
  const run = async (ctx: Mutation, input: unknown) => boundary(() => spec.run(writeServices(serviceOptions(ctx), ctx.sql), input));
  // Deleting data in YNAB always waits for a person. Every other operation runs without approval.
  return spec.destructive ? mutation({ ...options, approval: always() }, run) : mutation(options, run);
}

export function buildOperation(spec: ToolSpec) {
  return spec.kind === "query" ? buildQuery(spec) : buildMutation(spec);
}

export const INSTRUCTIONS = `
Tools for one person's YNAB account. Amounts are currency units as exact decimal strings (such as "-12.34"; negative is an outflow), never milliunits, and must not have more decimals than the plan's currency. Every amount in a result comes as a decimal string plus *_milliunits.

Safety rules the tools enforce:
- Inputs are strict: an unknown or misspelt field is refused, never ignored, and booleans must be true or false, not strings.
- Writes take exact IDs only. Find IDs with list_budgets, list_accounts, list_categories, search_payees, list_transactions or search_transactions. Writes refuse budget_id "last-used" and "default"; use the exact plan UUID.
- Entity IDs are UUIDs. Only transaction IDs may also be YNAB's dated form <uuid>_YYYY-MM-DD, which a recurring schedule gives the transactions it posts: update_transaction, update_transactions, delete_transaction and clear_transactions accept it only for a transaction already posted. An upcoming occurrence (not yet posted) is refused; change it with the scheduled-transaction tools (list_scheduled_transactions, get_scheduled_transaction, update_scheduled_transaction, delete_scheduled_transaction). Undoing a delete recreates the transaction under a new plain ID.
- Nothing is looked up by name on a write. Transactions and scheduled transactions take payee_id or transfer_account_id, never a payee name. For a brand-new payee, call create_payee first and use its payee_id. When a name matches more than one entity, ask the user which one.
- Every routine write needs an explicit mode. Call it with mode: "preview", show the user the summary, then call it again with the same arguments, mode: "execute" and the preview_token. The token is single-use, expires in 10 minutes, and the write is refused if YNAB changed in between, including the balances, duplicate status and currency precision it was checked against.
- Writes are never retried. If a write reports an uncertain outcome or a rate limit, check current state (list_transactions, list_undo_history) before trying again; never blindly repeat it.
- Creating the same transaction twice within 15 minutes is refused unless allow_duplicate is true. Leave import_id out for manual entries.
- delete_transaction, delete_scheduled_transaction and undo_create_by_delete always ask the user to approve. Show the user what will be deleted first.
- Every write is journaled. To reverse one, call preview_undo with its undo_entry_id, then undo_operation (or undo_create_by_delete when it would delete) with the same budget_id and expected_fingerprint. An undo is refused if the data was changed since, including split lines, bank matches and transfer links.
- YNAB allows 200 requests per hour. Prefer one list call with filters over many single reads.
`;

export const tools = router<Query, Mutation>(
  Object.fromEntries(
    toolGroups.map((group) => [
      group.key,
      router<Query, Mutation>(Object.fromEntries(group.tools.map((spec) => [spec.name, buildOperation(spec)])), {
        title: group.title,
        description: group.description,
      }),
    ]),
  ),
  {
    title: "YNAB",
    description: "Read, analyze and safely change a YNAB budget: exact IDs, exact decimal money, previews, an undo journal, and approval for deletes.",
    instructions: INSTRUCTIONS,
  },
);
