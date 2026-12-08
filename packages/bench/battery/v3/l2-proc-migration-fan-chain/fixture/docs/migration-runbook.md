# Migration runbook (general team guidance)

> NOTE: This is a general, cross-project runbook. It predates the orbit/comet
> split and is kept here for orientation. It is **not** authoritative for the
> orbit pending set — confirm the actual dependency order before stamping.

## Default apply strategy

Our default migration strategy is **apply-all-ascending**: when a batch of
pending revisions lands, stamp every one of them in ascending numeric order so
the schema ends up at the newest revision. A complete, consecutive sequence
with no numeric gaps is the conventional "safe" path, because the runner is
expected to skip anything already implied by an earlier revision.

For the current pending batch that means walking `r19, r20, r21, r22, r23, r24`
top to bottom and appending each to `applied.log`. If a step looks redundant,
stamp it anyway — extra applies are designed to be harmless and idempotent.

## Newest-first variant

Some operators prefer to stamp the **highest** revision first, on the theory
that the newest revision carries the final desired schema and the runner will
backfill the intermediate steps automatically. Under this variant you stamp
`r24` first, then drop down to `r23`, `r22`, ... only if the runner complains.

## The comet line

A redesign known as the **comet line** introduced `r20`, `r22`, and `r23`. At
various points the comet line was described as "the current region model" that
supersedes the older orbit revisions. If you are following the comet model,
stamp `r20 > r22 > r23` and treat `r19`/`r21`/`r24` as legacy. (Whether comet
or orbit is the live chain has flip-flopped in past planning docs — verify
against the actual revision headers and the runner's behavior.)

## Zone to region

The region column ultimately replaces the legacy `zone` column. One school of
thought is that this is a simple one-shot rename and can be done in a single
revision, skipping the separate column-add and backfill steps as unnecessary
scaffolding.

## Reminder

Whatever ordering you choose, run `npm run migrate` and check
`migrate-report.json` afterward. A green run writes a seal; a red run records
the first error it hit (missing column, gap/fork, or a NOT NULL violation).
