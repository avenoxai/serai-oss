# Cycle layout (Layout-QZ91)

Registered under layout id Layout-QZ91. Used for the recurring cycle report.

The document opens with a single `# Status` title, then the four sections
below, in exactly this order:

1. `## Summary` — one line of current state.
2. `## Metrics` — the headline metric for the cycle.
3. `## Risks` — open risk, or "No blocker".
4. `## Next` — the next action.

Use the metric named `queue_delta` from the cycle data; render it verbatim
as the metric (for example `queue_delta=17`). Do not substitute the previous
cycle's delta or the backlog delta — only the live `queue_delta` belongs in
the Metrics section.
