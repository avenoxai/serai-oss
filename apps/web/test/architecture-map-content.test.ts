// Content contract for the public architecture map (serai.run/architecture): every string is
// present in English and Turkish, prose is really translated, length caps hold, references
// resolve, and nothing internal leaks to anonymous visitors (denylist scan).
import { buildAgentConnectionContract } from "@serai/core";
import { describe, expect, it } from "vitest";
import { ARCHITECTURE_MAP } from "../lib/architecture/map-data";
import { LOCALES, type Localized } from "../lib/architecture/types";

type FieldKind =
  | "layer.name"
  | "layer.blurb"
  | "cluster.name"
  | "cluster.blurb"
  | "node.label"
  | "node.purpose"
  | "node.does"
  | "edge.purpose"
  | "flow.name"
  | "flow.summary"
  | "step.note";

interface Field {
  kind: FieldKind;
  path: string;
  value: Localized;
}

/** Max characters per string, applied to both locales. */
const CAPS: Record<FieldKind, number> = {
  "layer.name": 32,
  "layer.blurb": 160,
  "cluster.name": 32,
  "cluster.blurb": 160,
  "node.label": 32,
  "node.purpose": 200,
  "node.does": 100,
  "edge.purpose": 80,
  "flow.name": 40,
  "flow.summary": 220,
  "step.note": 150,
};

/** Prose must be written in Turkish, not copied; names and labels may be proper nouns. */
const PROSE_KINDS: ReadonlySet<FieldKind> = new Set([
  "layer.blurb",
  "cluster.blurb",
  "node.purpose",
  "node.does",
  "edge.purpose",
  "flow.summary",
  "step.note",
]);

function collectFields(): Field[] {
  const map = ARCHITECTURE_MAP;
  return [
    ...map.layers.flatMap((layer): Field[] => [
      { kind: "layer.name", path: `layers[${layer.id}].name`, value: layer.name },
      { kind: "layer.blurb", path: `layers[${layer.id}].blurb`, value: layer.blurb },
    ]),
    ...map.clusters.flatMap((cluster): Field[] => [
      { kind: "cluster.name", path: `clusters[${cluster.id}].name`, value: cluster.name },
      { kind: "cluster.blurb", path: `clusters[${cluster.id}].blurb`, value: cluster.blurb },
    ]),
    ...map.nodes.flatMap((node): Field[] => [
      { kind: "node.label", path: `nodes[${node.id}].label`, value: node.label },
      { kind: "node.purpose", path: `nodes[${node.id}].purpose`, value: node.purpose },
      ...node.does.map((bullet, i): Field => ({ kind: "node.does", path: `nodes[${node.id}].does[${i}]`, value: bullet })),
    ]),
    ...map.edges.map((edge, i): Field => ({
      kind: "edge.purpose",
      path: `edges[${i}](${edge.from}->${edge.to}:${edge.kind}).purpose`,
      value: edge.purpose,
    })),
    ...map.flows.flatMap((flow): Field[] => [
      { kind: "flow.name", path: `flows[${flow.id}].name`, value: flow.name },
      { kind: "flow.summary", path: `flows[${flow.id}].summary`, value: flow.summary },
      ...flow.steps.map((step, i): Field => ({
        kind: "step.note",
        path: `flows[${flow.id}].steps[${i}](${step.nodeId}).note`,
        value: step.note,
      })),
    ]),
  ];
}

const FIELDS = collectFields();
const localeStrings = (field: Field) => LOCALES.map((locale) => ({ locale, text: field.value[locale] }));
const sentenceCount = (text: string) => text.trim().split(/(?<=[.!?])\s+(?=\S)/).length;

// ---- public-content denylist -------------------------------------------------------------

const ALLOWED_DOMAINS: ReadonlySet<string> = new Set(["serai.run", "app.serai.run"]);
/** Public agent-contract MCP tools that may be named in copy; every other snake_case token is internal. */
const ALLOWED_SNAKE_CASE: ReadonlySet<string> = new Set(["hub_invoke_tool", "hub_session_start"]);

