import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const page = readFileSync(resolve(root, "app/app/templates/page.tsx"), "utf8");
const sheet = readFileSync(resolve(root, "app/app/templates/template-install-sheet.tsx"), "utf8");
const loading = readFileSync(resolve(root, "app/app/templates/loading.tsx"), "utf8");

describe("templates page contract", () => {
  it("renders the authenticated scoped catalog with a real route skeleton", () => {
    expect(page).toContain("listTemplatesForWeb(scope)");
    expect(page).toContain("TemplateInstallSheet");
    expect(page).toContain('aria-label="Published templates"');
    expect(loading).toContain("SurfacePageSkeleton");
    expect(loading).toContain("CardGridSkeleton");
  });

  it("collects secrets as password inputs and clears them after install or close", () => {
    expect(sheet).toContain('type="password"');
    expect(sheet).toContain('autoComplete="off"');
    expect(sheet).toContain("setCredentials({});");
    expect(sheet).toContain('role="alert"');
    expect(sheet).toContain('role="status"');
    expect(sheet).toContain("aria-busy={loading || installing}");
  });

  it("uses only browser session APIs and never constructs vault refs or owner-key headers", () => {
    expect(sheet).toContain("/api/templates/");
    expect(sheet).not.toContain("/api/owner/");
    expect(sheet).not.toContain("authorization:");
    expect(sheet).not.toContain("vault://");
    expect(sheet).not.toContain("ownerApiKey");
  });
});
