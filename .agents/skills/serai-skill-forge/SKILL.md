---
name: serai-skill-forge
description: Create or update receipt-backed Serai skills from durable agent workflows. Use at the end of every Serai-governed session, after repeated tool sequences or integration/repo workflows, after recovering from a non-obvious failure, or when a learned procedure should persist across sessions and platforms.
---

# Serai Skill Forge

## Overview

Serai skills are procedural memory. They preserve how to do work, what context to fetch, which tools to route through policy, which approval gates matter, and how to verify the result.

This skill is mandatory closeout for Serai sessions. The hub may surface a `skillForgeRecommendation` with `verdict: null`; the connected model decides whether to create, update, merge, or skip. The agent must either act on that recommendation with an authored skill/contribution or record an explicit `no_skill_reason`.

New authored bodies submitted through `hub_skill_save` (including the `hub_propose_skill` / `hub_add_skill` compatibility aliases) are staged as candidates; re-saving an existing skill preserves its status. Save calls do not supply the promotion-source evidence required by the bounded autonomous lane, so setting an autonomous activation mode alone does not activate a new save. Owner/admin approval still requires an authored body. The body-optional MCP compatibility path stages only a proposal, marked `evidence.bodyless: true`; supplying authored bytes later clears that marker.

## Forge Decision

Create or update a skill when the model decides the durable evidence warrants it. Strong signals include:

- the agent used a repeatable sequence of tools;
- the work crossed context, memory, receipts, approvals, integrations, or code;
- a non-obvious repo convention or product rule was learned;
- a failure was diagnosed and the recovery path should be reused;
- a human corrected the agent in a way future agents must remember;
- the hook profile says `skillEveryNToolCalls` has been reached.

Do not create a skill for a one-off answer, trivial formatting, private secrets, raw customer data, temporary workflow state, or an unverified guess.

If the lesson is about persona, tone, identity texture, or how the user wants the agent to feel across sessions, record a Soul evolution event instead of forcing it into a skill. Skills are procedures; Soul is optional persona continuity.

If no skill is created, the final receipt must include a short `no_skill_reason`.

## Hermes-Level Selection Policy

Prefer improving the skill graph over creating noisy one-off skills.

Decision order:

1. Update the currently loaded skill if it is relevant and the lesson changes its trigger, policy, procedure, or verification.
2. Update the closest existing umbrella skill when the workflow belongs to the same class of work.
3. Add a support file under `references/`, `templates/`, `scripts/`, or `assets/` when the lesson is too detailed for the main `SKILL.md`.
4. Create a new class-level umbrella skill only when no existing skill covers the workflow.
5. Record `no_skill_reason` when the session taught nothing reusable.

Good signals:

- user correction or workflow correction;
- non-obvious error recovery;
- repeated tool sequence with receipts;
- integration pattern or approval policy that future agents must reuse;
- loaded skill is stale, missing a step, or missing a verification rule;
- repo/project convention that prevents future mistakes.

Bad captures:

- transient dependency failures;
- raw command logs without a reusable procedure;
- negative claims like "X did not work" without recovery guidance;
- secrets, raw customer data, OAuth tokens, API keys, or copied `.mcp.json` content;
- broad facts that belong in memory instead of a procedural skill.

### The Update Ladder

Use this order before authoring:

1. Record `no_skill_reason` when the session taught no reusable procedure.
2. Update a relevant skill loaded in this session.
3. Find the closest existing umbrella with `hub_find_skill`, then read it with `hub_get_skill` and update it.
4. Put detail in `references/`, reusable starters in `templates/`, or repeatable actions in `scripts/`; add one line in `SKILL.md` that points to the support file.
5. Create a new class-level umbrella only when no loaded or existing skill covers the workflow.

Do not skip a rung because a new skill is easier to name.

### Skill-Name Anti-Patterns

A new skill name MUST NOT be:

- a pull request number or other task identifier;
- an error string;
- a feature codename;
- a library name by itself; or
- a `fix-X`, `debug-Y`, or `audit-Z-today` session artifact.

If the name only makes sense for today's task, fall back up the update ladder.

### Negative-Capture List

Never capture:

