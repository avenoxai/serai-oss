import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, "..", "..", "src");
const supabaseDir = join(srcRoot, "supabase");
const storeEntryPath = join(srcRoot, "supabase-store.ts");

const sourceFiles = [storeEntryPath];

const walk = (dir: string) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith(".ts")) sourceFiles.push(full);
  }
};

walk(supabaseDir);

export const storeEntrySource = readFileSync(storeEntryPath, "utf8");
export const storeRefreshSource = readFileSync(join(supabaseDir, "refresh.ts"), "utf8");
export const combinedStoreSource = sourceFiles.sort().map((file) => readFileSync(file, "utf8")).join("\n");
