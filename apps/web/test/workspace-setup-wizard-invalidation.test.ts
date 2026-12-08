import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The setup payload was folded into the command-center dashboard envelope; no FE component subscribes
// to the workspace-setup-progress dashboard key, so the wizard's invalidation of it was a dead no-op.
// The wizard is rendered from the live command-center query, so refresh() should invalidate only that.
const wizard = readFileSync(
  fileURLToPath(new URL("../app/app/command-center/workspace-setup-wizard.tsx", import.meta.url)),
  "utf8"
);

describe("workspace setup wizard refresh invalidation", () => {
  it("invalidates the live command-center dashboard query", () => {
    expect(wizard).toContain('hubKeys.dashboard(scopeKey, "command-center")');
  });

  it("no longer invalidates the now-unqueried workspace-setup-progress key", () => {
    expect(wizard).not.toContain('hubKeys.dashboard(scopeKey, "workspace-setup-progress")');
  });

  it("only invalidates a single dashboard key in refresh()", () => {
    const refresh = wizard.slice(
      wizard.indexOf("const refresh = () => {"),
      wizard.indexOf("const advance =")
    );
    expect(refresh.match(/invalidateQueries/g)).toHaveLength(1);
  });
});
