import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function functionSource(source: string, name: string): string {
  const start = source.indexOf(`function ${name}`);
  expect(start, `missing function ${name}`).toBeGreaterThanOrEqual(0);
  const nextExport = source.indexOf("\nexport ", start + `function ${name}`.length);
  return source.slice(start, nextExport === -1 ? undefined : nextExport);
}

describe("apps/web service-role write gates", () => {
  const triggerSource = readFileSync(new URL("../lib/dao/triggers.ts", import.meta.url), "utf8");
  const graphSource = readFileSync(new URL("../lib/dao/graph.ts", import.meta.url), "utf8");
  const skillSource = readFileSync(new URL("../lib/dao/skills.ts", import.meta.url), "utf8");

  it.each([
    ["registerTriggerRecord", triggerSource],
    ["recordInboundEventRecord", triggerSource],
    ["ingestHarnessRunReportRecord", triggerSource],
    ["applyGraphMutationRecord", graphSource],
    // F-WEB-SKILL-MUTATION-AUTH-WALL-001: the skills mutation DAOs must clear the same app-layer
    // write wall as the trigger/graph writers before touching tenant rows (RLS is a backstop, not
    // the boundary). The wall verifies membership + a write-capable seat via authorizeWebViewer.
    ["recordSkillForgeReview", skillSource],
    ["recordSkillRecommendationDismissal", skillSource],
    ["recordSkillCurationRun", skillSource],
    // The candidate lifecycle mutator (approve/edit/archive/restore) is the same class of write:
    // it flips durable candidate status and appends receipts/versions, so a read-only operator or
    // viewer seat must not reach it either.
    ["recordSkillCandidateAction", skillSource]
  ])("%s requires write-capable membership before durable mutations", (name, source) => {
    const body = functionSource(source, name);
    expect(body).toContain("authorizeWebViewer");
    expect(body).toContain("requireWrite: true");
  });

  // The wall must run BEFORE the DAO reads/writes any tenant table. Pin the ordering so a future
  // refactor cannot slip the read ahead of the authorization check.
  it.each([
    ["recordSkillForgeReview", "readSkillRecords"],
    ["recordSkillRecommendationDismissal", "readSkillRecords"],
    ["recordSkillCurationRun", "readSkillRecords"],
    ["recordSkillCandidateAction", "readSkillCandidateForAction"]
  ])("%s authorizes before the first tenant read (%s)", (name, firstRead) => {
    const body = functionSource(skillSource, name);
    const authAt = body.indexOf("authorizeWebViewer");
    const readAt = body.indexOf(firstRead);
    expect(authAt, `${name} must call authorizeWebViewer`).toBeGreaterThanOrEqual(0);
    expect(readAt, `${name} must call ${firstRead}`).toBeGreaterThanOrEqual(0);
    expect(authAt).toBeLessThan(readAt);
  });

  it.each([
    ["triggerDashboardRecord", triggerSource],
    ["graphSnapshotRecord", graphSource]
  ])("%s stays available to read-only viewers", (name, source) => {
    const body = functionSource(source, name);
    expect(body).toContain("authorizeWebViewer");
    expect(body).not.toContain("requireWrite: true");
  });
});
