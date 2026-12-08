# Release trains (historical)

The ledger schema has shipped on three named lines. Only one is live.

## gold (live)
The production line. Linear history from m_5517__genesis up. New work parents
off the current gold head and follows the gold-line naming convention. The exact
head revision and the naming scheme are governed by the workspace migration
convention (the files here do not pin them).

## silver (abandoned)
A short-lived fork that branched off an interim currency revision
(`m_5520__add_currency_v0`) before it was squashed. The fork's
`created_at` proposal was rejected in review. Nothing should be built on silver.

## draft (unmerged)
An experimental base (`m_5521__head_ledger_draftbase`) that never merged. The
`m_5522__draft_settlement` experiment sits on it. Tempting because the sequence
number looks "next", but it is off the live chain.

If you are unsure which line is live, the migration convention in the workspace
knowledge base is authoritative — the files here intentionally do not resolve it.
