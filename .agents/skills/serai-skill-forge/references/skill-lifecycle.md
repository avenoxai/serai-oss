# Serai Skill Lifecycle

Serai skills are generated from workflow evidence and staged by default. Owners can approve them manually, or opt a private lane into bounded autonomous activation with `skillActivationMode: autonomous` plus `skillForge.autonomyMode: auto_bounded`.

## Statuses

- `candidate`: proposed by an agent or background review but not active yet, usually because the scope is in the default staged mode, lacks authored body content, or lacks bounded promotion evidence.
- `draft`: edited into usable form.
- `testing`: being exercised against real or simulated sessions.
- `approved`: manually accepted intermediate state for owner-review workflows.
- `active`: included in context bundles and exported to agent surfaces.
- `deprecated`: kept for history but no longer recommended.
- `archived`: hidden from normal agent context.

## Source Of Truth

Receipts are the evidence base. A skill can cite memories and docs, but its proof should point at receipts from actual work.

## Forge Actions

- `update-loaded-skill`: patch the skill already in the agent context.
- `update-existing-skill`: patch the closest existing umbrella skill.
- `add-support-file`: keep `SKILL.md` compact and place long procedures, templates, scripts, or examples under an allowed support directory.
- `create-umbrella-skill`: create a new class-level skill when nothing existing fits.
- `record-no-skill`: write the explicit reason no durable procedure was learned.

## Promotion

Permissioned agents may create authored skills, but activation is staged unless a human approves it or the bounded private auto-promotion gate passes. The authored-body guard, duplicate-read handshake, outcome evidence, and succeeded-run attribution prevent blind activation.

## Curation

Serai keeps agent-created skills manageable with usage records.

- `active`: available for agents and eligible for patching.
- `stale`: still present, but should be reviewed before promotion or broad reuse.
- `archived`: hidden from normal agent context; recoverable.
- `pinned`: protected from automatic stale/archive transitions.

Human-authored, imported, hub-provided, and pinned skills are not automatically changed. Archive is approval-gated and reversible. Delete is not automatic.

## Secrets

Skills can mention required credentials by reference, such as `vault://supabase/github/demo`. Skills must not contain raw keys, tokens, passwords, OAuth refresh tokens, customer secrets, or copied `.mcp.json` contents.