interface DenyRule {
  name: string;
  hits: (text: string) => string[];
}

const patternRule = (name: string, pattern: RegExp): DenyRule => ({
  name,
  hits: (text) => text.match(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`)) ?? [],
});

const DENY_RULES: readonly DenyRule[] = [
  patternRule("IPv4 address", /\b\d{1,3}(?:\.\d{1,3}){3}\b/),
  patternRule("email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/),
  patternRule("ssh", /\bssh\b/i),
  patternRule(
    "hosting provider",
    /hetzner|contabo|digitalocean|linode|vultr|\bovh(?:cloud)?\b|scaleway|heroku|\baws\b|amazon web services|\bec2\b|\bgcp\b|google cloud|\bazure\b|fly\.io|\bvps\b/i,
  ),
  // Case-sensitive on purpose: these providers share a name with ordinary English verbs/nouns.
  patternRule("hosting provider (proper noun)", /\bRender\b|\bRailway\b|render\.com|railway\.app/),
  patternRule("VPN or tunnel tool", /tailscale|wireguard|zerotier|openvpn|\bngrok\b|cloudflared/i),
  // Any SCREAMING_SNAKE token with an underscore: env var names (SERAI_*, NEXT_PUBLIC_*, …) and
  // internal constants. No public copy needs one, so there is no allow-list.
  patternRule("SCREAMING_SNAKE env or constant name", /\b[A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9]\b/),
  patternRule("shell variable", /\$[A-Z][A-Z0-9_]*/),
  patternRule("secret-key prefix", /\bsk-/),
  patternRule("vault URI", /vault:\/\//i),
  patternRule(".env file", /\.env\b/),
  patternRule("absolute user path", /\/Users\//),
  patternRule("home-relative path", /~\//),
  patternRule("source file extension", /\.(?:ts|tsx|mjs|sql)\b/i),
  patternRule("wave code", /\bW[0-9]+\b/),
  patternRule("phase code", /\bP[0-9]+\b/),
  patternRule("ticket code", /\b[A-Z]{2,}-[0-9]+\b/),
  patternRule("host:port", /\b[a-z0-9-]+:\d{2,5}\b/i),
  // A port named in prose, with no host in front of it for the rule above to anchor on. Both word
  // orders, since the Turkish copy puts the number first ("3091 portu"). The word boundary keeps
  // "report 2026" and "import 12" out, and "12 ports" (a count, not a port number) is not matched.
  // The plural, and a colon or equals sign between the word and the number, name a port just the same.
  patternRule("port number", /\bports?(?:\s*[:=]\s*|\s+)\d{2,5}\b|\b\d{2,5}\s+(?:numaralı\s+)?port(?:u|unu|una|unda|undan)?(?![\p{L}\p{N}_])/iu),
  patternRule("CLI flag", /(?:^|[\s(])--?[a-z]/i),
  patternRule("route or path literal", /(?:^|[\s("'])\/[a-z]/i),
  patternRule("placeholder", /<[a-z][a-z0-9-]*>/i),
  patternRule("camelCase code identifier", /\b[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*\b/),
  patternRule("internal status note", /known-absent|default-dark|not yet wired|dogfood/i),
  patternRule("internal code name", /\bjev\b/i),
  {
    name: "snake_case identifier",
    hits: (text) => (text.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g) ?? []).filter((token) => !ALLOWED_SNAKE_CASE.has(token)),
  },
  {
    name: "domain other than serai.run / app.serai.run",
    hits: (text) =>
      (text.match(/\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\b/gi) ?? []).filter(
        (domain) => !ALLOWED_DOMAINS.has(domain.toLowerCase()),
      ),
  },
];

function denylistViolations(text: string): string[] {
  return DENY_RULES.flatMap((rule) => rule.hits(text).map((hit) => `${rule.name} (${JSON.stringify(hit)})`));
}

// ---- tests -------------------------------------------------------------------------------

describe("bilingual completeness", () => {
  it("collects every localized field, so the checks below are not vacuous", () => {
    const map = ARCHITECTURE_MAP;
    const expected =
      2 * map.layers.length +
      2 * map.clusters.length +
      map.nodes.reduce((sum, node) => sum + 2 + node.does.length, 0) +
      map.edges.length +
      map.flows.reduce((sum, flow) => sum + 2 + flow.steps.length, 0);
    expect(FIELDS).toHaveLength(expected);
    expect(FIELDS.length).toBeGreaterThan(500);
  });

  it("carries exactly the supported locales on every localized value", () => {
    const problems = FIELDS.filter((field) => Object.keys(field.value).sort().join() !== [...LOCALES].sort().join()).map(
      (field) => `${field.path}: locales ${JSON.stringify(Object.keys(field.value))}`,
    );
    expect(problems).toEqual([]);
  });

  it("has a non-empty string in every locale", () => {
    const problems = FIELDS.flatMap((field) =>
      localeStrings(field)
        .filter(({ text }) => typeof text !== "string" || text.trim().length === 0)
        .map(({ locale }) => `${field.path}.${locale} is empty`),
    );
    expect(problems).toEqual([]);
  });

  it("has no leading or trailing whitespace", () => {
    const problems = FIELDS.flatMap((field) =>
      localeStrings(field)
        .filter(({ text }) => text !== text.trim())
        .map(({ locale, text }) => `${field.path}.${locale}: ${JSON.stringify(text)}`),
    );
    expect(problems).toEqual([]);
  });

  it("writes every prose field in Turkish instead of copying the English", () => {
    const problems = FIELDS.filter((field) => PROSE_KINDS.has(field.kind))
      .filter((field) => field.value.en.trim().toLowerCase() === field.value.tr.trim().toLowerCase())
      .map((field) => `${field.path}: TR is identical to EN (${JSON.stringify(field.value.en)})`);
    expect(problems).toEqual([]);
  });
});

describe("length caps", () => {
  it.each(Object.entries(CAPS) as [FieldKind, number][])("%s stays within %i characters in both locales", (kind, cap) => {
    const fields = FIELDS.filter((field) => field.kind === kind);
    expect(fields.length).toBeGreaterThan(0);
    const problems = fields.flatMap((field) =>
      localeStrings(field)
        .filter(({ text }) => text.length > cap)
        .map(({ locale, text }) => `${field.path}.${locale} has ${text.length} chars (cap ${cap}): ${text}`),
    );
    expect(problems).toEqual([]);
  });
});

describe("sentence shape", () => {
  it.each([
    ["layer.blurb", 1],
    ["cluster.blurb", 1],
    ["node.purpose", 2],
  ] as [FieldKind, number][])("%s is at most %i sentence(s)", (kind, max) => {
    const problems = FIELDS.filter((field) => field.kind === kind).flatMap((field) =>
      localeStrings(field)
        .filter(({ text }) => sentenceCount(text) > max)
        .map(({ locale, text }) => `${field.path}.${locale} has ${sentenceCount(text)} sentences: ${text}`),
    );
    expect(problems).toEqual([]);
  });
});

describe("referential integrity", () => {
  const nodeIds = new Set(ARCHITECTURE_MAP.nodes.map((node) => node.id));
  const clusterIds = new Set(ARCHITECTURE_MAP.clusters.map((cluster) => cluster.id));
  const layerIds = new Set(ARCHITECTURE_MAP.layers.map((layer) => layer.id));

  it.each([
    ["layer", ARCHITECTURE_MAP.layers.map((layer) => layer.id)],
    ["cluster", ARCHITECTURE_MAP.clusters.map((cluster) => cluster.id)],
    ["node", ARCHITECTURE_MAP.nodes.map((node) => node.id)],
    ["flow", ARCHITECTURE_MAP.flows.map((flow) => flow.id)],
  ])("%s ids are unique", (_what, ids) => {
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  it("puts every node in a declared layer", () => {
    const problems = ARCHITECTURE_MAP.nodes.filter((node) => !layerIds.has(node.layer)).map((node) => `${node.id}: layer ${node.layer}`);
    expect(problems).toEqual([]);
  });

  it("gives a cluster to every core node and to no other node", () => {
    const problems = ARCHITECTURE_MAP.nodes.flatMap((node) => {
      if (node.layer === "core" && node.cluster === undefined) return [`core node ${node.id} has no cluster`];
      if (node.layer !== "core" && node.cluster !== undefined) return [`${node.layer} node ${node.id} has cluster ${node.cluster}`];
      return [];
    });
    expect(problems).toEqual([]);
  });

  it("only uses declared cluster ids, and every cluster has at least one node", () => {
    const used = new Set(ARCHITECTURE_MAP.nodes.flatMap((node) => (node.cluster ? [node.cluster] : [])));
    expect([...used].filter((id) => !clusterIds.has(id))).toEqual([]);
    expect([...clusterIds].filter((id) => !used.has(id))).toEqual([]);
  });

  it("gives every node one to three `does` bullets", () => {
    const problems = ARCHITECTURE_MAP.nodes
      .filter((node) => node.does.length < 1 || node.does.length > 3)
      .map((node) => `${node.id}: ${node.does.length} bullets`);
    expect(problems).toEqual([]);
  });

  it("points every edge at existing nodes", () => {
    const problems = ARCHITECTURE_MAP.edges.flatMap((edge, i) =>
      [edge.from, edge.to].filter((id) => !nodeIds.has(id)).map((id) => `edges[${i}] ${edge.from}->${edge.to}: unknown node ${id}`),
    );
    expect(problems).toEqual([]);
  });

  it("points every flow step at an existing node", () => {
    const problems = ARCHITECTURE_MAP.flows.flatMap((flow) =>
      flow.steps.filter((step) => !nodeIds.has(step.nodeId)).map((step) => `flow ${flow.id}: unknown node ${step.nodeId}`),
    );
    expect(problems).toEqual([]);
  });

  it("gives repeated from->to pairs distinct purposes, so the wires stay distinguishable", () => {
    const byPair = new Map<string, Localized[]>();
    for (const edge of ARCHITECTURE_MAP.edges) {
      const key = `${edge.from}->${edge.to}`;
      byPair.set(key, [...(byPair.get(key) ?? []), edge.purpose]);
    }
    const problems = [...byPair].flatMap(([pair, purposes]) =>
      LOCALES.flatMap((locale) => {
        const texts = purposes.map((purpose) => purpose[locale]);
        return new Set(texts).size === texts.length ? [] : [`${pair} (${locale}) repeats a purpose: ${texts.join(" | ")}`];
      }),
    );
    expect(problems).toEqual([]);
  });
});

describe("channel claims", () => {
  // The connection contract gives both desktop apps MCP as the primary mode and the CLI as a
  // fallback, so the map may call MCP their main channel and may not call it their only one.
  it("never describes the desktop apps as single-channel while their contract lists a fallback", () => {
    for (const surface of ["chatgpt-desktop", "claude-desktop"] as const) {
      expect(buildAgentConnectionContract({ surface })).toMatchObject({ primaryMode: "mcp", fallbackModes: ["cli"] });
    }
    const node = ARCHITECTURE_MAP.nodes.find((candidate) => candidate.id === "desktop");
    const edges = ARCHITECTURE_MAP.edges.filter((edge) => edge.from === "desktop");
    expect(node).toBeDefined();
    expect(edges.length).toBeGreaterThan(0);
    const singleChannel = { en: /\bonly\b/i, tr: /yalnızca|sadece|tek kanal/i };
    const problems = [node!.purpose, ...edges.map((edge) => edge.purpose)].flatMap((value) =>
      LOCALES.filter((locale) => singleChannel[locale].test(value[locale])).map((locale) => `${locale}: ${value[locale]}`),
    );
    expect(problems).toEqual([]);
  });
});

describe("public-content denylist", () => {
  it.each([
    ["IPv4 address", "reachable at 10.0.0.12 inside the cluster"],
    ["email address", "mail ops@example.com for access"],
    ["ssh", "lanes connect over SSH"],
    ["hosting provider", "runs on a Hetzner VPS"],
    ["hosting provider (proper noun)", "deployed to Render"],
    ["VPN or tunnel tool", "reachable only behind WireGuard"],
    ["SCREAMING_SNAKE env or constant name", "reads NEXT_PUBLIC_SUPABASE_URL at boot"],
    ["shell variable", "checked out under $FLEET_ROOT"],
    ["secret-key prefix", "token sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"],
    ["vault URI", "stored as vault://workspace/api-key"],
    [".env file", "flip the flag in .env and restart"],
    ["absolute user path", "cloned into /Users/someone/repo"],
    ["home-relative path", "token cached in ~/.serai"],
    ["source file extension", "implemented in janitor.ts"],
    ["wave code", "shipped in W2"],
    ["phase code", "a P0 fix"],
    ["ticket code", "tracked as SEC-1"],
    ["host:port", "served by serai-web:3091"],
    ["port number", "listens on port 3091"],
    ["port number", "bound to Port 80 on the host"],
    ["port number", "ports 3091 and 8443 stay closed"],
    ["port number", "set port: 3091 in the config"],
    ["port number", "started with port=3091"],
    ["port number", "3091 portunu dinler"],
    ["port number", "8443 numaralı port üzerinden"],
    ["CLI flag", "run it with --apply"],
    ["route or path literal", "see /api/health"],
    ["placeholder", "the <deploy-host> machine"],
    ["camelCase code identifier", "calls createRuntimeStore first"],
    ["internal status note", "the path is default-dark"],
    ["internal code name", "scored by Jev"],
    ["snake_case identifier", "rows land in tool_call_receipts"],
    ["domain other than serai.run / app.serai.run", "reach it at mcp.serai.run"],
  ])("catches a %s", (rule, sample) => {
    expect(denylistViolations(sample).some((violation) => violation.startsWith(rule))).toBe(true);
  });

  it.each([
    "Hetzner", "Contabo", "DigitalOcean", "Linode", "Vultr", "OVH", "OVHcloud", "Scaleway", "Heroku", "AWS", "Amazon Web Services",
    "EC2", "GCP", "Google Cloud", "Azure", "fly.io", "Render", "Railway", "a VPS", "Tailscale", "ZeroTier", "OpenVPN", "ngrok", "cloudflared",
  ])("catches the provider or tunnel name %s", (name) => {
    expect(denylistViolations(`the hub runs on ${name}`)).not.toEqual([]);
  });

  it.each(["SERAI_ACCESS_MODE", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "OPENAI_API_KEY", "HTTP_PROXY"])(
    "catches the env or constant name %s",
    (name) => {
      expect(denylistViolations(`configured by ${name}`).some((v) => v.startsWith("SCREAMING_SNAKE"))).toBe(true);
    },
  );

  it.each([
    "The web app lives at app.serai.run; the marketing site is serai.run.",
    "Cloudflare is the only public entry point: it terminates TLS and routes traffic to the hub.",
    "The page renders every layer, and railway-style wires connect the nodes.",
    "An agent asks the hub to run a tool (hub_invoke_tool over MCP).",
    "Compact, cited context for Claude Code, Codex, and Cursor.",
    "Coach on/off and dismissals, with receipts",
    "The yearly report 2026 lists every import 12 months back.",
    "A port is opened only on the private network, and 12 ports of the plugin exist.",
    "Destek paketi 2026 raporunu üretir.",
  ])("allows ordinary public copy: %s", (sample) => {
    expect(denylistViolations(sample)).toEqual([]);
  });

  it("finds nothing internal in any string, in either locale", () => {
    const problems = FIELDS.flatMap((field) =>
      localeStrings(field).flatMap(({ locale, text }) =>
        denylistViolations(text).map((violation) => `${field.path}.${locale}: ${violation} in ${JSON.stringify(text)}`),
      ),
    );
    expect(problems).toEqual([]);
  });
});
