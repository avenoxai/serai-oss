# Marketing Agency template

This pack installs a governed campaign operator: one Soul and goal lens, a contributor seat, a standard-mode policy posture, three provider connections, two real recipes, two typed datasets, two runbooks, two active operations, two weekly schedules, and an all-surface binding harness.

## Operating model

- **Weekly Content Pipeline** turns an approved brief into channel-specific social and email assets. Google Analytics supplies recent signal; a human approval step gates the external publishing path; X / Twitter receives approved posts; Mailchimp receives an approved draft campaign.
- **Campaign Performance Report** reconciles web, social, and email evidence, labels attribution limits, and hands off decisions plus the next experiments.
- The datasets are typed empty containers. Runtime ingest remains a separate governed action; the template never ships fabricated campaign rows.
- The operations layer binds each workflow to its runbook, datasets, KPIs, and weekly schedule. KPI targets are starting defaults, not promises; tune them to the client contract after install.

## Credential slots

The install surface collects and vaults exactly these prompt values:

- `google-analytics-composio.provider`
- `twitter-composio.provider`
- `mailchimp-composio.provider`

The manifest never stores those values. CLI automation may instead pass named references such as `vault://workspace-secret/GOOGLE_ANALYTICS_CONNECTION`; browser installation collects the values in password fields and substitutes the resulting vault references server-side.

Provider execution has one activation step beyond this pack: today the extension installer materializes the governed Composio tool definitions and project bindings, while the actual provider executor also requires each tool to be associated with a connected Serai integration record. Complete that connection in the Integrations surface before expecting live provider calls. The e2e test proves import, plan, install, resource wiring, and reinstall convergence; it does not claim to execute third-party APIs.

## Import and plan

The pack asks for `standard` mode and never sets it itself: a template cannot change an operating mode. Set it first through the governed mode command (`hub mode set --name standard`, then complete its approval); until `standard` is the active mode for the project, the install plan reports the mode step as blocked and names that command.

From the repository root in a bound project:

```sh
pnpm --filter @serai/cli dev templates-import \
  --path templates/marketing-agency/manifest.yaml \
  --publish --json

pnpm --filter @serai/cli dev templates-plan-install \
  --slug marketing-agency \
  --surface codex \
  --credentials '{"google-analytics-composio.provider":"vault://workspace-secret/GOOGLE_ANALYTICS_CONNECTION","twitter-composio.provider":"vault://workspace-secret/TWITTER_CONNECTION","mailchimp-composio.provider":"vault://workspace-secret/MAILCHIMP_CONNECTION"}' \
  --json
```

Review the plan before applying it. External social and email delivery remains approval-gated after installation.

## Research basis

The workflow follows current first-party guidance:

- Google Analytics recommends consistent campaign tagging and requires source, medium, and campaign for custom campaign URLs: <https://support.google.com/analytics/answer/10917952>
- The Google Analytics Data API describes `runReport` as the standard simple-report method and supports automated reporting: <https://developers.google.com/analytics/devguides/reporting/data/v1>
- Mailchimp Campaign Manager connects objectives, audiences, tracking, multichannel touchpoints, execution, and analysis: <https://mailchimp.com/help/about-campaign-manager/>
- Composio's documented Google Analytics, Twitter, and Mailchimp toolkits provide the exact provider action slugs used by this pack: <https://docs.composio.dev/toolkits/google_analytics>, <https://docs.composio.dev/toolkits/twitter>, and <https://docs.composio.dev/toolkits/mailchimp>

## Safety contract

- No raw secrets in manifests, docs, receipts, datasets, or commands checked into source.
- Social publishing and email delivery require approval; destructive tools are denied.
- Tracking parameters must not contain personal data.
- Reports distinguish observed evidence from inference and preserve attribution caveats.
