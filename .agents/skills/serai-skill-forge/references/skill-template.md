# Skill Template

```markdown
---
name: skill-slug
description: Use when future agents need to do X in Y context.
---

# Human Skill Name

## Trigger

Use this skill when ...

## Scope

- Workspace: ...
- Project: ...
- Surfaces: codex, claude-code, hermes, openclaw, mcp

## Required Context

- Context bundle: ...
- Memories/facts: ...
- Tools/integrations: ...
- Approval policy: ...

## Procedure

1. Fetch fresh Serai context.
2. Check policy before each meaningful tool call.
3. Execute the workflow through routed tools.
4. Record receipts and durable memory only when appropriate.
5. Close by proposing/updating a skill or recording `no_skill_reason`.

## Support Files

- references/: detailed notes, examples, and long procedures.
- templates/: reusable prompts, JSON payloads, or config templates.
- scripts/: executable helpers that future agents can run or inspect.
- assets/: static files required by the workflow.

## Verification

- ...

## Evidence Receipts

- receipt_id_here
```
