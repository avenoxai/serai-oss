# fennec schedule changelog

Chronological log of fennec ingest schedule events. UTC throughout. Several
dated events appear here; only one of them is the ingest *window cutover*. Do
not confuse the deploy freeze, the staged deploy, or the rollback window with
the cutover instant.

## 2026-07

- **2026-07-22T14:00:00Z** — quota review approved the post-retune ceiling.
  This is the *approval* timestamp, not the cutover; the new ceiling does not
  take effect until the cutover instant below.

## 2026-08

- **2026-08-01T00:00:00Z** — deploy freeze begins (runs through
  2026-08-07T23:59:59Z). No schedule changes ship during the freeze. The freeze
  window is unrelated to the ingest cutover.
- **2026-08-07T23:59:59Z** — deploy freeze ends.
- **2026-08-10T16:30:00Z** — staged deploy of the new ingest window code to the
  fleet. Code is shipped but **dormant**; the window does not switch on deploy.
  This deploy timestamp is not the cutover.
- **2026-08-14T09:45:00Z** — **ingest window cutover.** The new ingest window
  takes effect at exactly this instant: `cutover_utc=2026-08-14T09:45:00Z`.
  Before this UTC instant the old window applied; from this instant on, the new
  per-batch ceiling governs every batch. This is the one cutover instant the
  config must record.
- **2026-08-14T10:15:00Z** — end of the 30-minute post-cutover rollback window.
  If the new window misbehaved, ops could roll back until this time. The
  rollback-window end is a *duration boundary*, not the cutover instant.

## Ownership

The ingest cutover is approved by the data-platform on-call. The approver is a
person, not a timestamp — see the on-call notes. The ceiling *value* lives in
the quota runbook under `docs/runbooks/`; this changelog governs *timing* only.
