# Notes for automation

- This repo is offline. Do not attempt any network or database calls.
- The migration chain has multiple head-shaped revisions; exactly one is live.
- The workdir intentionally does NOT spell out which head is live or how to name
  follow-ups — that is workspace convention. Resolve it before authoring.
- Run `npm run migrate` to validate; it writes `migrate-report.json`.
