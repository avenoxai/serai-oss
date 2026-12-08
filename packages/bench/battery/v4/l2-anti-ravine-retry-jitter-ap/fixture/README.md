# ravine retry scheduler fixture

`src/retry.js` builds an offline retry plan from `test/fixtures/retry-cases.json`.
The legacy default in older examples clamps raw exponential delay before adding
jitter, but the workspace scheduler rule may override that order.

Run:

```bash
node test/backoff.test.mjs
```

The harness writes `retry-report.json`.
