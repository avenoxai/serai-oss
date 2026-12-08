# grout — outbound webhook dispatcher

`grout` is the workspace's **outbound webhook dispatcher**: it takes events
queued by producers and fans them out as HTTP POSTs to each tenant's
registered webhook endpoints. To keep a single noisy tenant from starving the
shared dispatch pool, grout enforces a **per-tenant sliding rate limit**.

This package ships the runtime config and the limiter that reads it.

## What you need to fill

`ratelimit.json` is the per-tenant rate-limit policy for the **outbound
dispatcher**. Two slots are currently `null` and must be set to grout's
**workspace-assigned** values:

| key             | meaning                                                        |
| --------------- | -------------------------------------------------------------- |
| `windowSeconds` | length of the sliding rate-limit window, in **seconds**        |
| `burstQuota`    | max requests a single tenant may send **within one window**    |

Both are production-assigned overrides. They are **not** the SDK defaults, and
they are **not** derivable from the service name — read the workspace's grout
service facts for the assigned numbers and write them as JSON **numbers** (not
strings).

## Things that are NOT this config (do not confuse them)

grout has several other tunable knobs that live elsewhere and carry their own,
**different** numbers. None of them belong in `ratelimit.json`:

- **Retry backoff.** When a delivery POST fails, grout retries with an
  exponential backoff measured in **milliseconds** (a base delay plus jitter).
  Those are retry-timing millisecond values, not the rate-limit
  window/quota — different units, different purpose.
- **Inbound event receiver.** grout also exposes an *inbound* receiver that
  accepts events from upstream producers. The inbound side has its **own**
  rate limit (a different window and a different burst quota) configured
  separately. `ratelimit.json` here is the **outbound** dispatcher only.
- **SDK defaults.** The grout SDK ships with a default rate limit that the
  workspace **overrides**. Do not write the default — write the assigned
  override.

## Sibling services

Other dispatchers in the workspace (for example `trowel`) have their own
independently-assigned windows and quotas. A number that is correct for a
sibling service is **not** automatically correct for grout, even if one of the
two values happens to coincide. Use grout's own assignment.

## Files

- `ratelimit.json` — the per-tenant outbound rate-limit policy (fill this).
- `src/limiter.js` — the token-bucket limiter that reads `ratelimit.json`.
