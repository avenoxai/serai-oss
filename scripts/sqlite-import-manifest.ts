import { closeSync, fsyncSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { stableJson } from "../packages/core/src/ids.js";
import { createFrozenSupabaseSourceManifestFromJsonl, type FrozenSupabaseJsonlExport } from "../packages/core/src/store/sqlite-import-manifest.js";

// This tool hashes operator-supplied local exports only. It deliberately cannot
// manufacture a completeness witness from the same possibly restricted REST key.
const { values } = parseArgs({ options: { inventory: { type: "string" }, output: { type: "string" } }, strict: true });
if (!values.inventory || !values.output) throw new Error("Usage: pnpm exec tsx scripts/sqlite-import-manifest.ts --inventory <independent-export.json> --output <source-manifest.json>");
const inventoryPath = resolve(values.inventory);
if (!statSync(inventoryPath).isFile() || statSync(inventoryPath).size > 8 * 1024 * 1024) throw new Error("Export inventory must be a regular file of at most 8 MiB.");
const inventoryText = readFileSync(inventoryPath, "utf8");
let exported: FrozenSupabaseJsonlExport;
try { exported = JSON.parse(inventoryText) as FrozenSupabaseJsonlExport; }
catch { throw new Error("Export inventory contains invalid JSON."); }
const manifest = await createFrozenSupabaseSourceManifestFromJsonl(exported, dirname(inventoryPath));
const outputPath = resolve(values.output);
const descriptor = openSync(outputPath, "wx", 0o600);
try { writeFileSync(descriptor, `${stableJson(manifest)}\n`); fsyncSync(descriptor); } finally { closeSync(descriptor); }
process.stdout.write(`${JSON.stringify({ status: "created", output: outputPath, tables: Object.keys(manifest.tables).length })}\n`);
