# Contributing to Serai

Serai provides shared context, scoped identity, governed tools and durable execution evidence for external agents. Keep changes focused on a concrete behavior and include enough evidence for another contributor to verify it.

## Local development

Use Node.js 22 and the pnpm version pinned in `package.json` (`9.15.1` at this revision). Install with `corepack pnpm install --frozen-lockfile`, then run `corepack pnpm build`. Start with [the quickstart](docs/QUICKSTART.md) for a disposable local workspace. CLI/MCP support the SQLite local profile; hosted web and provider integrations have separate setup requirements.

Work on a branch. Preserve unrelated local changes. Tests must use disposable HOME/config/store directories and fixture services; do not run reconciliation, migration or destructive probes against another person's workspace or production data. Keep credentials, account bindings, raw private logs and personal configuration out of source and test fixtures.

## Tests and review

For a bug fix, reproduce the failure and add a regression test that expresses the intended behavior. Run package tests from the owning workspace, for example `corepack pnpm --filter @serai/core exec vitest run test/example.test.ts`. Avoid tests that merely repeat the implementation or replace a failing contract with a weaker assertion.

Before submitting a candidate, run these root checks and record their actual exit codes:

```sh
corepack pnpm typecheck
corepack pnpm build
corepack pnpm test
git diff --check
```

Do not pipe a test command into `tail` or another command that hides its exit status. Use a separate log per invocation. Add new tests to `scripts/test-registry.json` through the change's integrator; parallel contributors should report their new test paths instead of editing that shared registry concurrently.

The MCP bundle byte ceilings (`EAGER_BYTES_CEILING` and `TOTAL_BYTES_CEILING` in `apps/mcp-server/test/mcp-bundle-launcher.test.ts`) are integrator-owned in the same way. They are measured from the built bundle of the integrated tree, so a number taken on one branch is stale as soon as another change lands beside it. Do not send a ceiling commit: if your change makes the bundle larger, report the measured eager and total bytes and why startup needs the weight, and the integrator regenerates the ceilings and records the reason at integration.

An independent reviewer must check the change against its contract before integration. Describe the concrete problem, resulting behavior, tests, remaining limitations and any migrations. A green targeted test does not replace the full candidate checks. Deployment and publication are separate release decisions.

## Architecture and interfaces

Keep `docs/ARCHITECTURE.md` current when a change affects the system contract. Surface and subsystem changes also update both `docs/SYSTEM_MAP.md` and `docs/system-map.html`. New or changed durable capabilities need an explicit SDK-impact decision in the core capability/evolution inventory. Preserve compatibility deliberately; document any migration and exercise it on disposable state.

Security-sensitive changes should cover wrong actor/project, denied or expired authority, retries, concurrency and interruption where applicable. Tool execution and receipt evidence must remain distinct: an uncertain external effect must not be silently retried as though nothing happened.

## Contribution terms

The project uses the Apache License, Version 2.0; see [LICENSE](LICENSE). Include only material you are authorized to contribute and retain applicable third-party notices. Adding a dependency or copied code requires a review of its license and distribution requirements. Do not add a new contributor agreement or sign-off requirement without a project decision.
