import { describe, expect, it } from "vitest";
import {
  buildAgentClaimUrl,
  claimCodeFromHash,
  consumeAgentClaimCodeFromHref,
  stripAgentClaimCodeFromPath
} from "../lib/agent-claim-url";

describe("agent claim URL helpers", () => {
  it("builds fragment-based claim URLs so the one-time code is not sent to the server", () => {
    expect(buildAgentClaimUrl("https://app.serai.run/", "SERAI-AB23-CD45-EF67")).toBe(
      "https://app.serai.run/agents#code=SERAI-AB23-CD45-EF67"
    );
  });

  it("reads the one-time claim code from the URL fragment", () => {
    expect(claimCodeFromHash("#code=SERAI-AB23-CD45-EF67")).toBe("SERAI-AB23-CD45-EF67");
    expect(claimCodeFromHash("#?code=SERAI-AB23-CD45-EF67")).toBe("SERAI-AB23-CD45-EF67");
    expect(claimCodeFromHash("#overview")).toBeNull();
  });

  it("strips agent claim codes from query strings and fragments", () => {
    expect(stripAgentClaimCodeFromPath("/agents?code=SERAI-AB23-CD45-EF67&tab=connect")).toBe(
      "/agents?tab=connect"
    );
    expect(stripAgentClaimCodeFromPath("/agents/?code=SERAI-AB23-CD45-EF67")).toBe("/agents/");
    expect(stripAgentClaimCodeFromPath("/app/agents#code=SERAI-AB23-CD45-EF67&tab=connect")).toBe(
      "/app/agents#tab=connect"
    );
    expect(stripAgentClaimCodeFromPath("/command-center?code=SERAI-AB23-CD45-EF67&tab=connect")).toBe(
      "/command-center?tab=connect"
    );
    expect(stripAgentClaimCodeFromPath("/app/command-center#code=SERAI-AB23-CD45-EF67")).toBe(
      "/app/command-center"
    );
    expect(stripAgentClaimCodeFromPath("/war-room?code=not-a-claim")).toBe(
      "/war-room?code=not-a-claim"
    );
  });

  it("consumes only fragment claim codes while still scrubbing legacy query codes", () => {
    expect(
      consumeAgentClaimCodeFromHref("https://app.serai.run/agents?code=SERAI-QUERY#code=SERAI-HASH")
    ).toEqual({
      claimCode: "SERAI-HASH",
      scrubbedPath: "/agents"
    });
    expect(
      consumeAgentClaimCodeFromHref("https://app.serai.run/agents?code=SERAI-QUERY&tab=connect")
    ).toEqual({
      claimCode: null,
      scrubbedPath: "/agents?tab=connect"
    });
    expect(
      consumeAgentClaimCodeFromHref("https://app.serai.run/command-center#code=SERAI-HASH")
    ).toEqual({
      claimCode: "SERAI-HASH",
      scrubbedPath: "/command-center"
    });
  });
});
