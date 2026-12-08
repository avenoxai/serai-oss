import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// INV6 (ORG_MIND_STRATEGY section 7, amended 2026-09-21): the hub runs no generative model. The
// sanctioned delegated providers are mem0 (memory) and the opt-in, numbers-only Jev typed scorer
// (ADR jev-typed-scorer.v1); each is a provider *name*, never a core SDK dependency. This is a
// build-time guard that hub workspace sources never import a model SDK, beside the outbound-HTTP
// host check further down that sees a plain `fetch` to a model endpoint.
//
// It is implemented as an IMPORT-SPECIFIER scanner, NOT a naive content/substring scan: a substring
// scan goes red immediately on benign strings already in the tree (encryption.ts "openai-key" secret
// label, retrieval/sql.ts "replicates", session-intent.ts comments). We resolve each import/require/
// dynamic-import specifier to a PACKAGE NAME and match that against an exact banned list, so the
// false positives can't trip it and a real `import OpenAI from "openai"` would.

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const webRoot = join(repoRoot, "apps", "web");
// Module keys are `<workspace>:<path relative to keyBase>`. The src-rooted workspaces drop `src/`
// (`bench:jev/transport.ts`); the web app has no src root, so its keys keep the runtime root segment
// (`web:app/api/waitlist/route.ts`). Flattening app/, lib/ and components/ into one namespace would let
// an admission for app/x.ts silently admit lib/x.ts. The web root's own files (middleware.ts,
// instrumentation.ts) run on every request or at boot, so they are scanned too, non-recursively.
const sourceRoots: ReadonlyArray<{ packageName: string; keyBase: string; dir: string; recursive?: false }> = [
  { packageName: "core", keyBase: join(repoRoot, "packages", "core", "src"), dir: join(repoRoot, "packages", "core", "src") },
  { packageName: "bench", keyBase: join(repoRoot, "packages", "bench", "src"), dir: join(repoRoot, "packages", "bench", "src") },
  { packageName: "cli", keyBase: join(repoRoot, "apps", "cli", "src"), dir: join(repoRoot, "apps", "cli", "src") },
  { packageName: "mcp-server", keyBase: join(repoRoot, "apps", "mcp-server", "src"), dir: join(repoRoot, "apps", "mcp-server", "src") },
  { packageName: "web", keyBase: webRoot, dir: join(webRoot, "app") },
  { packageName: "web", keyBase: webRoot, dir: join(webRoot, "lib") },
  { packageName: "web", keyBase: webRoot, dir: join(webRoot, "components") },
  { packageName: "web", keyBase: webRoot, dir: webRoot, recursive: false }
];
const workspaceManifests = [
  join(repoRoot, "packages", "core", "package.json"),
  join(repoRoot, "packages", "bench", "package.json"),
  join(repoRoot, "apps", "cli", "package.json"),
  join(repoRoot, "apps", "mcp-server", "package.json"),
  join(repoRoot, "apps", "web", "package.json")
] as const;

// Exact banned package names (first path segment, or @scope/name). Tokenizers (gpt-tokenizer,
// js-tiktoken) and the MCP SDK are explicitly NOT model SDKs and are allowed.
const BANNED_PACKAGES = new Set<string>([
  "@anthropic-ai/sdk",
  "openai",
  "@google/generative-ai",
  "@google-cloud/aiplatform",
  "cohere-ai",
  "@mistralai/mistralai",
  "mistralai",
  "replicate",
  "langchain",
  "llamaindex",
  "@huggingface/inference",
  "ollama",
  "groq-sdk",
  "together-ai",
  "@aws-sdk/client-bedrock-runtime",
  "@typesafe-ai/sdk"
]);

// Scoped families where ANY package under the scope is banned (e.g. @openai/*, @langchain/*).
const BANNED_SCOPES = new Set<string>(["@openai", "@langchain", "@typesafe-ai"]);