- environment-dependent failures;
- transient errors that resolved without a verified reusable recovery;
- one-off task narratives;
- negative claims about tools, which harden into refusals long after the tool is fixed; or
- unresolved failure sequences presented as reliable workflows that a future session will trust and repeat.

Capture only a verified procedure, correction, or recovery that future sessions should reuse.

### Memory Versus Skill

Memory records who the user is and what the situation is. Skills teach how to do this class of task. Put preference and workflow corrections in the skill body when they change the procedure; do not leave them only in memory.

## Required Evidence

A skill candidate needs evidence. Prefer source receipt IDs from the session:

- context fetch receipt;
- pre-tool approval or block receipt;
- post-tool execution receipt;
- memory write receipt;
- verification command receipt;
- human approval or correction receipt.

If receipts are missing in the skeleton phase, include the best available evidence in `evidence` and make the missing receipt explicit. Do not invent receipt IDs.

## Create Or Activate Skill

Use the hub first. The hub injects evidence, dedup context, and the write affordance; it does not decide. If a hook or context frame returns `skillForgeRecommendation`, read its `evidence`, `dedup`, and `howTo` blocks before acting.

Before following scaffold `howTo`, apply **The Update Ladder** and **Negative-Capture List** above.

CLI:

Scope is the hub's job, not yours: on a bound repository the CLI resolves workspace, project and
actor from `.serai/config.json` and the durable agent token. Never pass `--workspace`, `--project`
or `--actor` — an id in an example is an id a future agent believes is required.

```bash
hub skill-forge \
  --surface <surface> \
  --task "<task>" \
  --loadedSkill "serai-agent-bootstrap,serai-skill-forge" \
  --sourceReceipt "<receipt_a,receipt_b>" \
  --subject "<workflow summary>" \
  --forceSkill \
  --json

hub add-skill \
  --surface <surface> \
  --name "<skill name>" \
  --description "<what this teaches future agents>" \
  --reason "<why this skill is being created>" \
  --sourceReceipt "<receipt_a,receipt_b>" \
  --json
```

MCP (filesystem clients omit scope too; only a non-filesystem client supplies it):

```json
{"tool":"hub_evaluate_skill_forge","arguments":{"surface":"<surface>","task":"<task>","loadedSkillNames":["serai-skill-forge"],"workflowSummary":"<workflow summary>","sourceReceiptIds":["<receipt_a>"]}}
{"tool":"hub_propose_skill","arguments":{"name":"<skill name>","description":"<what this teaches future agents>","triggerReason":"<why this skill is being created>","draftContent":"<authored SKILL.md body>","sourceReceiptIds":["<receipt_a>"],"evidence":{}}}
```

### Saving a skill

`hub add-skill` above registers a bodyless candidate; bare `hub skill` is a read. To write the **body** — to the hub and to the installed
surface roots in one call — save it:

```bash
hub skill save <slug> --contentFile - --json
```

MCP: `hub_skill_save` with `slug` and `content`. Pass the authored `SKILL.md` body on stdin
(`--contentFile -`) or as a file path; the hub scans it for secrets and trust findings before it
becomes a revision, and a blocked body is parked rather than propagated. This replaces the old
`skill-install` → `sync-skills` two-step.

If the hub returns `must_read_similar`, read the inline `similar[].body` or call `hub_get_skill(skillId)`. Then choose explicitly:

- `create-new`: re-call `hub_propose_skill` with `acknowledgedSimilarSkillIds` and `dedupDecision:"create-new"`; the fork records `duplicateOf`.
- `update-existing`: call `hub_record_skill_contribution` against the similar skill.
- `abandon`: stop writing and, when available, dismiss the recommendation with a reason.

Then write a durable skill package when the agent has file access:

```bash
node .agents/skills/serai-skill-forge/scripts/create-serai-skill.mjs \
  --name "<skill name>" \
  --description "<what this teaches future agents>" \
  --trigger "<when future agents should use it>" \
  --workspace <workspaceId> \
  --project <projectId> \
  --actor <actorId> \
  --receipts "<receipt_a,receipt_b>"
```

Default output is `.agent-hub/skills/<slug>/`. Use `.agents/skills/<slug>/` only when the user explicitly asks for a repo-local Codex/Claude skill rather than a Serai runtime skill.

## Skill Content Contract

Every Serai skill must include:

