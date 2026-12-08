import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  checkExtensionReadiness,
  computeConnectorVerificationStatus,
  installExtension
} from "../src/index.js";
import type { HubDataset, WorkspaceExtensionInstall } from "../src/types.js";

// PRD operator-activation-loop E2 (E2.A4/A5): connector credential-health-over-time.
// ConnectorReadiness gains a verificationStatus derived lazily on read from persisted
// timestamps + credential presence — so an operator sees a stale connector before a run
// fails. No network probe; the status is computed, never a probe-response payload.

const WS = "ws_demo";
const NOW = "2026-06-16T12:00:00.000Z";
const PAST = "2026-06-15T12:00:00.000Z";
const FUTURE = "2026-06-17T12:00:00.000Z";

function patchInstall(dataset: HubDataset, installId: string, patch: Partial<WorkspaceExtensionInstall>) {
  const install = dataset.extensionInstalls.find((i) => i.id === installId)!;
  Object.assign(install, patch);
}

describe("computeConnectorVerificationStatus (E2.A4)", () => {
  it("needs_credentials takes precedence over every other signal", () => {
    expect(
      computeConnectorVerificationStatus({ needsCredentials: true, failed: true, nextVerificationDue: PAST, now: NOW })
    ).toBe("needs_credentials");
  });

  it("a recorded failure beats a stale window", () => {
    expect(computeConnectorVerificationStatus({ failed: true, nextVerificationDue: PAST, now: NOW })).toBe("failed");
  });

  it("is stale once now passes next_verification_due", () => {
    expect(computeConnectorVerificationStatus({ nextVerificationDue: PAST, now: NOW })).toBe("stale");
  });

  it("is verified within the verification window", () => {
    expect(computeConnectorVerificationStatus({ nextVerificationDue: FUTURE, now: NOW })).toBe("verified");
  });

  it("is verified when no verification is scheduled and credentials are present", () => {
    expect(computeConnectorVerificationStatus({ now: NOW })).toBe("verified");
  });

  it("does not crash on a malformed next_verification_due (treats it as not-due)", () => {
    expect(computeConnectorVerificationStatus({ nextVerificationDue: "not-a-date", now: NOW })).toBe("verified");
  });
});

describe("checkExtensionReadiness — verification health (E2.A4)", () => {
  it("renders needs_credentials when a required credential ref is missing", () => {
    const dataset = createDemoDataset();
    // ext_install_local_mcp_missing has no creds though its catalog requires a token.
    const readiness = checkExtensionReadiness({
      dataset,
      workspaceId: WS,
      installId: "ext_install_local_mcp_missing",
      checkedAt: NOW
    });
    expect(readiness.status).toBe("needs_credentials");
    expect(readiness.verificationStatus).toBe("needs_credentials");
  });

  it("renders stale when last_verified_at is older than next_verification_due", () => {
    const dataset = createDemoDataset();
    patchInstall(dataset, "ext_install_native", { lastVerifiedAt: "2026-06-14T12:00:00.000Z", nextVerificationDue: PAST });
    const readiness = checkExtensionReadiness({ dataset, workspaceId: WS, installId: "ext_install_native", checkedAt: NOW });
    expect(readiness.verificationStatus).toBe("stale");
    // The persisted timestamps pass through to the readiness record for the UI.
    expect(readiness.nextVerificationDue).toBe(PAST);
    expect(readiness.lastVerifiedAt).toBe("2026-06-14T12:00:00.000Z");
  });

  it("renders verified when recently confirmed and within the window", () => {
    const dataset = createDemoDataset();
    patchInstall(dataset, "ext_install_native", { lastVerifiedAt: NOW, nextVerificationDue: FUTURE });
    const readiness = checkExtensionReadiness({ dataset, workspaceId: WS, installId: "ext_install_native", checkedAt: NOW });
    expect(readiness.verificationStatus).toBe("verified");
  });

  it("renders failed when a prior probe recorded a hard failure", () => {
    const dataset = createDemoDataset();
    patchInstall(dataset, "ext_install_native", { verificationStatus: "failed", nextVerificationDue: FUTURE });
    const readiness = checkExtensionReadiness({ dataset, workspaceId: WS, installId: "ext_install_native", checkedAt: NOW });
    expect(readiness.verificationStatus).toBe("failed");
  });
});

describe("connector health — secret discipline (E2.A5)", () => {
  it("a web/native install stores only vault:// credential refs (raw secret blocked, nothing persisted)", () => {
    const dataset = createDemoDataset();
    const before = dataset.extensionInstalls.length;
    const result = installExtension({
      dataset,
      workspaceId: WS,
      actorId: "agent_codex",
      catalogEntryId: "ext_cat_github_composio",
      credentialRefs: { provider: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }
    });
    // Blocked with a vault:// reason, and crucially NO install row carrying the raw secret.
    expect(result.decision).toBe("block");
    expect(result.reason).toMatch(/vault:\/\//);
    expect(result.resource).toBeUndefined();
    expect(dataset.extensionInstalls.length).toBe(before);
  });

  it("accepts a vault:// credential ref", () => {
    const dataset = createDemoDataset();
    const result = installExtension({
      dataset,
      workspaceId: WS,
      actorId: "agent_codex",
      catalogEntryId: "ext_cat_github_composio",
      credentialRefs: { provider: "vault://supabase/github/test" }
    });
    expect(result.decision).toBe("allow");
    expect(result.resource?.credentialRefs.provider).toBe("vault://supabase/github/test");
  });

  it("derives verification status from timestamps alone — never a probe response", () => {
    // The function has no probe-payload parameter: a health-check cannot persist a
    // response into verification history. Status is a pure function of timestamps.
    expect(computeConnectorVerificationStatus({ nextVerificationDue: PAST, now: NOW })).toBe("stale");
    expect(computeConnectorVerificationStatus({ nextVerificationDue: FUTURE, now: NOW })).toBe("verified");
  });
});
