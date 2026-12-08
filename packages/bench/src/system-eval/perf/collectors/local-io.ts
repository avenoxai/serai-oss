import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync, brotliCompressSync } from "node:zlib";
import { measurePerfMicroBenches } from "../microbenches.js";
import { weakestProvenance, type PerfCollectorResult } from "./types.js";

function dirBytes(path: string): number {
  if (!existsSync(path)) return 0;
  const stat = statSync(path);
  if (stat.isFile()) return stat.size;
  return readdirSync(path).reduce((sum, entry) => sum + dirBytes(join(path, entry)), 0);
}

function encodedBytes(source: string): { raw: number; gzip: number; brotli: number } {
  const input = Buffer.from(source);
  return { raw: input.length, gzip: gzipSync(input).length, brotli: brotliCompressSync(input).length };
}

export function collectLocalIoMetrics(root = process.cwd()): PerfCollectorResult {
  const rootLayoutPath = "apps/web/app/layout.tsx";
  const rootLayout = readFileSync(join(root, rootLayoutPath), "utf8");
  const layoutBytes = encodedBytes(rootLayout);
  const microbenches = Object.fromEntries(measurePerfMicroBenches().map((bench) => [bench.id, bench]));

  const metrics = {
    "web.root_layout.raw_bytes": layoutBytes.raw,
    "web.root_layout.gzip_bytes": layoutBytes.gzip,
    "web.root_layout.brotli_bytes": layoutBytes.brotli,
    "local_io.perf_fixture_bytes": dirBytes(join(root, "packages/bench/corpus/perf")),
    "local_io.frame_cache.bytes": microbenches["frame-cache"]?.bytes ?? 0,
    "local_io.frame_cache.ms_estimate": (microbenches["frame-cache"]?.operations ?? 0) / 1_000,
    "local_io.outbox.bytes": microbenches.outbox?.bytes ?? 0,
    "local_io.outbox.ms_estimate": (microbenches.outbox?.operations ?? 0) / 1_000,
    "local_io.refresh_structure.bytes": microbenches["refresh-structure"]?.bytes ?? 0,
    "local_io.refresh_structure.ms_estimate": (microbenches["refresh-structure"]?.operations ?? 0) / 1_000
  };
  // Split honestly: the `local_io.*` values come from EXECUTING the microbenches, the
  // `web.root_layout.*` sizes and the fixture byte total are read off disk/source.
  const metricProvenance = Object.fromEntries(Object.keys(metrics).map((key) => [
    key,
    key.startsWith("local_io.") && key !== "local_io.perf_fixture_bytes" ? "measured" as const : "structural" as const
  ]));

  return {
    collector: "local-io",
    evidence: {
      enabled: true,
      status: "ok",
      provenance: weakestProvenance(metricProvenance),
      reason: "web.first_load_js_kb unavailable from source layout; supply measured Next.js build-budget artifact evidence"
    },
    metrics,
    metricProvenance,
    artifactPaths: [rootLayoutPath]
  };
}
