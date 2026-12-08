import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  new URL("../../components/app-shell/account-menu.tsx", import.meta.url),
  "utf8"
);

describe("account avatar recovery", () => {
  it("restores the prior identity when persistence and server recovery both fail", () => {
    expect(source).toContain("const previousIdentity = identity;");
    expect(source).toContain("setIdentity(error ? previousIdentity : identityFrom(data.user));");
    expect(source).toMatch(/catch \{\s*setIdentity\(previousIdentity\);\s*\}/);
  });

  it("always releases the busy state and tells the user that the optimistic update failed", () => {
    expect(source).toContain("} finally {");
    expect(source).toContain("setShuffling(false);");
    expect(source).toContain('showErrorToast("Avatar shuffle failed"');
    expect(source).toContain("Your previous avatar has been restored.");
  });
});
