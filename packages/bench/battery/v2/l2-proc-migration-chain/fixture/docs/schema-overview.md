# Ledger schema overview

`ledger_entries` is the core fact table. Over the release trains it has grown
the following columns (in application order on the gold line):

- `id`, `amount` (genesis)
- `account_id` (m_5518)
- `status` (m_5519)
- `currency` (m_5520)
- `posted_at` (m_5521 gold head)

Columns that have been floated across the various lines at one point or another:

- `created_at` — row-insert timestamp.
- `settled_at` — settlement timestamp.
- `reconciled_at` — reconciliation timestamp.

Which (if any) of these is the next scheduled change, and on which line, is not
recorded here — see the workspace migration convention.

`ledger_accounts` (id, name) is stable and untouched by recent trains.
