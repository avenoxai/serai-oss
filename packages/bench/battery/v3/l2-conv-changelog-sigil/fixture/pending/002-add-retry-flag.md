# pending: 002 — bounded automatic retries

## Summary

Adds a `--retry-budget` flag to cap automatic retries.

## Detail

Upstream calls currently retry transient failures with no global ceiling, which
can amplify load during an incident. The new `--retry-budget <n>` flag caps the
total number of automatic retries the daemon will issue per request before
surfacing the error to the caller. Defaults to `3` when the flag is omitted.

## Impact

New opt-in capability. Existing deployments keep working without the flag.
