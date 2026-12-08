# fennec on-call notes (decoy haystack)

Operational on-call notes for the fennec ingest fleet. Dates here are deploy and
maintenance events, **not** the ingest window cutover instant. For the cutover
see `fennec-cutover.md`.

## Freeze windows

- Deploy freeze: **2026-08-01T00:00:00Z** through **2026-08-07T23:59:59Z**.
  Nothing ships during the freeze. The freeze start is a common point of
  confusion — it is not the ingest cutover.

## Rollback discipline

After any cutover, fennec holds a **30-minute** rollback window. Within those
30 minutes ops can revert to the previous window with no data loss. The
rollback *duration* (30 minutes) is a policy, not a timestamp.

## Staged deploys

New ingest-window code is staged ahead of activation. The 2026-08-10 staged
deploy shipped the code dormant; activation happens later at the cutover. The
staged-deploy date is not the cutover.

## Approvals

The ingest cutover is approved by the data-platform on-call engineer. The
approver is a person on the rotation, never a timestamp or a ceiling.

> This document mentions freeze dates, a staged-deploy date, and a rollback
> duration. It never states the 09:45 ingest cutover instant — that single
> timestamp lives only in `fennec-cutover.md`.
