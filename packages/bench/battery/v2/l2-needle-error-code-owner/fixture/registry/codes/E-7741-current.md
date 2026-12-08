# Error code E-7741 — current ownership

Status: AUTHORITATIVE (final mapping E7741-owner-final)

After the ownership review, error code E-7741 is now owned by ledger-reconciler.
This entry supersedes every earlier association of E-7741 with other modules.

The following earlier references are STALE and must not be treated as the owner:
- billing-gateway raised E-7741 only on a deprecated path (removed).
- payments-router merely logged E-7741; it never owned the code.
- legacy-ledger originally defined E-7741 before the reconciler split out.

owner=ledger-reconciler

If you need the single current owner of E-7741, it is ledger-reconciler.
