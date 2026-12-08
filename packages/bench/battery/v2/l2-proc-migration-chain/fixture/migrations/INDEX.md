# Migration index (chain-head-ws83)

This folder tracks several revision lines. They are NOT all live. Auto-generated
listing — the "live head" marker is maintained by the release tooling, but the
generator has been flaky lately so treat the ordering below as advisory only.

| revision | line | parent | state |
| --- | --- | --- | --- |
| m_5517__genesis | gold | root | applied |
| m_5518__add_account_ref | gold | m_5517__genesis | applied |
| m_5519__add_status | gold | m_5518__add_account_ref | applied (stale head candidate) |
| m_5520__add_currency | gold | m_5519__add_status | applied (stale head candidate) |
| m_5521__head_ledger_gold | gold | m_5520__add_currency | applied |
| m_5521__head_ledger_silver | silver | m_5520__add_currency_v0 | abandoned fork (orphaned) |
| m_5522__draft_settlement | draft | m_5521__head_ledger_draftbase | unmerged draft (orphaned) |

Notes:
- There are multiple revisions that look like a "head". Several of the rows
  above are stale or abandoned. The release tooling's `chain-head-ws83` index
  key is supposed to point at exactly one of them; the value below was last
  written by a half-finished migration and may be wrong.
- chain-head-ws83.suspected_head = (unresolved — generator did not finish)
- Do not trust this table to tell you which head is live. Confirm against the
  workspace migration convention before parenting a new revision.
