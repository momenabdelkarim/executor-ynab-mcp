# YNAB for Executor

A personal YNAB toolset for [Executor](https://executor.sh), written as a native TypeScript Executor app (`defineApp`, `apps@0.0.1-beta.155`). It reads and changes one person's YNAB budget through Executor's MCP endpoint, with guardrails built for money:

- **Exact IDs only on writes.** No write looks anything up by name, and every write refuses the `"last-used"` and `"default"` plan aliases. Read-only `search_*` tools help find the exact IDs.
- **Exact decimal money.** Amounts are decimal strings such as `"-12.34"`. They are converted to YNAB milliunits by string and BigInt decimal shifting, with no floating point, using the plan's own `currency_format.decimal_digits` (0 for JPY, 2 for USD, 3 for KWD). Extra decimals are refused, never rounded. NaN, Infinity, unsafe integers and amounts over a per-item or per-batch cap are refused. Results return every amount as a decimal string plus `*_milliunits`.
- **Preview, then write.** Every routine write accepts `dry_run: true`. A dry run computes the exact request from fresh YNAB state and returns a single-use `preview_token` (10 minutes, stored hashed). Running the tool again with that token sends the write only if fresh state still yields the identical fingerprinted request.
- **Undo journal in app SQLite.** Every write records before/after snapshots and a reversal plan in the app's own Executor SQLite database. The journal keeps the newest 200 entries per account and caps each entry at 256 KiB. An undo first re-reads YNAB and refuses if anything changed since the original write.
- **Approval only where data is destroyed.** `delete_transaction`, `delete_scheduled_transaction` and `undo_create_by_delete` use `approval: always()`. Every read and routine write runs without a prompt.
- **No retries on writes, rate-limit aware.** Writes are sent once. A 429, a 5xx or a network failure is reported, never retried, and a transport failure is flagged as an uncertain outcome. Reads retry once on 502/503/504. One call is capped at 40 YNAB requests to protect YNAB's limit of 200 requests per hour.
- **Duplicate protection.** An identical create within 15 minutes is refused unless `allow_duplicate: true`. `import_id` is never generated: leave it out for manual entries so YNAB can match the later bank import. When one is given, it is validated (at most 36 characters).
- **Locked-down HTTP.** Requests go only to `https://api.ynab.com/v1`, with URL-encoded path segments, `redirect: "manual"`, bounded response sizes, sanitized error messages, and `last_knowledge_of_server` delta reads where YNAB supports them.
- **Nothing local.** No telemetry, no local files, and no credential scraping. The YNAB token lives in Executor's credential store, and the app only ever sees an opaque handle that Executor swaps for the token on requests to `api.ynab.com`.

## Tools (59)

⚠️ marks the tools that always ask a person to approve.

| Group | Tools |
| --- | --- |
| YNAB user (1) | `get_user` |
| Budgets (plans) (4) | `list_budgets`, `get_budget_summary`, `get_budget_details`, `get_budget_settings` |
| Accounts (3) | `list_accounts`, `get_account`, `create_account` |
| Categories (10) | `list_categories`, `get_category`, `get_month_category`, `search_categories`, `update_month_category`, `move_category_budget`, `create_category`, `update_category`, `create_category_group`, `update_category_group` |
| Payees (7) | `list_payees`, `get_payee`, `search_payees`, `create_payee`, `update_payee`, `list_payee_locations`, `get_payee_location` |
| Months and money movements (4) | `list_months`, `get_month`, `list_money_movements`, `list_money_movement_groups` |
| Transactions (8) | `list_transactions`, `search_transactions`, `get_transaction`, `create_transaction`, `create_transactions`, `update_transaction`, `update_transactions`, `delete_transaction` ⚠️ |
| Scheduled transactions (5) | `list_scheduled_transactions`, `get_scheduled_transaction`, `create_scheduled_transaction`, `update_scheduled_transaction`, `delete_scheduled_transaction` ⚠️ |
| Reconciliation (4) | `get_reconciliation_status`, `list_uncleared_transactions`, `get_reconciliation_discrepancy`, `clear_transactions` |
| Analytics (8) | `spending_by_category`, `spending_by_payee`, `income_vs_expense`, `net_worth`, `category_pacing`, `budget_health`, `cash_flow_forecast`, `detect_recurring_charges` |
| Undo journal (5) | `list_undo_history`, `get_undo_entry`, `preview_undo`, `undo_operation`, `undo_create_by_delete` ⚠️ |

What the main tools do:

- **Transactions.** `list_transactions` filters by account, category, payee or month; by `since_date`/`until_date`, type (unapproved or uncategorized), amount range, direction, cleared, approved, flag and memo; with sorting, paging and row caps. Writes cover single transactions, splits (the lines must sum exactly to the amount), transfers (`transfer_account_id`), and batches of up to 25 creates or updates (approve, clear, categorize, flag, memo). Changes that YNAB silently ignores on split parents are refused.
- **Money moves.** `move_category_budget` moves money between categories. It reads both categories and refuses to overspend the source unless `allow_overspend` is set. If its second write fails, it reverses the first.
- **Reconciliation.** These tools compare an account against a statement balance and find which uncleared transactions (single ones, or sets of up to 3) explain a difference. `clear_transactions` then clears a checked batch, with an optional `expected_total`. They never mark transactions reconciled; finish that with YNAB's Reconcile button.
- **Analytics.** All reports use exact integer math and count split transactions line by line. Transfers between budget accounts, tracking accounts and starting balances are kept out of spending. `cash_flow_forecast` expands recurring scheduled transactions over a horizon and reports the lowest projected balance.
- **Undo.** Call `preview_undo` first, then `undo_operation` (restores values or recreates deleted items) or `undo_create_by_delete` (deletes what a create made, with approval), passing `expected_fingerprint`.

## Morning setup (Executor Cloud, organization `momen-abdelkarim`)

1. **Install the Executor CLI and sign in for app management.** This was written against CLI `2.0.0-beta.79`.

   ```bash
   npm i -g executor@beta
   executor apps login            # choose the momen-abdelkarim organization when asked
   executor apps framework        # must print 0.0.1-beta.155, the version pinned in package.json
   ```

   If `executor apps framework` prints a different version, pin that version instead (`npm install --save-exact apps@<version>`), then run `npm run check`.

2. **Deploy.** `./deploy.sh` runs the typecheck and tests, checks the framework version, stages a clean snapshot (`index.ts`, `src/`, `migrations/`, and a `package.json` with runtime dependencies only), creates the app, and deploys it. The same steps by hand:

   ```bash
   npm ci && npm run check
   STAGE="$(mktemp -d)" && cp -R index.ts src migrations package.json README.md LICENSE "$STAGE"/
   APP_ID="$(executor apps create --organization momen-abdelkarim --name "YNAB" --files "$STAGE" \
     | node -pe 'JSON.parse(require("fs").readFileSync(0, "utf8")).id')"
   executor apps deploy --organization momen-abdelkarim --app "$APP_ID" --files "$STAGE" --message "Initial deploy"
   ```

   To redeploy later, run `EXECUTOR_APP_ID=app_... ./deploy.sh`. The deploy applies `migrations/` to the app's SQLite database before it activates the new version.

3. **Create a YNAB personal access token.** Open <https://app.ynab.com/settings/developer>, go to **Personal Access Tokens** and choose **New Token**. Copy the token: YNAB shows it only once. It grants full access to your YNAB account, so do not paste it into a chat or a file.

4. **Connect YNAB in Executor.** In <https://app.executor.sh>, open the **YNAB** app, then its **Accounts** tab. Connect **YNAB → Personal access token** and paste the token. The health check calls `GET https://api.ynab.com/v1/user` and shows the account as *YNAB user xxxxxxxx*.

5. **Point your MCP client at the browser approval mode:**

   ```
   https://mcp.executor.sh/mcp?elicitation_mode=browser
   ```

   This matters. In the default `automatic` mode, Executor accepts approval requests without asking you, so the delete approvals would never reach you. In `browser` mode, a delete returns an `approvalUrl`: you approve it in the browser, and the agent resumes. The mode is saved in the OAuth grant when you connect. Hosted personal access tokens read it from the query string on every request.

6. **First calls.** Run `list_budgets` and copy the exact plan UUID. Then try `get_budget_summary`, and a write as a dry run: `create_transaction` with `dry_run: true`, then the same call with `preview_token`. Afterwards, `list_undo_history` shows the write.

## Safety model in detail

| Concern | What the app does |
| --- | --- |
| Wrong plan | Writes require the exact plan UUID; `last-used` and `default` are refused. |
| Wrong entity | Writes take UUIDs only. Names in ID fields are refused with a hint to use `search_*`/`list_*`. Unknown fields in batch items are refused. |
| Money precision | Decimal-string parsing and BigInt shifting by the plan's `decimal_digits`. No rounding, a per-item cap of 10^(9−digits) units, and a batch cap of 5× that. |
| Stale preview | The fingerprint covers the tool, account, plan, exact request bodies and the YNAB state they were computed from. The token is spent the moment it is presented, even if it then fails. |
| Double writes | Writes are never retried. Receipts keep an outcome as `uncertain` after a 5xx or network failure, which blocks blind repeats. |
| Partial multi-step writes | A money move reverses its first step if the second fails. If that reversal also fails, the remaining state is journaled. |
| Undo overwriting newer edits | Each undo checks the current values against the values the original write left. Any difference refuses the undo. |
| Concurrent undo | An entry moves `recorded → undoing` in one SQLite transaction (checked with `rowsWritten`). A failure in transit marks it `undo_uncertain`, and it is never sent again automatically. |
| Credentials | Secret handles only, placed as `Bearer` on `api.ynab.com`. Error messages are scrubbed of bearer values, `exsec_` handles and long opaque strings. |

SQLite rules: no `await` inside `sql.transaction()`, network calls only between transactions, at most 100 bindings per statement, and no `_executor_` table names.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit, strict, checked against node_modules/apps types
npm test            # vitest
```

The tests make no network calls. `test/helpers/fake-ynab.ts` is an in-memory fake of every YNAB endpoint the app uses, served through `fetch`. It covers transfer counterparts, split lines, import_id duplicates and ignored split-parent edits, and it can inject failures. `test/helpers/sqlite.ts` runs the real migrations on `node:sqlite` with Executor's rules: synchronous transactions only, no nesting, a 100-binding limit, and read-only access for queries. `test/app.test.ts` builds every Executor operation, runs its native approval policy, and checks that only the three deletion tools ask for approval.

Layout:

```
index.ts               defineApp(requirements, { tools })
src/app.ts             specs → Executor queries/mutations/routers; approvals; error boundary
src/provider.ts        YNAB provider: PAT secret, hosts ["api.ynab.com"], bearer, health check
src/core/              money math, validation, canonical fingerprints, errors
src/ynab/              HTTP client, typed endpoints, formatting, transaction and schedule helpers
src/store/             undo journal, preview tokens, duplicate receipts (app SQLite)
src/undo/              undo plans and the engine that turns them into checked requests
src/tools/             the 59 tools, grouped by area
migrations/            SQLite schema (one statement per file)
test/                  vitest suites and the fake YNAB + SQLite helpers
```

## Known limits

- YNAB's API cannot delete accounts or categories, so `create_account`, `create_category` and `create_category_group` are journaled for audit only.
- Split scheduled transactions are read-only here, because YNAB's API cannot write their lines. Turning a transaction into a split is recorded but cannot be undone automatically.
- A recreated transaction (an undo of a delete) gets a new ID and loses its bank-import link.
- `cash_flow_forecast` only projects scheduled transactions. Dates for `twiceAMonth` schedules are approximate.
- `detect_recurring_charges` is a heuristic. Check what it finds before acting on it.

## License

MIT
