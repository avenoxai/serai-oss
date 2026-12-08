import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const clientPath = resolve(appRoot, "app/app/skills/skills-client.tsx");

describe("skills client source shape", () => {
  let source = "";

  beforeAll(async () => {
    source = await readFile(clientPath, "utf8");
  });

  it("renders Skill Forge cluster recommendations from the dashboard data", () => {
    // Bound through the scoped shadow (currentData) now that the page subscribes to live refetch.
    expect(source).toContain("currentData.forgeClusters");
    expect(source).toContain("cluster.recommendedAction");
    expect(source).toContain("cluster.observationCount");
    expect(source).toContain("cluster.sessionCount");
    expect(source).toContain("cluster.candidateName");
    expect(source).toContain("cluster.dismissed");
    expect(source).toContain("/api/skills/dismiss");
    expect(source).toContain("/api/skills/actions");
    expect(source).not.toContain("/api/skills/reviews");
  });

  it("renders skill improvement signals from the dashboard data", () => {
    expect(source).toContain("currentData.skillImprovementInbox");
    expect(source).toContain("Skill Signals");
    expect(source).toContain("improvementStatusFilter");
    expect(source).toContain("/api/skills/improvements/");
    expect(source).toContain("improvement.sourceKinds");
    expect(source).toContain("improvement.sources");
    expect(source).toContain("source.verification");
    expect(source).toContain("improvement.dismissReason");
    expect(source).toContain("Dismissal requires a reason.");
  });

  it("renders skill outcome effectiveness without default-score noise", () => {
    expect(source).toContain("effectiveness.hasOutcomeData");
    expect(source).toContain("no outcome data yet");
    expect(source).toContain("effectiveness.outcomes.helped");
    expect(source).toContain("effectiveness.evidence");
    expect(source).toContain("Last outcome");
  });

  it("links disabled workspace gardeners to settings", () => {
    expect(source).toContain("!gardener.enabled");
    expect(source).toContain("Gardener is disabled for this workspace.");
    expect(source).toContain('href="/settings"');
  });

  it("renders the gardener run-state card", () => {
    expect(source).toContain("Gardener Run");
    expect(source).toContain("gardenerRun.hasRun");
    expect(source).toContain("gardenerRun.recommendationCount");
    expect(source).toContain("Delegated repair task");
    expect(source).toContain("gardener has never run");
  });

  it("shows dashboard actions only for origins accepted by the server", () => {
    expect(source).toContain("isDashboardCuratableOrigin(skill.origin)");
    expect(source).toContain("hub_install_skill");
    expect(source).not.toContain('skill.origin !== "human" && (');
  });

  it("renders the no-skill closeout attribution from the adoption payload", () => {
    expect(source).toContain("currentData.skillAdoption.closeoutCompliance.attribution.noSkill");
    expect(source).toContain("attributionLabel");
    expect(source).toContain("no-skill ·");
  });

  it("renders session-exact loaded-to-applied and applied-to-rated conversions", () => {
    expect(source).toContain("currentData.skillAdoption.lifecycleCoverage.loadedToAppliedRate");
    expect(source).toContain("currentData.skillAdoption.lifecycleCoverage.appliedToRatedRate");
    expect(source).toContain("currentData.skillAdoption.lifecycleCoverage.appliedCheckpoints");
    expect(source).toContain("funnel.sessionlessOffers");
    expect(source).toContain("sessionless.ratingEvents");
  });

  it("renders sessionless offer evidence per source instead of one ambiguous number", () => {
    // The two feeders overlap once the ledger mirrors hook offers, so the tile must name which
    // family each count came from rather than printing a single unlabelled total.
    expect(source).toContain("funnel.sessionlessOffers.ledger");
    expect(source).toContain("funnel.sessionlessOffers.hookFallback");
    expect(source).toContain("hook-fallback");
  });

  it("surfaces closeout evidence excluded for having no session identity", () => {
    expect(source).toContain("closeoutCompliance.sessionlessEligible");
    expect(source).toContain("sessionless Stop rows excluded");
    expect(source).toContain("closeoutCompliance.sessionlessNoSkillCloseouts");
    expect(source).toContain("sessionless no-skill closeouts excluded");
  });

  it("renders reuse-after-change with insufficient-data as a first-class state", () => {
    // The core missing-signal exhaustiveness list pins REPORTING, not RENDERING: without this the
    // whole adoption tile could be dropped from the web surface and every gate would stay green.
    expect(source).toContain("Reuse after change");
    expect(source).toContain('currentData.skillAdoption.reuseAfterChange.status === "scored"');
    expect(source).toContain("currentData.skillAdoption.reuseAfterChange.reuseRate");
    expect(source).toContain("currentData.skillAdoption.reuseAfterChange.reusedSkills");
    expect(source).toContain("currentData.skillAdoption.reuseAfterChange.changedSkills");
    // insufficient-data is named, not collapsed into a blank cell or an invented zero.
    expect(source).toContain("insufficient data");
  });
});