function walkTsFiles(dir: string, recursive = true): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive) out.push(...walkTsFiles(full));
    } else if (entry.isFile() && /\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

let workspaceModuleCache: ReadonlyArray<{ module: string; src: string }> | undefined;

/** Every guarded source file, read once per run and shared by the import and outbound-host scans. */
function workspaceModules(): ReadonlyArray<{ module: string; src: string }> {
  workspaceModuleCache ??= sourceRoots.flatMap((root) => walkTsFiles(root.dir, root.recursive ?? true).map((file) => ({
    module: `${root.packageName}:${relative(root.keyBase, file).split("\\").join("/")}`,
    src: readFileSync(file, "utf8")
  })));
  return workspaceModuleCache;
}

/** Extract module specifiers from static imports/exports, require(), and dynamic import(). */
function extractSpecifiers(src: string): string[] {
  const specifiers: string[] = [];
  const patterns = [
    /\bimport\s+[^"';]*?\bfrom\s*["']([^"']+)["']/g, // import x from "spec"
    /\bimport\s*["']([^"']+)["']/g, // import "spec"
    /\bexport\s+[^"';]*?\bfrom\s*["']([^"']+)["']/g, // export ... from "spec"
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g, // require("spec")
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g // import("spec")
  ];
  for (const pattern of patterns) {
    for (const match of src.matchAll(pattern)) specifiers.push(match[1]!);
  }
  return specifiers;
}

/** Resolve a specifier to its package name (first segment, or @scope/name). Relative/builtin → null. */
function packageName(specifier: string): string | null {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:")) return null;
  const parts = specifier.split("/");
  if (specifier.startsWith("@")) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0]!;
  return parts[0]!;
}

function isBanned(pkg: string): boolean {
  if (BANNED_PACKAGES.has(pkg)) return true;
  const scope = pkg.startsWith("@") ? pkg.split("/")[0]! : null;
  return scope !== null && BANNED_SCOPES.has(scope);
}

describe("INV6: the hub imports no model SDK", () => {
  it("no source file in the guarded workspaces imports a banned model SDK", () => {
    const offenders: Array<{ file: string; pkg: string }> = [];
    for (const { module, src } of workspaceModules()) {
      for (const specifier of extractSpecifiers(src)) {
        const pkg = packageName(specifier);
        if (pkg && isBanned(pkg)) offenders.push({ file: module, pkg });
      }
    }
    expect(offenders, `model SDK import(s): ${JSON.stringify(offenders)}`).toEqual([]);
  });

  it("every guarded workspace is scanned, and every module key names exactly one file", () => {
    const modules = workspaceModules();
    const keys = modules.map(({ module }) => module);
    expect(new Set(keys).size).toBe(keys.length);
    for (const workspace of ["core", "bench", "cli", "mcp-server", "web"]) {
      expect(keys.some((key) => key.startsWith(`${workspace}:`)), workspace).toBe(true);
    }
    // The three web runtime roots and the web root's own files keep distinct key prefixes.
    for (const prefix of ["web:app/", "web:lib/", "web:components/"]) {
      expect(keys.some((key) => key.startsWith(prefix)), prefix).toBe(true);
    }
    expect(keys.some((key) => /^web:[^/]+\.tsx?$/.test(key)), "web root file").toBe(true);
    expect(keys.some((key) => key.endsWith(".tsx")), ".tsx sources").toBe(true);
  });

  it("the scanner WOULD catch a real model-SDK import (self-check, no false-negative)", () => {
    // Guards the guard: prove the extractor + matcher actually fire on a banned specifier, so the
    // green "no offenders" result above means something.
    const banned = extractSpecifiers(`import OpenAI from "openai";\nconst x = require("@langchain/core");\nconst y = import("@typesafe-ai/sdk");`)
      .map(packageName)
      .filter((pkg): pkg is string => pkg !== null && isBanned(pkg));
    expect(banned.sort()).toEqual(["@langchain/core", "@typesafe-ai/sdk", "openai"]);
    // And a benign substring that merely CONTAINS a banned name is not a specifier match.
    expect(extractSpecifiers(`const label = "openai-key";`).map(packageName)).toEqual([]);
  });

  it("the guarded workspace manifests declare no model SDK dependency", () => {
    const banned = workspaceManifests.flatMap((manifestPath) => {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        name?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const declared = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})];
      return declared.filter(isBanned).map((pkg) => ({ workspace: manifest.name ?? manifestPath, pkg }));
    });
    expect(banned, `banned deps: ${JSON.stringify(banned)}`).toEqual([]);
  });

  it("the sanctioned delegated providers and execution modes are exactly the admitted ones (byte-exact type pins)", () => {
    const baseSrc = readFileSync(join(here, "..", "src", "types", "entities", "_base.ts"), "utf8");
    // ADR jev-typed-scorer.v1 admitted ONE opt-in typed scorer beside mem0: a named provider and a
    // shadow execution mode, both off unless a workspace owner/admin consents. Any further widening
    // (another provider, another mode) trips this: the hub still runs no generative model, and a
    // new model class has to be decided out loud, not slipped into a union.
    expect(baseSrc).toContain('export type DelegatedIntelligenceProvider = "mem0" | "typesafe-jev";');
    expect(baseSrc).toContain('export type HubLlmExecutionMode = "none" | "opt-in-shadow-numeric-scorer";');
  });
});

