import { describe, expect, it } from "vitest";
import { metadata } from "../app/(marketing)/architecture/page";
import { LOCALES } from "../lib/architecture/types";
import {
  UI_STRINGS,
  edgeKindHint,
  edgeKindLabel,
  formatCount,
  formatUi
} from "../lib/architecture/ui-strings";
import { EDGE_KINDS } from "../lib/architecture/wires";

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

describe("UI_STRINGS", () => {
  it("covers every supported locale", () => {
    expect(Object.keys(UI_STRINGS).sort()).toEqual([...LOCALES].sort());
  });

  it("carries the identical key set in English and Turkish", () => {
    expect(Object.keys(UI_STRINGS.tr).sort()).toEqual(Object.keys(UI_STRINGS.en).sort());
  });

  it.each(LOCALES)("has no empty value in %s", (locale) => {
    for (const [key, value] of Object.entries(UI_STRINGS[locale])) {
      expect(typeof value, `${locale}.${key}`).toBe("string");
      expect(value.trim().length, `${locale}.${key}`).toBeGreaterThan(0);
    }
  });

  it("uses the same placeholders in both locales for every key", () => {
    for (const key of Object.keys(UI_STRINGS.en) as (keyof typeof UI_STRINGS.en)[]) {
      expect(placeholders(UI_STRINGS.tr[key]), key).toEqual(placeholders(UI_STRINGS.en[key]));
    }
  });

  it("actually translates the chrome rather than copying English", () => {
    const keys = Object.keys(UI_STRINGS.en) as (keyof typeof UI_STRINGS.en)[];
    const identical = keys.filter((key) => UI_STRINGS.en[key] === UI_STRINGS.tr[key]);
    expect(identical).toEqual([]);
  });

  it("keeps Turkish-specific letters in the Turkish copy (no ASCII-folded translation)", () => {
    const allTurkish = Object.values(UI_STRINGS.tr).join(" ");
    expect(allTurkish).toMatch(/[çğıöşüİ]/);
  });
});

describe("formatUi", () => {
  it("fills named placeholders", () => {
    expect(formatUi("Step {current} of {total}", { current: 2, total: 7 })).toBe("Step 2 of 7");
  });

  it("fills a placeholder used twice", () => {
    expect(formatUi("{a}-{a}", { a: "x" })).toBe("x-x");
  });

  it("leaves unknown placeholders visible instead of blanking them", () => {
    expect(formatUi("Go to {label}", {})).toBe("Go to {label}");
  });

  it("does not treat prototype keys as values", () => {
    expect(formatUi("{toString}", {})).toBe("{toString}");
  });
});

describe("formatCount", () => {
  it.each([
    [0, "0 matches"],
    [1, "1 match"],
    [2, "2 matches"],
    [181, "181 matches"]
  ])("picks the right English form for %s", (count, expected) => {
    expect(formatCount(count, UI_STRINGS.en.searchMatchesOne, UI_STRINGS.en.searchMatchesMany)).toBe(expected);
  });

  it("renders Turkish counts", () => {
    expect(formatCount(7, UI_STRINGS.tr.flowStepsOne, UI_STRINGS.tr.flowStepsMany)).toBe("7 adım");
  });
});

describe("edge kind copy", () => {
  it.each(LOCALES)("names and explains every kind distinctly in %s", (locale) => {
    const labels = EDGE_KINDS.map((kind) => edgeKindLabel(UI_STRINGS[locale], kind));
    const hints = EDGE_KINDS.map((kind) => edgeKindHint(UI_STRINGS[locale], kind));
    expect(new Set(labels).size).toBe(EDGE_KINDS.length);
    expect(new Set(hints).size).toBe(EDGE_KINDS.length);
  });
});

// ---- public-content scan -------------------------------------------------------------------
// The chrome ships to anonymous visitors exactly like the map content, so it gets the same key
// denylist rules as test/architecture-map-content.test.ts (kept local: importing a test file
// would re-register its suite).

const ALLOWED_DOMAINS = new Set(["serai.run", "app.serai.run"]);
const CHROME_DENY_RULES: ReadonlyArray<[string, (text: string) => string[]]> = [
  [
    "domain other than serai.run / app.serai.run",
    (text) =>
      (text.match(/\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\b/gi) ?? []).filter(
        (domain) => !ALLOWED_DOMAINS.has(domain.toLowerCase())
      )
  ],
  ["SCREAMING_SNAKE env name", (text) => text.match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9]\b/g) ?? []],
  ["file path", (text) => text.match(/\/Users\/|~\/|\.env\b|\.(?:ts|tsx|mjs|sql)\b/gi) ?? []],
  [
    "hosting or VPN name",
    (text) =>
      text.match(
        /hetzner|contabo|digitalocean|linode|vultr|\bovh\b|scaleway|heroku|\baws\b|\bec2\b|\bgcp\b|\bazure\b|\bvps\b|tailscale|wireguard|zerotier|openvpn|\bngrok\b|cloudflared/gi
      ) ?? []
  ],
  ["ticket code", (text) => text.match(/\b[A-Z]{2,}-[0-9]+\b/g) ?? []],
  ["IPv4 address", (text) => text.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []],
  ["email address", (text) => text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? []]
];

function chromeViolations(text: string): string[] {
  return CHROME_DENY_RULES.flatMap(([name, hits]) => hits(text).map((hit) => `${name}: ${JSON.stringify(hit)}`));
}

describe("public-content scan of the page chrome", () => {
  it.each([
    ["an internal domain", "see status.internal.example"],
    ["an env name", "set NEXT_PUBLIC_SUPABASE_URL first"],
    ["a file path", "edit /Users/me/.env"],
    ["a hosting name", "runs on a Hetzner VPS"],
    ["a ticket code", "tracked in SPT-0906"]
  ])("flags %s (the scan has teeth)", (_label, sample) => {
    expect(chromeViolations(sample)).not.toEqual([]);
  });

  it("allows the product's own domains", () => {
    expect(chromeViolations("serai.run and app.serai.run")).toEqual([]);
  });

  it.each(LOCALES)("finds nothing internal in the %s UI strings", (locale) => {
    const violations = Object.entries(UI_STRINGS[locale]).flatMap(([key, text]) =>
      chromeViolations(text).map((violation) => `${locale}.${key}: ${violation}`)
    );
    expect(violations).toEqual([]);
  });

  it("finds nothing internal in the page metadata", () => {
    const og = metadata.openGraph as { title?: string; description?: string; images?: Array<{ alt?: string }> };
    const texts = [String(metadata.title), String(metadata.description), og.title ?? "", og.description ?? "", ...(og.images ?? []).map((image) => image.alt ?? "")];
    expect(texts.flatMap(chromeViolations)).toEqual([]);
  });
});

describe("copy corrections", () => {
  it("does not claim every governed write passes policy and approval", () => {
    expect(UI_STRINGS.en.kindGovernedWriteHint).not.toMatch(/approval/i);
    expect(UI_STRINGS.tr.kindGovernedWriteHint).not.toMatch(/onay/i);
  });

  it("uses the content lane's Turkish glossary: 'hub', never 'merkez'", () => {
    expect(Object.values(UI_STRINGS.tr).join(" ")).not.toMatch(/merkez/i);
  });

  it("says 'highlight' (vurgula-), not 'burn' (yak-), in Turkish", () => {
    expect(UI_STRINGS.tr.mapIntro).toMatch(/vurgula/);
    expect(Object.values(UI_STRINGS.tr).join(" ")).not.toMatch(/\byakmak\b/);
  });
});
