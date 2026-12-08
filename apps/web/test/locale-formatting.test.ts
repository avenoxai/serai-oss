import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sourceRoot = path.resolve(__dirname, "..");
const renderRoots = ["app", "components"];
const ambientLocaleCall = /\.toLocale(?:String|TimeString|DateString)\(\s*(?:\)|undefined\b|null\b)/g;

async function* walk(dir: string): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walk(fullPath);
      continue;
    }
    if (/\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".test.tsx")) {
      yield fullPath;
    }
  }
}

describe("web render locale formatting", () => {
  it("does not rely on ambient process locale in app or component render paths", async () => {
    const offenders: string[] = [];

    for (const root of renderRoots) {
      for await (const file of walk(path.join(sourceRoot, root))) {
        const source = await readFile(file, "utf8");
        const matches = source.match(ambientLocaleCall);
        if (matches) {
          offenders.push(`${path.relative(sourceRoot, file)}: ${matches.join(", ")}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});