- trigger: when to use it;
- negative trigger: "Not this skill" — name the sibling skill to load instead and give the one-clause test that separates them ("routing a governed tool call → serai-tools-and-policy");
- scope: workspace/global or project;
- required context: docs, memories, tools, integrations, approvals;
- procedure: the shortest reliable sequence future agents should follow;
- policy: gated actions, secrets boundary, and routed-tool requirements;
- verification: commands, checks, receipts, or human approval;
- exit criteria: how a future agent knows the skill is DONE — the observable end state, not the last step;
- evidence receipts: source receipt IDs or explicit placeholder if still missing.

Use specific verbs. Avoid motivational fluff. A future agent should be able to run the skill without asking what it means.

### Body budget

A skill body is loaded IN FULL by every session whose trigger matches, before that session has done any work, so size is a tax that compounds silently. It is enforced, in tokens estimated as `bytes / 4` over the body **after** frontmatter:

- target **3,000 characters** for a new body (advisory);
- over **2,000 tokens** (~8 KB): validation warns — it lands, and now costs every matching session;
- over **5,000 tokens** (~20 KB): validation REFUSES it.

Dated evidence, long worked examples, and per-incident gotchas belong in `references/`, not the body. Validation warns when lines carrying a campaign date, "proven on", "live-proven", "shipped 20xx", or "as of 20xx" exceed 10% of the non-blank body: they are true the day they are written and misleading a quarter later.

Frontmatter carries `name` and `description` (≤ 320 characters, aim at 160). Serai also reads `triggers` (skill hints match on it), `trigger`/`triggerReason`, `tags`, `relatedSkills` (or `related_skills`), `version` and `category`, and recognizes `allowed-tools`, `license`, `compatibility`, `metadata` and the Claude Code keys `model`, `argument-hint`, `disable-model-invocation`, `user-facing-name` (authority: `SKILL_KNOWN_FRONTMATTER_KEYS`). Validation warns on a missing `name`/`description` and on any other key.

## Package Validation

Before persisting or activating a skill, validate it through the hub when available.

CLI:

```bash
hub skill-validate --name "<skill name>" --description "<description>" --content "<markdown>" --json
```

MCP:

```json
{"tool":"hub_validate_skill_package","arguments":{"name":"<skill name>","description":"<description>","content":"<markdown>","supportFiles":[]}}
```

Validation must reject:

- unsafe names (over 64 characters after normalization, or not lowercase kebab-case);
- support files outside `references/`, `templates/`, `scripts/`, or `assets/`;
- path traversal;
- a support file over 1 MiB, or a procedure body over 100,000 characters;
- a body over the **5,000-token** budget (`SKILL_BODY_REJECT_TOKENS`). The only escape is the internal `allowOversizedBundle` validation option. Only the on-disk import paths pass it (`hub sync-skills` and the sync reconcile), for a file that already exists on disk, shipped bundle or not, and the import carries a `size-limit` warning instead of a refusal. Ordinary authoring is refused, and no skill can buy the escape by name. Separately, `hub skill-merge` does not take that option: it lands an oversized merge with a `size-limit` warning so the operator can trim it;
- secret-looking material.

It warns without refusing on a body over **2,000 tokens** (`SKILL_BODY_WARN_TOKENS`), dated-evidence lines over 10% of the non-blank body, a catalog description over 160 characters, a frontmatter `description` over 320, and a missing or unrecognized frontmatter key. Read the warnings before persisting: the next author pays for what you leave in.

## Update Existing Skill

Prefer updating an existing skill when the new lesson is a refinement of the same workflow. Create a new skill when the trigger, tool chain, risk boundary, or user intent is different.

When updating:

- preserve the old trigger unless it is wrong;
- add a new evidence receipt;
- change only the procedure that actually learned something;
- keep secrets out;
- leave deprecated steps marked as deprecated instead of silently deleting important history.

## Curation

Agent-created skills need lifecycle hygiene.

CLI:

```bash
hub skill-curation --json
```

MCP:

```json
{"tool":"hub_plan_skill_curation","arguments":{}}
```

Rules:

- human-authored, imported, hub-provided, and pinned skills are untouched;
- stale transitions can be automatic;
- archive transitions require approval and are reversible;
- deletion is never automatic;
- duplicate narrow skills should merge into an umbrella skill or move details into support files.

