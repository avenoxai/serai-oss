// Pre-generate AVIF + WebP variants for the heavy public images so the browser
// pulls a ~100-200KB modern image instead of a 2-3MB PNG/JPG. Originals are kept
// as the final <picture> fallback. Idempotent: re-run after adding/replacing art.
//
//   node apps/web/scripts/optimize-images.mjs
//
// Output: <name>.avif and <name>.webp next to each source, plus a size report.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname, basename, extname } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(__dirname, "..", "public");

// width: max render width (no upscaling). avif/webp: quality. The big stills and
// backdrops carry scrims/overlays, so they tolerate aggressive compression.
const TARGETS = [
  // Landing stills — shown inside framed media slots, ~1200-1600px on wide screens.
  { glob: "landing/hero.png", width: 1920, avif: 52, webp: 74 },
  { glob: "landing/hub.png", width: 1760, avif: 50, webp: 72 },
  { glob: "landing/mission.png", width: 1760, avif: 50, webp: 72 },
  { glob: "landing/ledger.png", width: 1600, avif: 50, webp: 72 },
  { glob: "landing/gate.png", width: 1600, avif: 50, webp: 72 },
  { glob: "landing/stores.png", width: 1600, avif: 50, webp: 72 },
  // App-shell backdrops — full-bleed, sit under a heavy scrim → very compressible.
  { glob: "backdrop-dark.jpg", width: 2400, avif: 44, webp: 66 },
  { glob: "backdrop-light.jpg", width: 2400, avif: 44, webp: 66 },
  // Login aside — half-screen hero behind a dark scrim.
  { glob: "login/aside.png", width: 1400, avif: 50, webp: 70 },
];

// NOTE: agent logos are intentionally NOT converted here. They are validated by
// test/agent-logos.test.ts for crisp dimensions (≥600px wide lockups, 512×512 square
// marks) and PNG format; a proper webp pass must preserve those exact sizes AND update
// that asset-integrity test. Tracked as a follow-up. For now they stay as PNGs.

function kb(bytes) {
  return `${Math.round(bytes / 1024)}KB`;
}

const report = [];
let beforeTotal = 0;
let afterTotal = 0;

async function emit(srcRel, { width, avif, webp }) {
  const src = join(PUBLIC, srcRel);
  if (!existsSync(src)) {
    report.push(`SKIP (missing): ${srcRel}`);
    return;
  }
  const input = readFileSync(src);
  const beforeSize = input.length;
  const base = join(dirname(src), basename(srcRel, extname(srcRel)));

  const pipeline = sharp(input).resize({ width, withoutEnlargement: true });

  const avifBuf = await pipeline.clone().avif({ quality: avif, effort: 5 }).toBuffer();
  const webpBuf = await pipeline.clone().webp({ quality: webp, effort: 5 }).toBuffer();
  writeFileSync(`${base}.avif`, avifBuf);
  writeFileSync(`${base}.webp`, webpBuf);

  beforeTotal += beforeSize;
  afterTotal += avifBuf.length; // browsers prefer avif first
  report.push(
    `${srcRel.padEnd(28)} ${kb(beforeSize).padStart(7)} -> avif ${kb(avifBuf.length).padStart(6)} | webp ${kb(webpBuf.length).padStart(6)}`
  );
}

for (const t of TARGETS) {
  await emit(t.glob, t);
}

console.log(report.join("\n"));
console.log("\n" + "=".repeat(60));
console.log(`Originals (this run): ${kb(beforeTotal)}  ->  modern primary: ${kb(afterTotal)}`);
console.log(`Reduction: ${Math.round((1 - afterTotal / beforeTotal) * 100)}%`);
