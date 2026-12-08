# Lane W0-A — closeout-point-read

## Mission
Kill the stop-hook closeout re-fire loop: make closeout enforcement state a point-read keyed by session, and make the debt payable by ANY compliant rating — including local-only skills.

## Evidence (read these first, in the MAIN checkout)
- `reports/recon-usability-v1/agent-feedback-2026-07-14-dogfood-session.md` — full verified root cause (D1/D2/D3).
- Production facts: hook_events holds tens of thousands of rows vs `REFRESH_EVENT_WINDOW = 2000` (`packages/core/src/supabase/refresh-config.ts:29`, fetch at `packages/core/src/supabase-store.ts:4683-4690`); one observed session (call it `00000000-0000-4000-8000-0000000000a1`) carries TWO `closeoutEnforcement:"blocked"` markers hours apart with all scope fields identical; a second session re-blocked minutes apart; `skill_outcome_events` has ZERO rows for the first session despite repeated compliant `hub hook-stop --session ... --skillOutcomes` submissions (exit 0) because `stripLocalOutcomePersistence` (`apps/cli/src/local-skill-outcome-overlay.ts`) drops every `local_outcome_*` record/event before persistence.

## Design (locked — implement as specified)

1. **New core type + store seam: session closeout signals.** In `packages/core/src/skill-closeout-enforcement.ts` define:
   ```ts
   export interface SessionCloseoutSignals {
     authoritative: boolean;          // false when the lookup failed/timed out
     blockedMarkerPresent: boolean;   // any hook event for this session carrying closeoutEnforcement:"blocked"
     satisfiedMarkerPresent: boolean; // any hook event for this session carrying closeoutEnforcement:"satisfied"
     ratedOutcomesPresent: boolean;   // any skill_outcome_events row for this session
   }
   ```
   Key on `(workspaceId, sessionId)` only — a real session uuid belongs to one agent, and dropping actor/surface from the point-read also fixes the manual-CLI surface-default mismatch class. When `sessionId` is undefined there are no signals (current behavior stands).

2. **`resolveCloseoutBlockDecision` accepts optional `sessionSignals?: SessionCloseoutSignals`.** When provided AND `authoritative`:
   - `blockedMarkerPresent || satisfiedMarkerPresent || ratedOutcomesPresent` → `{ blocked: false }` (checked before the loaded-skills scan; the windowed-snapshot scan remains as fallback when signals are absent or non-authoritative).
   - Loaded-skill detection is unchanged (snapshot + payload).
   When absent/non-authoritative: exact current behavior (fail-open to the snapshot scan; a lookup failure must never CAUSE a block).

3. **New "satisfied" marker.** Alongside `CLOSEOUT_ENFORCEMENT_BLOCKED`, add `CLOSEOUT_ENFORCEMENT_SATISFIED = "satisfied"`. In the Stop/PreCompact evaluation path (`apps/cli/src/harness-hook-core.ts` and the shared evaluation it calls), when a hook event's evaluation applied ≥1 skill outcome (`skillOutcomesApplied > 0` — overlay-only counts) OR recorded a skill-forge closeout (no_skill_reason or forge action), stamp `closeoutEnforcement: "satisfied"` on the persisted hook event metadata (never overwrite an existing `"blocked"` value on the SAME event — a blocked event is not satisfied). This is what makes the debt payable by local-only skill ratings (D2) and by the manual `hub hook-stop --session <id>` path regardless of surface.

4. **Supabase point-read implementation.** Add a keyed read on the store used by the CLI hook path (follow how `selectRecentEventRows` reaches the client, but as targeted selects): `hook_events` filtered `workspace_id = ? AND session_id = ? AND metadata->>'closeoutEnforcement' IN ('blocked','satisfied')` limit 1 per marker (or one select distinguishing values), and `skill_outcome_events` filtered `workspace_id = ? AND session_id = ?` limit 1. Wrap in try/catch → `authoritative: false` on any error/timeout. In-memory/JSONL backends: compute from the full in-process dataset (they hold everything; trivially authoritative). Wire the harness Stop path (`harness-hook-core.ts` around line 1380) to fetch signals before `resolveCloseoutBlockDecision` and pass them in.

5. **Remediation text.** In the block reason (skill-closeout-enforcement.ts:297-302), keep the prescribed command and preserve the once-per-session contract. An authoritative prior blocked marker, satisfied marker, or rating/closeout prevents the checkpoint from repeating for that session; the message must not claim that an already-recorded blocked marker keeps re-firing.

6. **Do NOT change** `stripLocalOutcomePersistence` itself (local outcomes staying out of the durable skill tables is deliberate) — the satisfied marker is the durable evidence instead.

## OWNS
- `packages/core/src/skill-closeout-enforcement.ts`
- `packages/core/test/skill-closeout-enforcement.test.ts` (or the existing test file for this module — extend it)
- `apps/cli/src/harness-hook-core.ts` (Stop-path closeout section ONLY — sibling W1-A will later touch SessionStart injection; stay out of injection code)
- `apps/cli/src/local-skill-outcome-overlay.ts` (read; only touch if stamping requires a hook — prefer not)
- New store-seam code: whatever file the point-read naturally lives in near the hook store path; if it must live in `packages/core/src/supabase-store.ts` or a supabase/ module, keep the addition append-style and self-contained.
- Tests for the point-read (in-memory + supabase-double).

## APPEND-ONLY shared (allowOverlap declared): `packages/core/src/index.ts` barrel (if you export new types).

## DO-NOT-TOUCH
- `apps/cli/src/handlers/delegation.ts`, hydration diets beyond what the point-read strictly needs (lane W0-B owns delegation/hydration).
- `packages/core/src/harness-enforcement.ts` (lane W1-B owns it).
- Dispatch/error-envelope files (lane W0-C owns them).

## Required tests (regression-first)
1. Marker evicted from window: dataset WITHOUT the blocked-marker event, signals report `blockedMarkerPresent: true` → not blocked. (This is the evicted-marker scenario from the evidence above — name the test after it.)
2. Local-only ratings: loaded skills present, zero skillOutcomeEvents in dataset, signals `satisfiedMarkerPresent: true` → not blocked.
3. Signals non-authoritative → identical decision to today's snapshot-only behavior (matrix: with/without in-window marker, with/without outcome events).
4. Signals must never cause a block that snapshot behavior wouldn't (fail-open direction pinned).
5. Satisfied-marker stamping: Stop with skillOutcomesApplied>0 (overlay-only) persists `closeoutEnforcement:"satisfied"`; a blocked event never gets rewritten to satisfied.
6. Point-read seam: supabase double asserts exact filters (workspace_id, session_id, metadata key) and limit; timeout → authoritative:false.

## Gate
Targeted vitest for touched files + `pnpm --filter @serai/core exec tsc --noEmit -p .` + `pnpm --filter @serai/cli exec tsc --noEmit -p .` (pipefail).
