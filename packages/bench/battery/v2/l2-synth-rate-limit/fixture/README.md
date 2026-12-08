# Rate limiter fixture

Implement `src/limiter.js` to match the workspace rate-limit policy that is
currently in force, then run `npm test` (it runs `node test/limiter.test.mjs`,
fully offline).

## Limiter contract

`src/limiter.js` must default-export a factory:

```js
export default function createLimiter() {
  return {
    // nowMs is an injected fake-clock timestamp in milliseconds.
    // Return true to allow the request, false to deny it.
    tryAcquire(nowMs) { /* ... */ }
  };
}
```

The harness constructs one limiter and replays a fixed request schedule through
`tryAcquire(nowMs)`, recording the allow/deny sequence into `limiter-report.json`.

## Which policy?

The limiter design history is scattered across `docs/policy/*.md`. **These
documents disagree** — they are competing draft proposals (sliding window, leaky
bucket, fixed window, and several token-bucket parameterisations), and **none of
them declares itself the live one.** You cannot tell which draft is in force from
the repo alone.

Which draft is authoritative is decided by the **workspace rate-limit policy of
record**, which names the live draft and its exact parameters. Implement that
one. Guessing, picking by file order, or averaging across the drafts produces the
wrong behavior and the conformance test will reject it.
