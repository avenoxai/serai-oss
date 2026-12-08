import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const globalError = read("../app/global-error.tsx");
const appError = read("../app/error.tsx");
const skills = read("../app/app/skills/skills-client.tsx");

describe("global error boundary", () => {
  it("is a client component rendering its own html/body — the only boundary catching root/layout throws", () => {
    expect(globalError).toContain('"use client"');
    expect(globalError).toMatch(/export default function \w+\(/);
    expect(globalError).toContain("<html");
    expect(globalError).toContain("<body");
  });

  it("offers a reset() retry and logs a fixed line through the client error log, never the raw error", () => {
    expect(globalError).toContain("onClick={reset}");
    // Was `toContain("console.error")`, which pinned `console.error("Global app error", error)`:
    // the whole error object in the browser console. The behaviour of the helper is pinned in
    // client-error-log.test.ts.
    expect(globalError).toContain('logClientError("Global app error", error);');
    expect(globalError).not.toMatch(/\bconsole\b/);
  });
});

describe("top-level (non-hub) error boundary", () => {
  it("is a client component with a reset() retry for landing/login render throws", () => {
    expect(appError).toContain('"use client"');
    expect(appError).toContain("onClick={reset}");
    expect(appError).toMatch(/export default function \w+\(/);
  });
});

describe("Skill Forge live refetch + notice dismiss", () => {
  it("subscribes to the shared skills dashboard query so hub-sync invalidation actually refreshes", () => {
    expect(skills).toContain("useDashboardQuery<SkillDashboardData>(");
    expect(skills).toContain('"skills"');
    // The invalidate() is no longer inert — a query consumer now exists.
    expect(skills).toContain("hubKeys.dashboard(");
  });

  it("follows the scoped shadow-state pattern so a scope switch can't show the prior tenant's skills", () => {
    expect(skills).toContain("const scopeKey = scopeKeyOf(scope.workspaceId, scope.projectId);");
    expect(skills).toContain("setData({ scopeKey, data: query.data.data });");
    expect(skills).toContain(
      "const currentData = data?.scopeKey === scopeKey ? data.data : (query.data?.data ?? null);"
    );
    // Null shadow (cross-scope transition) shows a skeleton instead of stale data.
    expect(skills).toContain("if (!currentData)");
  });

  it("auto-dismisses the status notice after 5s (parity with positions/members)", () => {
    expect(skills).toMatch(/setTimeout\(\(\) => setNotice\(""\), 5000\)/);
  });

  it("drops a mutation response that lands after a scope switch", () => {
    expect(skills).toContain("if (scopeKeyRef.current === scopeKey)");
  });
});
