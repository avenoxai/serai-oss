#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./lib/script-entry.mjs";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptsDir, "..");

// This is deliberately independent of package.json: a manifest edit must not be able to change
// both the policy and the value being checked. Updating a protected transitive dependency is a
// reviewed policy change, so its manifest pin and this allowlist move together.
export const PINNED_PNPM_OVERRIDES = Object.freeze({
  "@hono/node-server@^1": "^1.19.15",
  "body-parser@^2": "^2.3.0",
  "brace-expansion@^2": "^2.1.4",
  "brace-expansion@^5": "^5.0.9",
  "browserslist@^4": "^4.28.7",
  "fast-uri@^3": "^3.1.6",
  "hono": "^4.13.7",
  "ip-address@^10": "^10.3.1",
  "postcss-selector-parser@^6": "^6.1.3",
  "postcss@^8": "^8.5.23",
  "qs": "^6.16.0",
  "sharp@^0.34": "^0.35.4",
  "vite": "^6.4.3"
});

function readPackageJson(root) {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
}

export function readExpectedPnpmVersion(root = repoRoot) {
  const packageJson = readPackageJson(root);
  const packageManager = typeof packageJson.packageManager === "string" ? packageJson.packageManager : "";
  const match = /^pnpm@(.+)$/.exec(packageManager);
  if (!match) {
    throw new Error(`package.json packageManager must be pnpm@<version>; found ${packageManager || "missing"}`);
  }
  return match[1];
}

export function pnpmVersionFromUserAgent(userAgent = process.env.npm_config_user_agent ?? "") {
  return /(?:^|\s)pnpm\/([^\s]+)/.exec(userAgent)?.[1] ?? null;
}

// Returns null when package.json pnpm.overrides is exactly the pinned policy, otherwise a
// message naming every offending entry. A missing or non-object block is a refusal too.
export function pnpmOverridesProblem(packageJson, pinned = PINNED_PNPM_OVERRIDES) {
  const overrides = packageJson?.pnpm?.overrides;
  const fix = "[serai] Fix: restore the entry, or change package.json and PINNED_PNPM_OVERRIDES in scripts/check-package-manager.mjs in the same reviewed change.";
  if (overrides === null || typeof overrides !== "object" || Array.isArray(overrides)) {
    return `[serai] package.json pnpm.overrides must be an object matching the pinned patched-transitive policy; found ${overrides === undefined ? "no pnpm.overrides block" : Array.isArray(overrides) ? "an array" : overrides === null ? "null" : `a ${typeof overrides}`}.\n${fix}`;
  }
  const show = value => (typeof value === "string" ? value : JSON.stringify(value) ?? String(value));
  const details = [];
  for (const [name, version] of Object.entries(pinned)) {
    if (!Object.hasOwn(overrides, name)) details.push(`missing ${name} (pinned ${version})`);
    else if (overrides[name] !== version) details.push(`changed ${name} (pinned ${version}, found ${show(overrides[name])})`);
  }
  for (const name of Object.keys(overrides)) {
    if (!Object.hasOwn(pinned, name)) details.push(`unexpected ${name} (${show(overrides[name])})`);
  }
  if (details.length === 0) return null;
  return `[serai] package.json pnpm.overrides must match the pinned patched-transitive policy: ${details.join("; ")}.\n${fix}`;
}

export function packageManagerCheck(options = {}) {
  const root = options.root ?? repoRoot;
  const expected = options.expected ?? readExpectedPnpmVersion(root);
  const userAgent = options.userAgent ?? process.env.npm_config_user_agent ?? "";
  const actual = pnpmVersionFromUserAgent(userAgent);

  if (actual === expected) {
    const overrideProblem = pnpmOverridesProblem(readPackageJson(root));
    if (overrideProblem) {
      return { ok: false, expected, actual, message: overrideProblem };
    }
    return { ok: true, expected, actual };
  }

  const saw = actual ? `pnpm/${actual}` : userAgent ? `non-pnpm user agent (${userAgent})` : "no pnpm user agent";
  return {
    ok: false,
    expected,
    actual,
    message:
      `[serai] Verification commands must run under pnpm@${expected}; saw ${saw}.\n` +
      `[serai] Use: npx -y pnpm@${expected} <script>`
  };
}

export function ensurePinnedPnpm(options = {}) {
  const result = packageManagerCheck(options);
  if (!result.ok) {
    (options.report ?? console.error)(result.message);
    (options.exit ?? process.exit)(1);
  }
  return result;
}

if (isMainModule(import.meta.url)) {
  ensurePinnedPnpm();
}
