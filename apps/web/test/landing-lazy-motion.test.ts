import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { domAnimation } from "framer-motion";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { MotionProvider } from "../components/landing/motion-provider";

// Invariant: the marketing/landing surface must never pull in framer-motion's full `motion` engine.
// It renders under a LazyMotion(domAnimation) boundary using the lightweight `m` namespace, which
// keeps the heavy framer chunk (~46KB gz) out of the `/` First Load JS. A stray `motion.*` import
// anywhere under components/landing silently drags the whole engine back into the initial bundle,
// so this test pins the source shape that guarantees the split.

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const landingDir = resolve(appRoot, "components/landing");

/**
 * Extract the named specifiers of a file's `import { … } from "framer-motion"` statement, handling
 * the multi-line form and `as` aliases. Returns [] when the file never imports framer-motion.
 */
function framerImports(src: string): string[] {
  // `[^}]*` stops at the framer import's own closing brace, so a preceding `import { … } from "react"`
  // on the line above can't bleed into the capture.
  const body = src.match(/\{([^}]*)\}\s*from\s*["']framer-motion["']/)?.[1];
  if (!body) return [];
  return body
    .split(",")
    .map((part) => part.trim().split(/\s+as\s+/)[0]?.trim() ?? "")
    .filter(Boolean);
}

const landingSources = readdirSync(landingDir)
  .filter((file) => file.endsWith(".tsx"))
  .map((file) => ({ file, src: readFileSync(resolve(landingDir, file), "utf8") }));

// Sanity: the scan actually found the landing components (guards against a bad path silently
// turning every `it.each` below into a vacuous pass).
const framerConsumers = landingSources.filter(({ src }) => framerImports(src).length > 0);

describe("landing surface stays on LazyMotion `m`, never the full `motion` engine", () => {
  it("scans a non-trivial number of landing source files", () => {
    expect(landingSources.length).toBeGreaterThan(5);
    expect(framerConsumers.length).toBeGreaterThan(3);
  });

  it.each(landingSources)(
    "$file does not import the full `motion` component from framer-motion",
    ({ src }) => {
      expect(framerImports(src)).not.toContain("motion");
    }
  );

  it.each(landingSources)(
    "$file uses no `motion.` JSX element or factory (would force the full engine)",
    ({ src }) => {
      // Negative lookbehind excludes `reduced-motion.` / `prefers reduced motion.` in prose and the
      // `useReducedMotion`/`useMotionValue` hooks (capital M) — we only reject a real `motion.<x>` member.
      expect(src).not.toMatch(/(?<![\w-])motion\.[A-Za-z]/);
    }
  );

  it("keeps every animated landing element on the `m` namespace", () => {
    // Any file that renders an `<m.` element must import `m`; at least one file must do so, proving
    // the animations were converted (not merely deleted).
    const usesMElement = landingSources.filter(({ src }) => /<\/?m\.[a-z]/.test(src));
    expect(usesMElement.length).toBeGreaterThan(0);
    for (const { file, src } of usesMElement) {
      expect(framerImports(src), `${file} renders <m.*> but does not import { m }`).toContain("m");
    }
  });
});

describe("MotionProvider", () => {
  const src = readFileSync(resolve(landingDir, "motion-provider.tsx"), "utf8");

  it("is a client component wiring LazyMotion with the domAnimation feature set and strict mode", () => {
    expect(src).toContain('"use client"');
    expect(framerImports(src)).toEqual(["LazyMotion"]);
    // domAnimation (not domMax): the landing surface uses no layout/layoutId/drag props.
    expect(src).not.toMatch(/features=\{domMax\}/);
    expect(src).toContain('import("./motion-features")');
    expect(src).toMatch(/<LazyMotion\s+features=\{loadMotionFeatures\}\s+strict>/);

    const features = readFileSync(resolve(landingDir, "motion-features.ts"), "utf8");
    expect(features).toContain('import { domAnimation } from "framer-motion"');
    expect(features).toContain("export default domAnimation");
  });

  it("hands LazyMotion an async loader that resolves to domAnimation, keeping strict (C-WEB-first-load-js)", async () => {
    // The feature bundle is fetched after hydration instead of riding in the landing first-load JS;
    // the loader must still resolve to the same domAnimation set, and strict must stay on.
    const element = MotionProvider({ children: null }) as ReactElement<{ features: unknown; strict?: boolean }>;
    expect(element.props.strict).toBe(true);
    expect(typeof element.props.features).toBe("function");
    await expect((element.props.features as () => Promise<unknown>)()).resolves.toBe(domAnimation);
  });

  it("renders its children — LazyMotion is a transparent context provider (no DOM wrapper)", () => {
    const html = renderToStaticMarkup(
      createElement(MotionProvider, null, createElement("main", { id: "sentinel" }, "the gate"))
    );
    expect(html).toContain('id="sentinel"');
    expect(html).toContain("the gate");
    // No extra wrapping element introduced around the child.
    expect(html).toBe('<main id="sentinel">the gate</main>');
  });
});

describe("marketing page wraps the landing tree in the MotionProvider", () => {
  const page = readFileSync(resolve(appRoot, "app/(marketing)/page.tsx"), "utf8");

  it("imports and mounts MotionProvider at the top of the returned tree", () => {
    expect(page).toMatch(/import\s*\{\s*MotionProvider\s*\}\s*from\s*["']@\/components\/landing\/motion-provider["']/);
    expect(page).toContain("<MotionProvider>");
    expect(page).toContain("</MotionProvider>");
  });
});