## Closeout

The final response must state:

- skill action: `created`, `updated`, or `none`;
- skill path or candidate ID;
- source receipts or `receipts_missing_reason`;
- `no_skill_reason` if no skill was created.

If a recommendation was shown but no skill was created, state the model's reason. Do not say the hub decided; the hub only recommended with `verdict: null`.

Persist that no-skill decision through the same CLI when a session id exists:

```bash
hub skill-forge \
  --session <session-id> \
  --surface <surface> \
  --noSkillReason "One-off scoped work; no reusable procedure emerged." \
  --json
```

When the host did not supply a session id, record that the lane could not rate skills on the Stop boundary instead: `hub hook-stop --surface <surface> --skillCloseoutUnavailable no_session_scope --json`. That is a closeout-unavailable record, not a no-skill verdict; `--noSkillReason` is reserved for a real reason (one sentence naming what was done and why it is not reusable, at least 20 characters). A lane that has a session but genuinely learned nothing reusable records that reason on the same boundary: `hub hook-stop --surface <surface> --noSkillReason "One-off scoped work; no reusable procedure emerged." --json`.

### The closeout contract, in one sentence

**The hub records the closeout it observed — which skills loaded, whether governed work followed —
so you owe no ratings call; correct it only when a skill misled you or was stale
(`hub skill rate <slug> misled` / `hub skill rate <slug> stale`, with your one-sentence reason), and
declare a genuine no-skill verdict with the `--noSkillReason` form above.**

That is the whole agent-facing contract. Three consequences worth stating plainly:

- **`helped` is never inferred and never owed.** The hub observes loads and the work that
  followed them; it does not convert that into a positive verdict, because the router loads
  `serai-agent-bootstrap` in every session and "loaded, then something executed" carries no
  information. A positive verdict needs user acceptance, a closeout citation, or a counterfactual
  evaluation — never a load plus an unrelated tool call.
- **`misled` and `stale` are the only signals you carry that the hub cannot see.** Spend the
  closeout on those and nothing else — with one optional exception below.
- **A repaired skill may ask for one verdict.** When the gardener repaired a skill and waits on
  ratings to confirm the repair, the Stop may name it once per session, and only if the hub saw
  you load it and do governed work after: `hub skill rate <slug> helped|neutral|misled|stale`. Answer
  only if you actually used it; skipping costs nothing and never blocks. After two asks about the
  same repair that got no verdict, the hub stops asking you about it (a new repair starts over).

The Stop boundary still accepts an explicit rating array (`--skillOutcomes` on the CLI, the
`skillOutcomes` field on MCP) and it takes precedence over the observed record. Prefer the one-verb
correction; reach for the array only when a transport gives you nothing else. Never rate a skill you
did not load.

Recording an application explicitly (`hub skill-apply`, `hub_record_skill_application`) remains
available for an operator or an audit replay that wants to bind a specific work receipt to a
specific skill; it is not part of the agent closeout and nothing asks you for it.

### Skill outcome verdicts (the explicit fallback)

A transport that hands you nothing but the Stop payload can still rate explicitly, and an explicit
rating outranks the observed record. The field is an **array of objects**, one per skill you actually
loaded and keyed by `slug` — never a map keyed by skill name, never free text:

```json
[{"slug":"serai-agent-bootstrap","outcome":"neutral"},{"slug":"serai-skill-forge","outcome":"misled","note":"named a flag that does not exist"}]
```

`outcome` is exactly one of `helped`, `neutral`, `misled`, `stale`, and `note` is optional (≤500
characters). Never rate a skill you did not load. Reach for this only when the one-verb correction is
unavailable — and remember the hub will never write `helped` for you, so claiming it is a claim you
own. On the direct CLI this form requires `--session <sessionId>`: a sessionless rating persists
unscoped, the once-per-session closeout check cannot see it, and the command rejects that shape. The
installed `--harness` hook reads `session_id` from the hook payload instead.

## References

- `references/skill-lifecycle.md`: status model and approval path.
- `references/skill-template.md`: minimal durable `SKILL.md` format.
- `scripts/create-serai-skill.mjs`: file generator for `.agent-hub/skills/<slug>/`.
