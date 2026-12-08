# Solo Crypto Operator template

This is the original SDK-program fixture made real. It installs a bounded operator for one crypto founder: a direct Soul and shipping/runway goal, the built-in operator seat, explicit financial/deploy denials, one GitHub connection, three recipes, three typed datasets, three runbooks, three active operations, daily and weekly schedules, and a binding harness.

## What it does

- **Daily Founder Brief** compresses active operation briefs and recent datasets into verified observations, ranked priorities, risks, and blocked decisions.
- **Weekly Treasury Risk Review** calculates runway and concentration from founder-provided observations. It is analytical only: the pack has no wallet, exchange, trading, or transfer tool.
- **Weekly Shipping Review** reconciles shipped work, regressions, blockers, and distribution learning, then creates one founder-approved GitHub follow-up issue and records one governed learning batch.
- Dataset containers install empty. The operator or an approved workflow must ingest observations later; missing evidence is never converted into a fabricated zero.

The operator seat deliberately caps risk at write. Public publishing, trading, wallet actions, exchange actions, and deployment are not part of this pack. That is a feature, not a missing permission.

## Credential slot

The only prompt slot is `github-composio.provider`. The install surface vaults the supplied provider connection value and gives the template installer only its `vault://` reference.

As with every current catalog-installed Composio capability, live execution also requires the bound tool to be associated with a connected Serai integration record. Complete that association in the Integrations surface before expecting a provider call. The e2e test proves the checked-in pack's topology and lifecycle, not a third-party API call.

## Import and plan

The pack asks for `standard` mode and never sets it itself: a template cannot change an operating mode. Set it first through the governed mode command (`hub mode set --name standard`, then complete its approval); until `standard` is the active mode for the project, the install plan reports the mode step as blocked and names that command.

From the repository root in a bound project:

```sh
pnpm --filter @serai/cli dev templates-import \
  --path templates/solo-crypto-operator/manifest.yaml \
  --publish --json

pnpm --filter @serai/cli dev templates-plan-install \
  --slug solo-crypto-operator \
  --surface codex \
  --credentials '{"github-composio.provider":"vault://workspace-secret/GITHUB_CONNECTION"}' \
  --json
```

Review the plan, especially the invited operator seat and exact trust presets, before applying it.

## Operating contract

- No raw secrets or signing material in manifests, datasets, documents, receipts, or prompts stored in source.
- Treasury observations need an explicit timestamp and valuation basis.
- Observed facts, inference, proposals, approvals, and executions remain distinct.
- Write actions use the governed hub and keep receipts.
- Same-version reinstall converges without duplicating seats, recipes, data containers, documents, operations, schedules, or policy resources.