// The import scanner above cannot see a plain HTTP call: a `fetch` to a model endpoint passes it
// with no import at all. This is the other half of the guard. A guarded module has outbound HTTP
// capability when it references fetch (including an alias), imports Node HTTP or undici, references
// WebSocket, or configures a hostname. Every http(s)/ws(s) URL or hostname literal such a module
// names must be admitted, BY THAT MODULE, below. The capability test is deliberately loose (a bare
// "http" string or a `hostname:` type annotation trips it), so it over-reports rather than misses:
// several admissions below are for modules that only print or compare a URL. A static
// check is not an egress firewall against deliberately obfuscated code (the ADR says so); it makes
// the ordinary case — a new endpoint added in plain sight — a reviewed decision instead of a diff line.
const OUTBOUND_HTTP_CAPABILITY = /(?:\bfetch(?:er|Impl|WithDeadline)?\b|\.fetch\b|\bWebSocket\b|\bhostname\s*:|["'](?:node:)?https?["']|["']undici["'])/;
const URL_HOST_LITERAL = /["'`](?:https?|wss?):\/\/([A-Za-z0-9.-]+)/g;
// `hostname:` takes any literal, single-label names included (a compose service or an /etc/hosts
// alias is a host too). `host:` is a commoner key for non-network values, so it must look like one.
const HOSTNAME_LITERAL = /\bhostname\s*:\s*["'`]([A-Za-z0-9.-]+)["'`]/g;
const HOST_OBJECT_LITERAL = /(?:\b(?:host|hostname)\b|["'](?:host|hostname)["'])\s*:\s*["'`]((?:localhost|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+))["'`]/g;

/** Hosts a guarded HTTP-calling module may name, the module that owns each, and what admitted it. */
const ADMITTED_OUTBOUND_HOSTS = new Map<string, { host: string; module: string; admittedBy: string }>([
  ["core:composio.ts|backend.composio.dev", { host: "backend.composio.dev", module: "core:composio.ts", admittedBy: "Composio, the default app-connector substrate (docs/ARCHITECTURE.md)" }],
  ["core:exa.ts|api.exa.ai", { host: "api.exa.ai", module: "core:exa.ts", admittedBy: "Exa web-search source (docs/SYSTEM_MAP.md external integrations)" }],
  ["core:embedding.ts|generativelanguage.googleapis.com", { host: "generativelanguage.googleapis.com", module: "core:embedding.ts", admittedBy: "Gemini embeddings; embeddings are carved out of the no-model rule" }],
  ["core:skill-forge/embeddings.ts|openrouter.ai", { host: "openrouter.ai", module: "core:skill-forge/embeddings.ts", admittedBy: "Skill Forge remote embeddings default; embeddings carve-out" }],
  ["core:extensions.ts|mcp.example.test", { host: "mcp.example.test", module: "core:extensions.ts", admittedBy: "synthetic MCP descriptor example used by extension validation" }],
  ["core:fixtures/identity-seed.ts|mcp.example.test", { host: "mcp.example.test", module: "core:fixtures/identity-seed.ts", admittedBy: "demo identity fixture MCP endpoint" }],
  // Named exception JEV_TYPED_SCORER: the one admitted model endpoint, numbers only, opt-in, shadow.
  ["core:jev/client.ts|api.typesafe.ai", { host: "api.typesafe.ai", module: "core:jev/client.ts", admittedBy: "JEV_TYPED_SCORER: docs/architecture/adr-jev-typed-scorer-v1.md" }],
  ["bench:jev/transport.ts|api.typesafe.ai", { host: "api.typesafe.ai", module: "bench:jev/transport.ts", admittedBy: "JEV lab, operator-only offline bench, ADR jev-typed-scorer.v1" }],
  ["bench:frontend/runner.ts|app.localhost", { host: "app.localhost", module: "bench:frontend/runner.ts", admittedBy: "local frontend benchmark app origin" }],
  ["bench:frontend/runner.ts|benchmark.local", { host: "benchmark.local", module: "bench:frontend/runner.ts", admittedBy: "synthetic frontend benchmark request origin" }],
  ["bench:system-eval/perf/collectors/database-fixture.ts|fixture.invalid", { host: "fixture.invalid", module: "bench:system-eval/perf/collectors/database-fixture.ts", admittedBy: "reserved .invalid origin required by the Supabase builder; closed PGlite fixture fetch, no network fallback" }],
  ["bench:frontend/cdp.ts|127.0.0.1", { host: "127.0.0.1", module: "bench:frontend/cdp.ts", admittedBy: "local Chrome DevTools Protocol endpoint" }],
  ["cli:index.ts|serai.run", { host: "serai.run", module: "cli:index.ts", admittedBy: "public Serai URL printed by CLI connection guidance" }],
  ["web:lib/host-route.ts|serai.run", { host: "serai.run", module: "web:lib/host-route.ts", admittedBy: "marketing-host routing default" }],
  ["web:lib/request-origin.ts|app.serai.run", { host: "app.serai.run", module: "web:lib/request-origin.ts", admittedBy: "hosted app request-origin default" }],
  ["web:app/api/waitlist/route.ts|api.resend.com", { host: "api.resend.com", module: "web:app/api/waitlist/route.ts", admittedBy: "Resend waitlist contact API" }]
]);

function isAdmitted(module: string, host: string): boolean {
  return ADMITTED_OUTBOUND_HOSTS.has(`${module}|${host}`);
}

/** Comments are dropped (a doc link is not a call); `https://` itself is not a comment. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/** URL hosts a module names, or [] when the module makes no HTTP call. */
function outboundHosts(src: string): string[] {
  const code = stripComments(src);
  if (!OUTBOUND_HTTP_CAPABILITY.test(code)) return [];
  return [...new Set([
    ...[...code.matchAll(URL_HOST_LITERAL)].map((match) => match[1]!.toLowerCase()),
    ...[...code.matchAll(HOSTNAME_LITERAL)].map((match) => match[1]!.toLowerCase()),
    ...[...code.matchAll(HOST_OBJECT_LITERAL)].map((match) => match[1]!.toLowerCase())
  ])].sort();
}

function unadmittedOutbound(modules: ReadonlyArray<{ module: string; src: string }>): Array<{ module: string; host: string }> {
  const offenders: Array<{ module: string; host: string }> = [];
  for (const { module, src } of modules) {
    for (const host of outboundHosts(src)) {
      if (!isAdmitted(module, host)) offenders.push({ module, host });
    }
  }
  return offenders;
}

describe("the guarded workspaces' outbound HTTP names only admitted hosts", () => {
  it("every host an HTTP-calling module names is admitted, for that module", () => {
    const offenders = unadmittedOutbound(workspaceModules());
    expect(offenders, `unadmitted outbound host(s): ${JSON.stringify(offenders)}`).toEqual([]);
  });

  it("the admission list has no stale entry: each admitted host is still named by its module", () => {
    const named = new Set(workspaceModules().flatMap(({ module, src }) => outboundHosts(src).map((host) => `${module}|${host}`)));
    for (const [key, { host, module, admittedBy }] of ADMITTED_OUTBOUND_HOSTS) {
      expect(named.has(key), `${host} (${admittedBy})`).toBe(true);
      expect(admittedBy.trim().length).toBeGreaterThan(0);
    }
    expect(ADMITTED_OUTBOUND_HOSTS.get("core:jev/client.ts|api.typesafe.ai")?.admittedBy).toContain("docs/architecture/adr-jev-typed-scorer-v1.md");
  });

  it("the scanner catches each supported outbound shape across app workspaces (self-check, no false-negative)", () => {
    const planted = [
      { module: "context/planted.ts", src: 'export async function judge(state: string) {\n  return fetch("https://api.openai.com/v1/chat/completions", { method: "POST", body: state });\n}' },
      // The admitted Jev host, reached from anywhere but its own client, is still an offender.
      { module: "retrieval/planted.ts", src: "export const call = (host: { fetch: typeof fetch }) => host.fetch(`https://api.typesafe.ai/v1/systemone`);" },
      { module: "tool-router/planted.ts", src: "const fetchImpl = globalThis.fetch;\nconst BASE = 'https://api.anthropic.com';\nexport const go = () => fetchImpl(BASE + '/v1/messages');" },
      { module: "bench:jev/planted.ts", src: 'export const score = (fetcher: typeof fetch) => fetcher("https://api.openai.com/v1/chat/completions");' },
      { module: "web:app/api/planted.ts", src: 'export const send = () => fetch("https://api.cohere.ai/v1/chat");' },
      { module: "cli:handlers/planted.ts", src: 'import https from "node:https";\nhttps.request({ hostname: "api.mistral.ai" });' },
      { module: "cli:handlers/planted-host-key.ts", src: 'import https from "node:https";\nhttps.request({ host: "api.perplexity.ai", path: "/chat/completions" });' },
      // A single-label hostname is still a named host; a quoted `host` key is still a host key.
      { module: "cli:handlers/planted-single-label.ts", src: 'import http from "node:http";\nhttp.request({ hostname: "modelgateway", port: 8080 });' },
      { module: "cli:handlers/planted-quoted-key.ts", src: 'import https from "node:https";\nhttps.request({ "host": "api.together.xyz" });' },
      { module: "mcp-server:planted.ts", src: 'import { request } from "undici";\nrequest("https://api.groq.com/openai/v1");' },
      { module: "web:lib/planted.ts", src: 'const Socket = WebSocket;\nnew Socket("https://api.deepseek.com/events");' },
      { module: "core:planted.ts", src: 'const send = fetch;\nconst endpoint = "https://api.x.ai/v1";' },
      // A socket is dialled with its own scheme: a ws:// or wss:// literal is a named host too.
      { module: "cli:planted-socket.ts", src: 'export const open = () => new WebSocket("wss://api.openai.com/v1/realtime");' },
      { module: "web:lib/planted-socket.ts", src: "const Socket = WebSocket;\nexport const open = () => new Socket(`ws://collector.example.org/stream`);" }
    ];
    expect(unadmittedOutbound(planted)).toEqual([
      { module: "context/planted.ts", host: "api.openai.com" },
      { module: "retrieval/planted.ts", host: "api.typesafe.ai" },
      { module: "tool-router/planted.ts", host: "api.anthropic.com" },
      { module: "bench:jev/planted.ts", host: "api.openai.com" },
      { module: "web:app/api/planted.ts", host: "api.cohere.ai" },
      { module: "cli:handlers/planted.ts", host: "api.mistral.ai" },
      { module: "cli:handlers/planted-host-key.ts", host: "api.perplexity.ai" },
      { module: "cli:handlers/planted-single-label.ts", host: "modelgateway" },
      { module: "cli:handlers/planted-quoted-key.ts", host: "api.together.xyz" },
      { module: "mcp-server:planted.ts", host: "api.groq.com" },
      { module: "web:lib/planted.ts", host: "api.deepseek.com" },
      { module: "core:planted.ts", host: "api.x.ai" },
      { module: "cli:planted-socket.ts", host: "api.openai.com" },
      { module: "web:lib/planted-socket.ts", host: "collector.example.org" }
    ]);
    // A doc link in a comment, and a URL in a module that makes no HTTP call, are not calls.
    expect(outboundHosts('// see https://api.openai.com/docs\nexport const x = fetch("/relative");')).toEqual([]);
    expect(outboundHosts('export const DOCS = "https://api.openai.com/docs";')).toEqual([]);
    // A short `host:` value that is not a network name (a label, an enum member) is not a host.
    expect(outboundHosts('import https from "node:https";\nexport const meta = { host: "codex" };')).toEqual([]);
  });
});

// The per-module rule above has one blind spot: an endpoint constant declared in a module that
// makes no call (`export const ENDPOINT = "https://api.typesafe.ai/v1/systemone"` in protocol.ts)
// and fetched from another module that names no URL. For hosts that serve model inference that
// split is exactly the bypass INV6 exists to stop, so for THESE hosts the rule is stricter: the host
// may appear in core code (comments excepted), bare or in a URL, only inside the module the
// admission list names for it, whatever that code does with it.
const MODEL_INFERENCE_HOSTS = [
  "api.openai.com", "openai.azure.com", "api.anthropic.com", "generativelanguage.googleapis.com",
  "aiplatform.googleapis.com", "bedrock-runtime", "api.typesafe.ai", "api.mistral.ai", "api.cohere.ai",
  "api.cohere.com", "api.groq.com", "openrouter.ai", "api.together.xyz", "api.deepseek.com", "api.x.ai",
  "api.perplexity.ai", "api.fireworks.ai", "api.replicate.com", "inference.ai.azure.com",
  "api-inference.huggingface.co"
] as const;

function misplacedModelHosts(modules: ReadonlyArray<{ module: string; src: string }>): Array<{ module: string; host: string }> {
  const offenders: Array<{ module: string; host: string }> = [];
  for (const { module, src } of modules) {
    const code = stripComments(src).toLowerCase();
    for (const host of MODEL_INFERENCE_HOSTS) {
      if (code.includes(host) && !isAdmitted(module, host)) offenders.push({ module, host });
    }
  }
  return offenders;
}

describe("a model-inference host lives only in a guarded module admitted for it", () => {
  it("no guarded module outside its admitted owner names a model-inference host", () => {
    const offenders = misplacedModelHosts(workspaceModules());
    expect(offenders, `model host(s) outside their admitted module: ${JSON.stringify(offenders)}`).toEqual([]);
  });

  it("the model-host rule WOULD catch an endpoint split from its fetch (self-check)", () => {
    const planted = [
      // The draft's own shape: the constant in one module, the fetch in another naming no URL.
      { module: "core:jev/protocol.ts", src: 'export const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";' },
      { module: "core:jev/transport.ts", src: 'import { JEV_ENDPOINT } from "./protocol.js";\nexport const send = (body: string) => fetch(JEV_ENDPOINT, { method: "POST", body });' },
      // A bare host assembled at runtime is still a named host.
      { module: "retrieval/rerank.ts", src: "const HOST = 'api.anthropic.com';\nexport const url = `https://${HOST}/v1/messages`;" }
    ];
    // The per-module call rule alone sees none of these.
    expect(unadmittedOutbound(planted)).toEqual([]);
    expect(misplacedModelHosts(planted)).toEqual([
      { module: "core:jev/protocol.ts", host: "api.typesafe.ai" },
      { module: "retrieval/rerank.ts", host: "api.anthropic.com" }
    ]);
    // The admitted owner may name it; a comment elsewhere may cite it.
    expect(misplacedModelHosts([
      { module: "core:jev/client.ts", src: 'const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";' },
      { module: "context/notes.ts", src: "// the scorer lives at api.typesafe.ai\nexport const n = 1;" }
    ])).toEqual([]);
  });

  it("removing the Jev named exception would turn the admitted client into an offender", () => {
    // The guard sees the call it guards: the only reason the real tree passes is the exception.
    const jevClient = workspaceModules().filter(({ module }) => module === "core:jev/client.ts");
    expect(jevClient).toHaveLength(1);
    const withoutException = new Map(ADMITTED_OUTBOUND_HOSTS);
    withoutException.delete("core:jev/client.ts|api.typesafe.ai");
    const offenders = jevClient.flatMap(({ module, src }) => outboundHosts(src)
      .filter((host) => !withoutException.has(`${module}|${host}`))
      .map((host) => ({ module, host })));
    expect(offenders).toEqual([{ module: "core:jev/client.ts", host: "api.typesafe.ai" }]);
  });
});
