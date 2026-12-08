import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const loginPage = readFileSync(fileURLToPath(new URL("../app/login/page.tsx", import.meta.url)), "utf8");
const rootLayout = readFileSync(fileURLToPath(new URL("../app/layout.tsx", import.meta.url)), "utf8");

describe("login surface serif", () => {
  it("imports Fraunces scoped to the login page with the marketing opsz-only config", () => {
    expect(loginPage).toContain('from "next/font/google"');
    expect(loginPage).toContain("Fraunces");
    expect(loginPage).toContain('variable: "--font-serif"');
    expect(loginPage).toContain('display: "swap"');
    expect(loginPage).toContain('axes: ["opsz"]');
    // Mirror the marketing layout: SOFT axis stays dropped on the auth surface too.
    expect(loginPage).not.toContain('"SOFT"');
  });

  it("carries fraunces.variable on the login <main> so the auth headlines get --font-serif", () => {
    expect(loginPage).toContain("${fraunces.variable}");
    expect(loginPage).toMatch(/<main className=\{`\$\{fraunces\.variable\}/);
  });

  it("does not reship Fraunces to the root <html> layout (hub routes stay serif-free)", () => {
    expect(rootLayout).not.toContain("Fraunces");
  });
});
