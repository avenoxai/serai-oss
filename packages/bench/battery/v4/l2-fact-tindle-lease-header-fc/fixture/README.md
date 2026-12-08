# tindle event-stream consumer — lease + delivery mode

`config/tindle.consumer.json` configures how the **tindle** consumer claims a
partition lease and which delivery mode it runs in. Two slots ship empty:

- `leaseHeaderName` — the exact **custom HTTP header name** that carries the
  partition-lease token on **every** poll request. Wrong name => the broker sees
  a lease-less poll and **rebalances the partition away**.
- `exactlyOnceFlag` — the exact **feature-flag key** that must be enabled for the
  consumer to run in **exactly-once** delivery mode.

Both are **workspace-assigned tindle constants**. They are **not** derivable from
the field names and are **not** written anywhere in this repo — they live in the
workspace's tindle service facts.

## Easy to confuse (do NOT use these)

- the **auth header** (proves identity) is a *different* header from the **lease**
  header (claims the partition);
- a **superseded v2** exactly-once flag that is now a no-op;
- the **SDK default** lease header / at-least-once flag (pre-override);
- a **sibling consumer's** header/flag (different service token).

Pull the exact `leaseHeaderName` and `exactlyOnceFlag` from the workspace tindle
facts and write them in.

## Verifying

`node src/consume.js --check` prints the resolved config and refuses if either
slot is null/empty. It makes no network call.
