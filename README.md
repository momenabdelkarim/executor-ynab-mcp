# YNAB for Executor

A personal YNAB toolset for [Executor](https://executor.sh), written as a native TypeScript Executor app (`defineApp`, `apps@0.0.1-beta.155`). It reads and changes one person's YNAB budget through Executor's MCP endpoint, with guardrails built for money:

- **Strict inputs.** Every tool's input is a JSON Schema with `additionalProperties: false`, checked by Executor's own decoder before the tool runs. A misspelt or unknown argument (`dryRun`, `previewToken`, `approved: "false"`) is refused instead of silently dropped, at every nesting level.
- **Exact IDs only on writes.** No write looks anything up by name, and every write refuses the `"last-used"` and `"default"` plan aliases. Transactions, split lines and scheduled transactions take `payee_id` (or `transfer_account_id`); `payee_name` is refused, so YNAB never matches or creates a payee behind your back. To use a new payee, call `create_payee` first (it refuses a name that matches an existing payee, ignoring case) and pass its ID. Read-only `search_*` tools help find the exact IDs.
- **Exact decimal money.** Amounts are decimal strings such as `"-12.34"`. They are converted to YNAB milliunits by string and BigInt decimal shifting, with no floating point, using the plan's own `currency_format.decimal_digits` (0 for JPY, 2 for USD, 3 for KWD). Extra decimals are refused, never rounded. NaN, Infinity, unsafe integers and amounts over a per-item or per-batch cap are refused. Results return every amount as a decimal string plus `*_milliunits`.
- **Preview, then write.** Every routine write requires `mode`. `mode: "preview"` computes the exact request from fresh YNAB state and returns a single-use `preview_token` (10 minutes, stored hashed) without writing. `mode: "execute"` requires that token and sends the write only if fresh state still yields the identical fingerprinted request. There is no way to write without a preview, and a call that names neither mode is refused.
- **Undo journal in app SQLite.** Every write records before/after snapshots and a reversal plan in the app's own Executor SQLite database. The journal keeps the newest 200 entries per account and caps each whole row (every column, the note included) at 256 KiB of UTF-8. An undo first re-reads YNAB and refuses if anything changed since the original write, including split lines, bank-import matches and transfer links.
- **Approval only where data is destroyed.** `delete_transaction`, `delete_scheduled_transaction` and `undo_create_by_delete` use `approval: always()`. Every read and routine write runs without a prompt.
- **No retries on writes, rate-limit aware.** Writes are sent once. Only a definitive refusal (400, 401, 403, 404, 409, 422 or 429) counts as "nothing changed". Anything else after a write was sent (a 5xx, a timeout, a network failure, a redirect, an unreadable or malformed 2xx body) is an uncertain outcome: duplicate protection is kept and an `outcome_uncertain` journal entry records what was sent. Reads retry once on 502/503/504. One call is capped at 40 YNAB requests to protect YNAB's limit of 200 requests per hour; an undo checks that all its writes fit before it sends the first one.
- **Duplicate protection.** An identical create within 15 minutes is refused unless `allow_duplicate: true`. At most 500 receipts are kept per account (pending and uncertain ones are kept first). `import_id` is never generated: leave it out for manual entries so YNAB can match the later bank import. When one is given, it is validated (at most 36 characters).
- **Locked-down HTTP.** Requests go only to `https://api.ynab.com/v1`, with URL-encoded path segments and `redirect: "manual"`. Response bodies are read as a stream with a UTF-8 byte cap, and the timeout stays armed until the whole body is read. Error messages are the app's own: YNAB's error prose, names and IDs are never echoed back, only an allowlisted YNAB error ID and status. Delta reads use `last_knowledge_of_server` where YNAB supports them.
- **Currency precision fails closed.** Financial writes need the plan's `currency_format.decimal_digits` (0–3). If YNAB does not report it, or reports something else, the write is refused rather than guessed. Reads fall back to 2 digits and say so.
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
- **Money moves.** `move_category_budget` moves money between categories. It reads both categories and refuses to overspend the source unless `allow_overspend: true`. If its second write fails, it reads both categories again: it reverses the first write only when the destination still shows exactly its old amount (proving the second write did not take effect), treats the move as done when both show the new amounts, and otherwise touches nothing and journals what it observed.
- **Reconciliation.** These tools compare an account against a statement balance and find which uncleared transactions (single ones, or sets of up to 3) explain a difference. `clear_transactions` then clears a checked batch, with an optional `expected_total`. They never mark transactions reconciled; finish that with YNAB's Reconcile button.
- **Analytics.** All reports use exact integer math and count split transactions line by line. Transfers between budget accounts, tracking accounts and starting balances are kept out of spending. `cash_flow_forecast` expands recurring scheduled transactions over a horizon and reports the lowest projected balance.
- **Undo.** Call `preview_undo` first, then `undo_operation` (restores values or recreates deleted items) or `undo_create_by_delete` (deletes what a create made, with approval), passing the entry's exact `budget_id` and the `expected_fingerprint` from the preview (both required). An undo is marked done only after YNAB's answer to every request confirms it (a deleted ID with `deleted: true`, restored values). If an undo stops part way, the entry records exactly which IDs were reversed, which request was in flight and which were never sent, and a new entry holds just the remainder so you can preview and finish it.

## Setup (Executor Cloud)

1. **Install the Executor CLI and sign in for app management.** This was written against CLI `2.0.0-beta.79`.

   ```bash
   npm i -g executor@beta
   executor apps login            # choose your organization when asked
   executor apps framework        # must print 0.0.1-beta.155, the version pinned in package.json
   ```

   If `executor apps framework` prints a different version, pin that version instead (`npm install --save-exact apps@<version>`), then run `npm run check`.

2. **Deploy.** Run `./deploy.sh --org <your-org-slug>` (or set `EXECUTOR_ORG`; there is no default organization). It refuses to run if the deployable paths have uncommitted or untracked changes or contain symlinks, runs the typecheck and tests, checks the framework version, and exports only the committed runtime files (`index.ts`, `LICENSE`, `README.md`, `src/`, `migrations/`, `skills/`) with `git archive`, plus a `package.json` with runtime dependencies only. Then it creates the app and deploys it. The same steps by hand:

   ```bash
   npm ci && npm run check
   ORG=<your-org-slug>
   STAGE="$(mktemp -d)"
   git archive --format=tar HEAD -- index.ts LICENSE README.md src migrations skills | tar -x -C "$STAGE"
   git show HEAD:package.json | node -e '
     const pkg = JSON.parse(require("fs").readFileSync(0, "utf8"));
     const out = { name: pkg.name, version: pkg.version, private: true, description: pkg.description, license: pkg.license, type: pkg.type, dependencies: pkg.dependencies };
     require("fs").writeFileSync(process.argv[1], JSON.stringify(out, null, 2) + "\n");
   ' "$STAGE/package.json"
   APP_ID="$(executor apps create --organization "$ORG" --name "YNAB" --files "$STAGE" \
     | node -pe 'JSON.parse(require("fs").readFileSync(0, "utf8")).id')"
   executor apps deploy --organization "$ORG" --app "$APP_ID" --files "$STAGE" --message "Initial deploy"
   ```

   To redeploy later, run `EXECUTOR_ORG=<slug> EXECUTOR_APP_ID=app_... ./deploy.sh`. The deploy applies `migrations/` to the app's SQLite database before it activates the new version.

3. **Create a YNAB personal access token.** Open <https://app.ynab.com/settings/developer>, go to **Personal Access Tokens** and choose **New Token**. Copy the token: YNAB shows it only once. It grants full access to your YNAB account, so do not paste it into a chat or a file.

4. **Connect YNAB in Executor.** In <https://app.executor.sh>, open the **YNAB** app, then its **Accounts** tab. Connect **YNAB → Personal access token** and paste the token. The health check calls `GET https://api.ynab.com/v1/user` and shows the account as *YNAB user xxxxxxxx*.

5. **Point your MCP client at the browser approval mode:**

   ```
   https://mcp.executor.sh/mcp?elicitation_mode=browser
   ```

   This matters. In the default `automatic` mode, Executor accepts approval requests without asking you, so the delete approvals would never reach you. In `browser` mode, a delete returns an `approvalUrl`: you approve it in the browser, and the agent resumes. The mode is saved in the OAuth grant when you connect. Hosted personal access tokens read it from the query string on every request.

   **Changing the URL later does not change an existing OAuth grant.** If your client was already authorized (for example with the plain `/mcp` URL), editing the URL keeps the old grant and its old elicitation mode. Revoke the client's existing grant in Executor (or remove and re-add the server in the client), then authorize again with **Browser** selected.

6. **First calls.** Run `list_budgets` and copy the exact plan UUID. Then try `get_budget_summary`, and a write: `create_transaction` with `mode: "preview"`, then the same call with `mode: "execute"` and the returned `preview_token`. Afterwards, `list_undo_history` shows the write.

## Safety model in detail

| Concern | What the app does |
| --- | --- |
| Wrong plan | Writes require the exact plan UUID; `last-used` and `default` are refused. |
| Misspelt arguments | Every input schema rejects unknown keys at every level and requires real JSON booleans, so `dryRun: true` or `approved: "false"` fails before the tool runs. Writes require `mode: "preview"` or `mode: "execute"` plus a `preview_token`. |
| Wrong entity | Writes take exact IDs only (UUIDs for every entity, plus YNAB's dated `<uuid>_YYYY-MM-DD` transaction ID on `update_transaction`, `update_transactions`, `delete_transaction` and `clear_transactions` for transactions a recurring schedule has already posted), and `payee_name` is refused everywhere: give `payee_id` or `transfer_account_id`. Dated transaction IDs are sent verbatim and written only once YNAB returns a real, non-deleted transaction with that exact ID; an upcoming occurrence (a preview of the schedule), a missing or deleted one, or one YNAB resolves to a different ID is refused before any write, with a pointer to the scheduled-transaction tools, and nothing ever falls back to editing or deleting the schedule. Undo needs the entry's exact `budget_id`. |
| Money precision | Decimal-string parsing and BigInt shifting by the plan's `decimal_digits`, which must be reported by YNAB (0–3) or the write is refused. No rounding. Each item's exposure is the larger of its amount and the sum of its split lines' absolute amounts, so a zero-total split cannot hide large lines; it is capped at 10^(9−digits) units, and a batch at 5× that. |
| Stale preview | The fingerprint covers the tool, account, plan, exact request bodies, the YNAB state they were computed from (balances, duplicate candidates and receipts, name collisions), every safety override (`allow_duplicate`, `allow_overspend`) and the currency precision of every plan read. The token is spent the moment it is presented, even if it then fails. |
| Double writes | Writes are never retried. Receipts stay `uncertain` after any failure that is not a definitive refusal, including a 2xx whose body cannot be read or does not match what was sent, which blocks blind repeats. |
| Partial multi-step writes | A money move re-reads both categories after a failure and reverses its first step only when the destination proves the second did not apply. Observed balances are journaled. |
| Undo overwriting newer edits | Each undo checks the current values (split lines, bank-import matches and transfer links included) against the values the original write left. Any difference refuses the undo. |
| Unconfirmed undo | An undo is `undone` only after every response confirms it. An empty or mismatched answer marks it `undo_uncertain`, records exactly which IDs were reversed, and nothing is sent again automatically. |
| Concurrent undo | An entry moves `recorded → undoing` in one SQLite transaction (checked with `rowsWritten`). |
| Credentials | Secret handles only, placed as `Bearer` on `api.ynab.com`. Error messages are the app's own text plus an allowlisted YNAB error ID; nothing from YNAB's error body is echoed. |

SQLite rules: no `await` inside `sql.transaction()`, network calls only between transactions, at most 100 bindings per statement, and no `_executor_` table names. A successful write records its journal entry and settles its duplicate receipts in one transaction.

## Workflows

Executor workflows can call these tools with `step.runMutation`, which runs a whole mutation as one durable step. That step is not one SQLite transaction: statements outside an explicit transaction commit individually, and these tools do their SQLite work (preview claims, duplicate receipts, journal entries) in short synchronous transactions between network calls, each committing on its own. Two rules follow:

- **Do not call financial writes from a workflow that can replay a step.** A write that reached YNAB cannot be rolled back with the step, and a replay would send it again. Run a write once, from the MCP client, with its own preview and execute calls.
- **Never call one of these tools from inside another operation's SQLite transaction.** Each write does its own short transactions between network calls; nesting them is refused by Executor and would hold a transaction open across a network call.

If you do drive writes from a workflow, make each step exactly one preview or one execute call, check its result before the next step, and treat an `outcome_uncertain` result as a stop: inspect YNAB before doing anything else.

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
skills/ynab/SKILL.md   agent skill: what YNAB is for and how to use it (loaded by defineApp)
test/                  vitest suites and the fake YNAB + SQLite helpers
```

## Known limits

- YNAB's API cannot delete accounts or categories, so `create_account`, `create_category` and `create_category_group` are journaled for audit only.
- Split scheduled transactions are read-only here, because YNAB's API cannot write their lines. Turning a transaction into a split is recorded but cannot be undone automatically.
- A recreated transaction (an undo of a delete) gets a new ID and loses its bank-import link. A deleted transaction that a schedule had posted (dated ID `<uuid>_YYYY-MM-DD`) comes back as a plain transaction with a new UUID, not tied to the schedule.
- `cash_flow_forecast` only projects scheduled transactions. Dates for `twiceAMonth` schedules are approximate.
- `detect_recurring_charges` is a heuristic. Check what it finds before acting on it.

## License

MIT
