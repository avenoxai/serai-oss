import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function readApp(relative: string): Promise<string> {
  return readFile(resolve(appRoot, relative), "utf8");
}

describe("hub home links", () => {
  it("routes the in-hub brand link to the canonical Command Center home", async () => {
    const sidebar = await readApp("components/app-shell/sidebar.tsx");
    expect(sidebar).toContain('import { HUB_HOME_PATH } from "@/lib/nav";');
    expect(sidebar).toContain("href={HUB_HOME_PATH}");
    expect(sidebar).not.toContain('href={`${APP_BASE}/agents`}');
  });

  it("routes marketing Enter the Hub CTAs to the canonical Command Center home", async () => {
    for (const file of [
      "components/landing/hero.tsx",
      "components/landing/landing-nav.tsx",
      "components/landing/closing-cta.tsx"
    ]) {
      const source = await readApp(file);
      expect(source, file).toContain("HUB_HOME_URL");
      expect(source, file).not.toContain("HUB_URL}/agents");
    }
  });

  it("keeps footer hub home and agent deep links distinct", async () => {
    const footer = await readApp("components/landing/landing-footer.tsx");
    expect(footer).toContain('{ label: "The Hub", href: HUB_HOME_URL }');
    expect(footer).toContain('{ label: "Agents", href: `${HUB_URL}/agents` }');
  });
});
