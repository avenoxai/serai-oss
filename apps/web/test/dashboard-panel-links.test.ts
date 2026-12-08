import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

// Regression guard for the UX-consolidation fix: dashboard panels used to hardcode
// the PHYSICAL hub mount (`/app/agents`, `/app/tools`, …) in their `viewAllHref`
// and copy. The hub is root-mounted on the `app.*` subdomain (lib/nav.ts APP_BASE
// is ""), so those literals leak the internal `/app` tree into visible URLs and
// produce ugly links. Every in-hub link must go through APP_BASE instead.

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const panelsDir = resolve(appRoot, "components/panels");

describe("dashboard panel links", () => {
  let panelFiles: string[] = [];
  const sources = new Map<string, string>();

  beforeAll(async () => {
    panelFiles = (await readdir(panelsDir)).filter((f) => f.endsWith(".tsx"));
    await Promise.all(
      panelFiles.map(async (file) => {
        sources.set(file, await readFile(resolve(panelsDir, file), "utf8"));
      })
    );
  });

  it("loaded the panel sources", () => {
    expect(panelFiles.length).toBeGreaterThan(0);
  });

  it("never references the physical /app mount", () => {
    for (const [file, source] of sources) {
      expect(source.includes("/app/"), `${file} leaks the physical /app mount`).toBe(false);
    }
  });

  it("routes every viewAllHref assignment through APP_BASE", () => {
    for (const [file, source] of sources) {
      // Only panels that *set* a value (`viewAllHref={…}` / `viewAllHref="…"`),
      // not panel-frame which merely declares the prop.
      if (!/viewAllHref=[{"]/.test(source)) continue;
      expect(source.includes("APP_BASE"), `${file} sets viewAllHref without APP_BASE`).toBe(true);
      // No raw string href that bypasses the base path.
      expect(/viewAllHref="\//.test(source), `${file} hardcodes a viewAllHref string`).toBe(false);
    }
  });
});
