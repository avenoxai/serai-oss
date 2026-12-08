import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isValidElement, type ReactElement } from "react";
import { FileSignature, Hash, History } from "lucide-react";
import { SurfaceHero } from "../components/ui-bits/surface-onboarding";

// Regression for production digest 1000000004:
//   "Functions cannot be passed directly to Client Components ..."
// Six Server Component pages (receipts, workspace, context, recipes, runs, approvals) render
// <SurfaceHero tiles={[{ icon: <lucide icon> }]} />. A lucide icon is a forwardRef object whose
// `render` is a function, which cannot cross the server→client boundary. SurfaceHero must
// therefore stay a Server Component (no "use client"), with interactivity isolated elsewhere.

function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

// Detects a real "use client" *directive* (a bare string-literal statement), not an incidental
// mention inside a comment or string — so the explanatory comment in surface-onboarding.tsx
// doesn't false-positive.
function hasUseClientDirective(source: string): boolean {
  return source
    .split("\n")
    .map((line) => line.trim())
    .some((line) => /^(["'])use client\1;?$/.test(line));
}

function treeContainsType(node: unknown, type: unknown): boolean {
  if (Array.isArray(node)) return node.some((child) => treeContainsType(child, type));
  if (!isValidElement(node)) return false;
  const el = node as ReactElement;
  if (el.type === type) return true;
  return treeContainsType((el.props as { children?: unknown }).children, type);
}

describe("SurfaceHero RSC boundary (regression: digest 1000000004)", () => {
  it("keeps surface-onboarding a Server Component so pages can pass lucide icon tiles", () => {
    const source = readSource("../components/ui-bits/surface-onboarding.tsx");
    expect(hasUseClientDirective(source)).toBe(false);
  });

  it("isolates the only interactive piece (copy button) into a client module", () => {
    const source = readSource("../components/ui-bits/snippet-copy-button.tsx");
    expect(hasUseClientDirective(source)).toBe(true);
  });

  it("renders icon-bearing tiles without throwing and preserves the icon components", () => {
    const tiles = [
      { icon: Hash, title: "Hashed", subtitle: "Content-addressable; no silent rewrites." },
      { icon: FileSignature, title: "Signed", subtitle: "Actor identity is mandatory." },
      { icon: History, title: "Reversible", subtitle: "Pair with checkpoints to roll back." }
    ];

    const element = SurfaceHero({
      title: "Every action leaves a hash",
      subtitle: "Receipts are the contract between intent and record.",
      status: { tone: "live", label: "1/1 committed" },
      tiles
    }) as ReactElement;

    expect(isValidElement(element)).toBe(true);
    expect(treeContainsType(element, Hash)).toBe(true);
    expect(treeContainsType(element, FileSignature)).toBe(true);
    expect(treeContainsType(element, History)).toBe(true);
  });
});
