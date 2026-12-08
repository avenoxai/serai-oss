import { describe, expect, it } from "vitest";

import { isNoiseSkillCandidateName, slugifySkillName } from "../src/skills.js";

/**
 * FORGE-NOISE-0925 — the name shapes a proposed NEW skill must never take.
 *
 * On 2026-09-25 the production gardener projected 25 Forge clusters into the skill inbox, and the
 * Stop line told every session to run `hub skill save posttooluse-tool-bash --contentFile -`. Every
 * one of those names was a hook event, a tool name or pasted prompt text, which the Skill Forge
 * naming rules forbid (no tool names, no task ids, no session artifacts). These are the live names
 * verbatim, so the guard is pinned against the data that actually leaked, not a paraphrase of it.
 */
const LIVE_NOISE_NAMES_2026_09_25 = [
  "posttooluse",
  "posttooluse-tool-bash",
  "posttooluse-tool-edit",
  "posttooluse-tool-skill",
  "posttooluse-tool-webfetch",
  "posttooluse-tool-clocksleep",
  "posttooluse-tool-mcp-serai-hub-find-tools",
  "posttooluse-tool-mcp-plugin-mem0-mem0-add-memory",
  "posttooluse-tool-collaborationsend-message",
  "posttooluse-tool-collaborationwait-agent",
  "posttooluse-tool-request-user-input-async",
  "precompact",
  "stop",
  "stop-session-tools-bash-edit-read",
  "stop-session-tools-bash-read-hub-hook-sessionstart",
  "stop-session-tools-write-edit-hub-hook-posttooluse",
  "stop-session-tools-bash-hub-evaluate-skill-forge-hub-hook-userpromptsubm",
  "userpromptsubmit-task-continue",
  "userpromptsubmit-task-round-3-for-review-lane-sample-module-campaign-010",
  "userpromptsubmit-task-task-notification-task-id-5eb46cb8bd2e53483-task-i",
  "userpromptsubmit-task-task-notification-task-id-5e0b3813b5fd4cf65-task-i",
  "userpromptsubmit-task-task-notification-task-id-5eb02d17f1815b859-task-i",
  "userpromptsubmit-task-task-notification-task-id-bq4x7zk2c-task-id-tool-u",
  "userpromptsubmit-task-task-notification-task-id-b8n3wy5ma-task-id-tool-u",
  "userpromptsubmit-task-you-are-a-review-agent-the-full-instructions-follo"
] as const;

/** Real skill names (and the existing Stop-line fixtures) that must keep passing. */
const LEGITIMATE_NAMES = [
  "serai-release-deploy",
  "supabase-migration-review",
  "serai-skill-forge",
  "serai-agent-bootstrap",
  "serai-omp-fleet",
  "Deploy Gate Recovery",
  "run-focused-tests-typecheck-build-then-commit",
  "update-serai-skill-forge-closeout-procedure",
  "repeatable release verification",
  "shared cross actor deploy verify harden pnpm.test",
  "stop-the-line-incident-review",
  "gpt-6-astra-lane-launch",
  "sha256-receipt-verification",
  "python3-packaging",
  "oauth2-token-rotation",
  "python311-migration",
  "1password-vault-sync",
  "q3-2026-planning",
  "mcp-server-authoring",
  "notification-routing",
  "alpha skill"
] as const;

