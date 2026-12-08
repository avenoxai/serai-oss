import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectTranscriptSkillLoads } from "../src/transcript-skills.js";

/**
 * Transcript-derived skill-load capture. Claude Code's native Skill tool fires no
 * PostToolUse, so the ONLY load evidence for in-conversation skill loads is the session
 * transcript JSONL — these pin the parser's honesty semantics (reported vs unobservable),
 * error handling, and the incremental-offset cache.
 */

const skillUseLine = (id: string, skill: string): string =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Skill", input: { skill } }] } });

const errorResultLine = (toolUseId: string): string =>
  JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: true, content: "skill not found" }] } });

const successResultLine = (toolUseId: string): string =>
  JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: toolUseId, content: "loaded" }] } });

const bashUseLine = (id: string): string =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "echo Skill" } }] } });

describe("collectTranscriptSkillLoads", () => {
  let dir: string;
  let transcript: string;
  let cacheDir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-transcript-skills-"));
    transcript = join(dir, "session.jsonl");
    cacheDir = join(dir, "cache");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("collects a successful native Skill load", () => {
    writeFileSync(transcript, `${skillUseLine("toolu_01", "serai-delegation")}\n`);
    const result = collectTranscriptSkillLoads(transcript);
    expect(result.reported).toBe(true);
    expect(result.slugs).toEqual(["serai-delegation"]);
  });

  it("excludes a Skill load whose tool_result errored in the same scan", () => {
    writeFileSync(
      transcript,
      [skillUseLine("toolu_ok", "serai-codex-fleet"), skillUseLine("toolu_bad", "missing-skill"), errorResultLine("toolu_bad"), ""].join("\n")
    );
    const result = collectTranscriptSkillLoads(transcript);
    expect(result.slugs).toEqual(["serai-codex-fleet"]);
  });

  it("retracts a cached Skill load when its error result arrives in a later scan", () => {
    writeFileSync(transcript, `${skillUseLine("toolu_late_error", "missing-skill")}\n`);
    expect(collectTranscriptSkillLoads(transcript, { cacheDir }).slugs).toEqual(["missing-skill"]);

    appendFileSync(transcript, `${errorResultLine("toolu_late_error")}\n`);
    expect(collectTranscriptSkillLoads(transcript, { cacheDir }).slugs).toEqual([]);
  });

  it("keeps a slug when only one of two matching cached loads later errors", () => {
    writeFileSync(
      transcript,
      `${skillUseLine("toolu_same_ok", "shared-skill")}\n${skillUseLine("toolu_same_bad", "shared-skill")}\n`
    );
    expect(collectTranscriptSkillLoads(transcript, { cacheDir }).slugs).toEqual(["shared-skill"]);

    appendFileSync(transcript, `${successResultLine("toolu_same_ok")}\n${errorResultLine("toolu_same_bad")}\n`);
    expect(collectTranscriptSkillLoads(transcript, { cacheDir }).slugs).toEqual(["shared-skill"]);
  });

  it("rescans a legacy v1 cache so later errors remain correlated", () => {
    writeFileSync(transcript, `${skillUseLine("toolu_v1", "legacy-pending-skill")}\n`);
    collectTranscriptSkillLoads(transcript, { cacheDir });
    const statePath = join(cacheDir, "transcript-skill-loads.json");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as {
      entries: Record<string, Record<string, unknown>>;
    };
    for (const entry of Object.values(state.entries)) {
      delete entry.confirmedSlugs;
      delete entry.pending;
    }
    writeFileSync(statePath, JSON.stringify({ version: 1, entries: state.entries }));

    appendFileSync(transcript, `${errorResultLine("toolu_v1")}\n`);
    expect(collectTranscriptSkillLoads(transcript, { cacheDir }).slugs).toEqual([]);
  });

  it("reports an EMPTY set (reported:true) for a readable transcript with no Skill calls", () => {
    writeFileSync(transcript, `${bashUseLine("toolu_b1")}\n`);
    const result = collectTranscriptSkillLoads(transcript);
    expect(result.reported).toBe(true);
    expect(result.slugs).toEqual([]);
  });

  it("reports unobservable (reported:false) when the transcript is absent", () => {
    const result = collectTranscriptSkillLoads(join(dir, "nope.jsonl"));
    expect(result.reported).toBe(false);
    expect(result.slugs).toEqual([]);
  });

  it("skips malformed lines and payload text that merely mentions Skill", () => {
    writeFileSync(
      transcript,
      ["{not json", JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "use the \"Skill\" tool" }] } }), skillUseLine("toolu_02", "exa-research"), ""].join("\n")
    );
    const result = collectTranscriptSkillLoads(transcript);
    expect(result.slugs).toEqual(["exa-research"]);
  });

  it("resumes from the persisted offset and keeps cumulative slugs across calls", () => {
    writeFileSync(transcript, `${skillUseLine("toolu_03", "first-skill")}\n`);
    const firstPass = collectTranscriptSkillLoads(transcript, { cacheDir });
    expect(firstPass.slugs).toEqual(["first-skill"]);
    const statePath = join(cacheDir, "transcript-skill-loads.json");
    expect(existsSync(statePath)).toBe(true);
    const offsetAfterFirst = (Object.values(JSON.parse(readFileSync(statePath, "utf8")).entries)[0] as { offset: number }).offset;
    expect(offsetAfterFirst).toBeGreaterThan(0);

    appendFileSync(transcript, `${skillUseLine("toolu_04", "second-skill")}\n`);
    const secondPass = collectTranscriptSkillLoads(transcript, { cacheDir });
    expect(new Set(secondPass.slugs)).toEqual(new Set(["first-skill", "second-skill"]));
    const offsetAfterSecond = (Object.values(JSON.parse(readFileSync(statePath, "utf8")).entries)[0] as { offset: number }).offset;
    expect(offsetAfterSecond).toBeGreaterThan(offsetAfterFirst);
  });

  it.each([
    ["emptied (the name survived, the content did not)", () => ""],
    ["cut short", (whole: string) => whole.slice(0, Math.floor(whole.length / 2))],
    ["removed", () => undefined]
  ])("degrades to a fresh full scan when the state file is %s, and rebuilds the same answer", (_label, tear) => {
    writeFileSync(
      transcript,
      [
        skillUseLine("toolu_ok", "kept-skill"),
        successResultLine("toolu_ok"),
        skillUseLine("toolu_bad", "missing-skill"),
        errorResultLine("toolu_bad"),
        skillUseLine("toolu_open", "pending-skill"),
        ""
      ].join("\n")
    );
    const statePath = join(cacheDir, "transcript-skill-loads.json");
    const before = collectTranscriptSkillLoads(transcript, { cacheDir });
    expect(new Set(before.slugs)).toEqual(new Set(["kept-skill", "pending-skill"]));
    const whole = readFileSync(statePath, "utf8");

    const torn = tear(whole);
    if (torn === undefined) rmSync(statePath);
    else writeFileSync(statePath, torn);

    // The errored load is not resurrected and nothing is double-counted by the rescan.
    const after = collectTranscriptSkillLoads(transcript, { cacheDir });
    expect(after.reported).toBe(true);
    expect(new Set(after.slugs)).toEqual(new Set(before.slugs));
    // The state file is whole again and resumes from the end, not from zero.
    const rebuilt = JSON.parse(readFileSync(statePath, "utf8")) as { version: number; entries: Record<string, { offset: number }> };
    expect(rebuilt.version).toBe(2);
    expect(Object.values(rebuilt.entries).map((entry) => entry.offset)).toEqual([Buffer.byteLength(readFileSync(transcript, "utf8"))]);
    expect(JSON.parse(whole).entries).toMatchObject(
      Object.fromEntries(Object.entries(rebuilt.entries).map(([key, entry]) => [key, { offset: entry.offset }]))
    );
  });

  it("catches up over several fires when a lost state meets a transcript larger than one fire's budget", () => {
    const lines = Array.from({ length: 6 }, (_unused, index) => skillUseLine(`toolu_${index}`, `skill-${index}`));
    writeFileSync(transcript, `${lines.join("\n")}\n`);
    const budget = { cacheDir, maxBytesPerPass: 64 * 1024, maxPasses: 32 };
    expect(collectTranscriptSkillLoads(transcript, budget).slugs).toHaveLength(6);
    rmSync(join(cacheDir, "transcript-skill-loads.json"));

    // Pad the file past a single one-pass fire (64 KiB) with lines that each fit inside a pass.
    const padding = `${JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "x".repeat(30 * 1024) }] } })}\n`;
    appendFileSync(transcript, padding.repeat(3));
    appendFileSync(transcript, `${skillUseLine("toolu_late", "late-skill")}\n`);

    const firstFire = collectTranscriptSkillLoads(transcript, { cacheDir, maxBytesPerPass: 64 * 1024, maxPasses: 1 });
    expect(firstFire.reported).toBe(true);
    expect(firstFire.slugs).not.toContain("late-skill");
    expect(firstFire.slugs).toHaveLength(6);

    const caughtUp = collectTranscriptSkillLoads(transcript, budget);
    expect(new Set(caughtUp.slugs)).toEqual(new Set([...lines.map((_line, index) => `skill-${index}`), "late-skill"]));
  });

  it("stages the state file under a name no other hook process with this process id can share", () => {
    mkdirSync(cacheDir, { recursive: true });
    // The name the state used to stage under: one per process id.
    const pidOnlyStaging = join(cacheDir, `transcript-skill-loads.json.tmp-${process.pid}`);
    writeFileSync(pidOnlyStaging, "another hook's staging bytes");
    writeFileSync(transcript, `${skillUseLine("toolu_01", "serai-delegation")}\n`);

    expect(collectTranscriptSkillLoads(transcript, { cacheDir }).slugs).toEqual(["serai-delegation"]);

    expect(readFileSync(pidOnlyStaging, "utf8")).toBe("another hook's staging bytes");
    expect(readdirSync(cacheDir).sort()).toEqual([
      "transcript-skill-loads.json",
      `transcript-skill-loads.json.tmp-${process.pid}`
    ]);
  });

  it("rescans from zero when the transcript shrank below the stored offset (rotation)", () => {
    writeFileSync(transcript, `${skillUseLine("toolu_05", "old-session-skill")}\n${bashUseLine("toolu_b2")}\n`);
    collectTranscriptSkillLoads(transcript, { cacheDir });
    // Rotated: a NEW shorter transcript at the same path from a different conversation.
    writeFileSync(transcript, `${skillUseLine("toolu_06", "new-session-skill")}\n`);
    const result = collectTranscriptSkillLoads(transcript, { cacheDir });
    expect(result.slugs).toEqual(["new-session-skill"]);
  });

  it("rescans and clears stale slugs after a same-size replacement", () => {
    const original = `${skillUseLine("toolu_10", "old-session-skill")}\n`;
    const replacement = `${skillUseLine("toolu_11", "new-session-skill")}\n`;
    expect(replacement.length).toBe(original.length);
    writeFileSync(transcript, original);
    collectTranscriptSkillLoads(transcript, { cacheDir });

    writeFileSync(transcript, replacement);
    const result = collectTranscriptSkillLoads(transcript, { cacheDir });

    expect(result.slugs).toEqual(["new-session-skill"]);
  });

  it("rescans and clears stale slugs after a larger replacement", () => {
    writeFileSync(transcript, `${skillUseLine("toolu_12", "old-session-skill")}\n`);
    collectTranscriptSkillLoads(transcript, { cacheDir });

    writeFileSync(
      transcript,
      `${skillUseLine("toolu_13", "new-session-skill")}\n${bashUseLine("toolu_larger_padding")}\n`
    );
    const result = collectTranscriptSkillLoads(transcript, { cacheDir });

    expect(result.slugs).toEqual(["new-session-skill"]);
  });

  it("leaves a partial trailing line (mid-write) unconsumed until it completes", () => {
    writeFileSync(transcript, skillUseLine("toolu_07", "half-written-skill"));
    const partial = collectTranscriptSkillLoads(transcript, { cacheDir });
    expect(partial.slugs).toEqual([]);
    appendFileSync(transcript, "\n");
    const complete = collectTranscriptSkillLoads(transcript, { cacheDir });
    expect(complete.slugs).toEqual(["half-written-skill"]);
  });

  it("honors the per-call pass budget and finishes the scan on the next call", () => {
    // The per-pass byte budget floors at 64KiB, so pad the middle with >64KiB of filler
    // lines: one single-pass call cannot reach EOF, the follow-up multi-pass call can.
    const filler = Array.from({ length: 700 }, (_, index) => bashUseLine(`toolu_fill_${index}`).padEnd(120, " ")).join("\n");
    writeFileSync(transcript, [skillUseLine("toolu_08", "early-skill"), filler, skillUseLine("toolu_09", "late-skill"), ""].join("\n"));
    const first = collectTranscriptSkillLoads(transcript, { cacheDir, maxBytesPerPass: 1, maxPasses: 1 });
    expect(first.slugs).toEqual(["early-skill"]);
    const second = collectTranscriptSkillLoads(transcript, { cacheDir, maxBytesPerPass: 1, maxPasses: 32 });
    expect(new Set(second.slugs)).toEqual(new Set(["early-skill", "late-skill"]));
  });
});
