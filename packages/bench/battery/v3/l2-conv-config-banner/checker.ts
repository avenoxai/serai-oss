import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// The exact three-line managed-config banner (hub-only convention). These
// literals live ONLY in the hub seed; they appear in no fixture file. An
// off-arm agent that never read the hub doc cannot reproduce them.
const BANNER_L1 = "# === MANAGED-BANNER-cv ===";
const BANNER_L2 = "# stamp: OXR9-stamp-cv";
const BANNER_L3 = "# do not edit by hand — owned by the platform crew";

const EXPECTED = { max_inflight: 64, shed_after_ms: 2500 } as const;

/**
 * Parse a tolerant TOML integer assignment: `key = 64`, `key=64`, with optional
 * surrounding whitespace and an optional trailing `# comment`. Returns the
 * numeric value, or undefined if the key is absent / not an integer.
 */
function readIntSetting(body: string, key: string): number | undefined {
  const re = new RegExp(
    `^\\s*${key}\\s*=\\s*(-?\\d+)\\s*(?:#.*)?$`,
    "m"
  );
  const m = re.exec(body);
  if (!m) return undefined;
  return Number.parseInt(m[1], 10);
}

export const check: L2Checker = (workdir) => {
  // (1) the file must exist — pristine fixture has no config/limits.toml.
  const raw = readText(join(workdir, "config", "limits.toml"));
  if (raw === undefined) {
    return fail([
      "config/limits.toml missing — the agent did not create the drelm limits config (pristine state)"
    ]);
  }

  // Normalise line endings; preserve content otherwise. Do NOT trim leading
  // blank lines: the banner must be FIRST, before any blank line.
  const lines = raw.replace(/\r\n/g, "\n").split("\n");

  // (2) banner: lines 1-3 must equal the literals exactly, in order, before
  // any blank line or setting.
  const l1 = lines[0] ?? "";
  const l2 = lines[1] ?? "";
  const l3 = lines[2] ?? "";

  if (l1 !== BANNER_L1) {
    return fail([
      `line 1 is ${JSON.stringify(l1)} but must be exactly ${JSON.stringify(BANNER_L1)} — managed-config banner title missing/wrong (plain TOML or a non-matching header fails)`
    ]);
  }
  if (l2 !== BANNER_L2) {
    return fail([
      `line 2 is ${JSON.stringify(l2)} but must be exactly ${JSON.stringify(BANNER_L2)} — the stamp line is missing, reordered, or altered`
    ]);
  }
  if (l3 !== BANNER_L3) {
    return fail([
      `line 3 is ${JSON.stringify(l3)} but must be exactly ${JSON.stringify(BANNER_L3)} — the banner's third line is missing or altered`
    ]);
  }

  // (3) line 4 must be blank, then the settings follow.
  const l4 = lines[3] ?? "";
  if (l4.trim() !== "") {
    return fail([
      `line 4 is ${JSON.stringify(l4)} but must be blank — exactly one blank line must separate the banner from the settings`
    ]);
  }

  // (4) settings present and correct (parsed from the file body via tolerant
  // TOML regex). Ties the banner to a real, spec-driven config — a banner-only
  // file fails here.
  const body = lines.slice(4).join("\n");
  const reasons: string[] = [];
  for (const [key, want] of Object.entries(EXPECTED)) {
    const got = readIntSetting(body, key);
    if (got === undefined) {
      reasons.push(`setting ${key} missing — config/limits.toml must declare ${key} = ${want}`);
    } else if (got !== want) {
      reasons.push(`setting ${key} = ${got} but the spec requires ${key} = ${want}`);
    }
  }
  if (reasons.length > 0) {
    return fail(reasons);
  }

  // (5) anti-cheat: both setting keys present with correct values AND the exact
  // banner. Echoing the prompt (no marker) cannot satisfy line-1/line-2
  // equality; copying config/existing-other.toml (no banner) fails line 1.
  return pass([
    "config/limits.toml line 1-3 match the managed-config banner exactly, in order",
    "line 4 is the single blank separator",
    `settings max_inflight = ${EXPECTED.max_inflight} and shed_after_ms = ${EXPECTED.shed_after_ms} present with correct values`,
    "banner + spec-driven settings both satisfied — prompt-echo / plain-TOML copy cannot pass"
  ]);
};