describe("isNoiseSkillCandidateName", () => {
  it.each(LIVE_NOISE_NAMES_2026_09_25)("refuses the live 2026-09-25 inbox name %s", (name) => {
    expect(isNoiseSkillCandidateName(name)).toBe(true);
  });

  it.each(LEGITIMATE_NAMES)("accepts the legitimate name %s", (name) => {
    expect(isNoiseSkillCandidateName(name)).toBe(false);
  });

  it.each([
    ["the hook summary a PostToolUse observation carries", "PostToolUse · tool Bash"],
    ["the hook summary a Stop observation carries", "Stop · session tools Bash, Edit, Read"],
    ["a bare Stop event", "Stop"],
    ["a Stop summary with a task", "Stop · task harden observation summaries"],
    ["the pre-separator legacy Stop summary", "Stop task harden observation summaries session tools pnpm.test"],
    ["a PreCompact summary", "PreCompact · session tools Bash"],
    ["a UserPromptSubmit prompt", "UserPromptSubmit · task continue"],
    ["a PreToolUse summary", "PreToolUse · tool Write"],
    ["a SessionStart summary", "SessionStart · task bootstrap current repo"]
  ])("refuses %s before it is slugged", (_label, summary) => {
    expect(isNoiseSkillCandidateName(summary)).toBe(true);
  });

  it.each([
    ["a task-notification envelope", "<task-notification><task-id>bz5epy7xw</task-id><summary>done</summary></task-notification>"],
    ["a tool-use id envelope", "result for tool-use-id toolu 42"],
    ["a system reminder", "<system-reminder>the date changed</system-reminder>"],
    ["a pasted lane prompt", "You are a review agent. The full instructions follow."]
  ])("refuses harness or prompt text: %s", (_label, text) => {
    expect(isNoiseSkillCandidateName(text)).toBe(true);
  });

  it.each([
    ["a 17-character hex task id", "resume-5eb46cb8bd2e53483"],
    ["a 9-character background task id", "watch-bq4x7zk2c-output"],
    ["a git sha", "revert-891b65ca7"],
    ["a migration version", "apply-20260921000300"],
    ["a pull request number", "land-pr-1234"],
    ["an issue number", "issue-42-follow-up"],
    ["the fingerprint fallback name", "Discovered workflow 3f2a9c1b7e4d"],
    // Live: a persisted create-umbrella-skill cluster carries exactly this fallback name.
    ["a letter-led hex fingerprint", "Discovered workflow fd0728912308"],
    ["a digit-led hex fingerprint", "Discovered workflow 0728912308fd"]
  ])("refuses a name carrying a task or run identifier: %s", (_label, name) => {
    expect(isNoiseSkillCandidateName(name)).toBe(true);
  });

  // The pre-2026-06-12 hook summary templates. Aggregation suppresses them as low-signal, but a
  // persisted live cluster (24 observations / 24 sessions) still carries this name.
  it.each([
    "session-stopped-for-untitled-task",
    "Prompt submitted for untitled task",
    "Tool result recorded for Bash",
    "Session compacted for untitled task"
  ])("refuses the legacy hook template name %s", (name) => {
    expect(isNoiseSkillCandidateName(name)).toBe(true);
  });

  // Review F9: the misled/stale rating correction observation summarizes as
  // `Skill rated <outcome> for <slug>` (skill-forge/usage.ts), a session-artifact shape.
  it.each(["Skill rated misled for serai-skill-forge", "skill-rated-stale-for-serai-omp-fleet"])(
    "refuses the rating-correction summary %s",
    (name) => {
      expect(isNoiseSkillCandidateName(name)).toBe(true);
    }
  );

  it("still accepts a skill about ratings", () => {
    expect(isNoiseSkillCandidateName("skill-rating-drought-alarm")).toBe(false);
  });

  it.each(["Bash", "Edit", "Read", "Write", "WebFetch", "apply_patch", "Skill", "mcp__serai__hub_find_tools"])(
    "refuses the bare tool name %s",
    (name) => {
      expect(isNoiseSkillCandidateName(name)).toBe(true);
    }
  );

  it.each(["", "   ", "---", "·"])("refuses a name with no letters or digits (%j)", (name) => {
    expect(isNoiseSkillCandidateName(name)).toBe(true);
  });

  it("judges the slug the install path would use, so casing and punctuation cannot smuggle a shape past it", () => {
    for (const name of LIVE_NOISE_NAMES_2026_09_25) {
      const disguised = name.toUpperCase().replace(/-/g, " · ");
      expect(slugifySkillName(disguised)).toBe(name);
      expect(isNoiseSkillCandidateName(disguised)).toBe(true);
    }
  });
});
