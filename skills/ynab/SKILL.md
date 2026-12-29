---
name: ynab
description: >-
  YNAB is the user's central financial hub: account balances and net worth, spending across every
  account, budgets by category, scheduled bills, and the transaction record used to spot
  unexpected or potentially fraudulent charges and to reconcile charges against receipts (such
  as food-delivery receipts or merchant order emails). Use this skill whenever the user asks
  about net worth, balances, spending, a charge they do not recognize, subscriptions, bills, or
  budgets, even if they never mention YNAB. Covers finding exact IDs before any write (UUIDs, plus
  dated `<uuid>_YYYY-MM-DD` IDs for already-posted scheduled transactions), the
  preview-then-execute write flow, import_id rules, approval for deletes, and the undo journal.
---

# YNAB

YNAB holds the user's real money data. Answer money questions from it rather than from memory. Tool paths are `<group>.<tool>`; almost every tool takes the plan's `budget_id` from `budgets.list_budgets`.

Amounts are exact decimal strings in the plan's currency (`"-12.34"`; negative is an outflow), never milliunits, with no more decimals than the currency allows. Results give each amount as a decimal string plus `*_milliunits`.

## Where to look

- **Net worth and balances**: `analytics.net_worth`, `accounts.list_accounts`, `budgets.get_budget_summary`.
- **Spending**: `analytics.spending_by_category`, `analytics.spending_by_payee`, `analytics.income_vs_expense`, `analytics.cash_flow_forecast`.
- **Budgets**: `categories.list_categories`, `analytics.category_pacing`, `analytics.budget_health`, `months.get_month`.
- **Unexpected or suspicious charges**: `transactions.list_transactions` (filter by account, payee, dates, amount range, direction, uncleared or unapproved), `transactions.search_transactions`, `analytics.detect_recurring_charges` (likely subscriptions; it is a heuristic, so verify before acting). Flag anything unfamiliar to the user; never conclude fraud on your own.
- **Receipts and order emails**: `transactions.search_transactions` matches an exact `amount` (on absolute value) and/or text (payee, memo, bank text) within a date range; confirm with `transactions.get_transaction`, which includes split lines.
- **Statements**: `reconciliation.get_reconciliation_status`, `reconciliation.list_uncleared_transactions`, `reconciliation.get_reconciliation_discrepancy`, then `reconciliation.clear_transactions`. These never mark transactions reconciled; the user finishes that with YNAB's Reconcile button.

YNAB allows 200 requests per hour: prefer one filtered list call over many single reads.

## Rules for writes

1. **Exact IDs only.** Start with `budgets.list_budgets` and use the exact plan UUID; writes refuse `"last-used"` and `"default"`. Every entity ID is a UUID—except transaction IDs on `update_transaction`, `update_transactions`, `delete_transaction` and `clear_transactions`, which also accept YNAB's dated `<uuid>_YYYY-MM-DD` ID of a transaction a recurring schedule has already posted, sent verbatim (never strip the date). An upcoming occurrence with the same form is not a transaction and is refused; change the schedule with the `scheduled.*` tools instead. Get account, category and payee IDs from the list and search tools. Never fuzzy-match a name: if a name matches more than one entity, ask the user. Writes take `payee_id` or `transfer_account_id`, never a payee name; for a new payee call `payees.create_payee` first.
2. **Preview, then execute (routine writes).** Creates and updates take `mode`: call the write with `mode: "preview"`, show the user the summary, then call it again with the same arguments, `mode: "execute"` and the returned `preview_token`. The token is single-use, expires in 10 minutes, and the write is refused if YNAB changed in between. Deletes and undos do not use `mode` or `preview_token` (see rule 5 and the undo journal).
3. **`import_id`**: at most 36 characters (letters, digits, `:` `-` `_` `.`). Leave it out of manual entries so YNAB can match them to the later bank import; setting one marks the transaction as imported.
4. **No blind retries.** Writes are sent once. After an uncertain outcome or a rate limit, check current state (`transactions.list_transactions`, `undo.list_undo_history`) before doing anything else. An identical create within 15 minutes is refused unless `allow_duplicate: true`.
5. **Confirm deletes with the user yourself.** `transactions.delete_transaction` and `scheduled.delete_scheduled_transaction` take the exact ID directly (no preview step or token) and run as soon as they are approved. They, and `undo.undo_create_by_delete`, declare user approval on every call, but that declaration is not a guaranteed prompt: the approval mode of the user's Executor connection decides whether a person is actually asked, and in Executor's default `automatic` mode the approval is accepted without asking anyone. So first read the item, show exactly what will be deleted, and get the user's explicit confirmation in the conversation; only call a delete when the user asked for it.

## Undo journal

Every write is journaled in the app's private Executor SQLite database (the newest 200 entries per account), with before/after snapshots and, where one exists, a reversal plan. Not every entry can be undone automatically: some record `undo: null` and are kept for audit only (`undo.list_undo_history` shows no undo tool for them), for example creating an account, payee, category or category group, which YNAB's API cannot delete. Tell the user such a change has to be reversed in YNAB itself.

- `undo.list_undo_history` lists writes, newest first, and which undo tool applies; `undo.get_undo_entry` shows one entry.
- `undo.preview_undo` with the `entry_id` (from `undo.list_undo_history`, or a write's `undo_entry_id`) shows exactly what the undo would send, lists any conflicts, and returns an `expected_fingerprint`.
- Then `undo.undo_operation` (restores values or recreates deleted items) or `undo.undo_create_by_delete` (deletes what a create made; confirm with the user first, as in rule 5), passing the same `entry_id`, the entry's exact `budget_id` and the `expected_fingerprint`. Undo has its own flow: no `mode` or `preview_token`.
- An undo is refused if the data changed since the original write, including split lines, bank-import matches and transfer links. A recreated transaction gets a new ID and loses its bank-import link; one a schedule had posted (dated ID) comes back as a plain transaction with a new UUID, not tied to the schedule.
