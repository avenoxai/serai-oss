import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// PanelConnectAgent (~28KB / 726 lines — the heaviest client file) was statically imported into
// PanelAutoClaim, which renders eagerly on the post-login hub home, agents, and setup-wizard routes.
// Guard that it stays code-split so it can't drift back into those routes' initial chunk.
const autoClaim = readFileSync(
  fileURLToPath(new URL("../components/panels/panel-auto-claim.tsx", import.meta.url)),
  "utf8"
);

describe("bundle: PanelConnectAgent is lazy-loaded", () => {
  it("defers the panel via next/dynamic with ssr:false and a loading placeholder", () => {
    expect(autoClaim).toContain('import dynamic from "next/dynamic"');
    expect(autoClaim).toContain("const PanelConnectAgent = dynamic(");
    expect(autoClaim).toContain("ssr: false");
    expect(autoClaim).toContain("loading:");
  });

  it("no longer statically imports the panel into the wrapper's chunk", () => {
    expect(autoClaim).not.toContain('import { PanelConnectAgent } from "./panel-connect-agent"');
  });

  it("mounts the heavy panel only for a claim code or explicit connect intent", () => {
    expect(autoClaim).toContain("if (claimCode) setShowPanel(true)");
    expect(autoClaim).toContain("if (!showPanel)");
    expect(autoClaim).toContain("Connect agent");
    expect(autoClaim).toContain("setShowPanel(true)");
  });
});
