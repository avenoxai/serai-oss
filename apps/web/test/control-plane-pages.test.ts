import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("control-plane client pages", () => {
  it("renders an unavailable state instead of healthy empty panels on the agents page", () => {
    const source = readFileSync(new URL("../app/app/agents/page-client.tsx", import.meta.url), "utf8");

    expect(source).toContain("if (query.isError)");
    expect(source).toContain('title="Live state unavailable"');
    expect(source).toContain("dataStateFromThrown(query.error)");
    expect(source.indexOf("if (query.isError)")).toBeLessThan(source.indexOf("const { overview, delegationInbox }"));
    expect(source).toContain("<PanelIntegrationRouter");
  });
});
