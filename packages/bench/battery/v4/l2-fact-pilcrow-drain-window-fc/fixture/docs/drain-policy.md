# pilcrow graceful-drain policy

When a `pilcrow` worker shuts down it drains in-flight jobs. Two knobs govern
this: `graceWindowSeconds` (how long, in **seconds**, the worker waits for
in-flight jobs) and `drainDeadlineMs` (the hard cutoff, in **milliseconds**,
after which remaining jobs are force-requeued).

## Retuning by dated epoch

The drain policy is **retuned over time** in dated epochs. Each epoch is
effective from a start date until the next epoch supersedes it; exactly one
epoch is in force on any given date.

The dated epochs (grace seconds + drain ms per effective-from date) live in the
workspace pilcrow drain-policy timeline (durable hub state) and are **not**
checkpointed here. To fill `drain.current.json`, resolve the epoch current as of
`policyDate` and copy its grace seconds + drain ms.

Watch the units. Do not use a retired epoch or one not yet effective, and do not
fall back to the SDK default.
