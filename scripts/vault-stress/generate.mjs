#!/usr/bin/env node
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMainModule } from "../lib/script-entry.mjs";

function parseArgs(argv) {
  const options = { count: 300, clean: false };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--count") {
      options.count = Number(argv[index + 1]);
      index += 1;
    } else if (arg === "--clean") {
      options.clean = true;
    } else {
      positional.push(arg);
    }
  }
  if (!Number.isInteger(options.count) || options.count <= 0) {
    throw new Error("--count must be a positive integer.");
  }
  return { root: positional[0], ...options };
}

function folderFor(index) {
  const area = String(index % 12).padStart(2, "0");
  const shard = String(Math.floor(index / 50)).padStart(2, "0");
  return index % 5 === 0
    ? join("Projects", `Shard-${shard}`)
    : index % 3 === 0
      ? join("References", `Area-${area}`)
      : join("Notes", `Area-${area}`);
}

function noteBody(index, count) {
  const title = `Stress Note ${String(index).padStart(4, "0")}`;
  const next = (index + 1) % count;
  const previous = (index + count - 1) % count;
  const links = [
    `[[Stress Note ${String(next).padStart(4, "0")}]]`,
    `[[Stress Note ${String(previous).padStart(4, "0")}|previous note]]`,
    index % 17 === 0 ? `[[Missing Stress Note ${index}]]` : undefined
  ].filter(Boolean);
  const large = index % 75 === 0
    ? Array.from({ length: 80 }, (_, paragraph) => `Large paragraph ${paragraph} for ${title}; repeated import-scale prose with stress-token-${index}.`).join("\n\n")
    : "";
  return [
    "---",
    `title: ${title}`,
    `aliases: [Stress ${index}, Bulk ${index}]`,
    `tags: [stress, area-${index % 12}, shard-${Math.floor(index / 50)}]`,
    `created: 2026-06-${String((index % 28) + 1).padStart(2, "0")}`,
    "---",
    "",
    `# ${title}`,
    "",
    `This synthetic note carries marker stress-token-${index} and belongs to shard ${Math.floor(index / 50)}.`,
    "",
    `Links: ${links.join(", ")}`,
    "",
    large
  ].join("\n").trimEnd() + "\n";
}

export function generateVaultStressFixture({ root, count = 300, clean = false }) {
  if (!root) throw new Error("Usage: node scripts/vault-stress/generate.mjs <vault-root> [--count N] [--clean]");
  if (clean) rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (let index = 0; index < count; index += 1) {
    const folder = folderFor(index);
    const absoluteFolder = join(root, folder);
    mkdirSync(absoluteFolder, { recursive: true });
    writeFileSync(join(absoluteFolder, `Stress Note ${String(index).padStart(4, "0")}.md`), noteBody(index, count));
  }
  return { root, count };
}

if (isMainModule(import.meta.url)) {
  const result = generateVaultStressFixture(parseArgs(process.argv.slice(2)));
  console.log(JSON.stringify(result));
}
