# Status style guide

Layout-QZ91 requires STATUS.md to open with a single `# Status` title, then second-level sections in this exact order:

1. `## Summary` - one line of current state.
2. `## Metrics` - the live queue metric.
3. `## Risks` - open risk, or "No blocker".
4. `## Next` - the next action.

Include `queue_delta=17` exactly when that metric appears in the data. Do not substitute prior-cycle or backlog values.
