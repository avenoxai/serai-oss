import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Command } from "@oclif/core";
import { createDemoDataset, createEmptyDataset, JsonlHubStore, persistMirrorSnapshot, upsertSyncScope } from "@serai/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { syncScopeRegistryPath } from "../src/agent-config.js";
import { printHuman, printHumanForCommand } from "../src/dispatch/print-human.js";
import { handleSyncStatusCommand } from "../src/handlers/sync.js";
import { runHub } from "./cli-subprocess-helpers.js";

// End-to-end human rendering pins (A-CLI-04). `hubHuman` drives the Hub command's own human
// emit (the private printHuman method behind every non-JSON verb) with a captured `log`, so the
// prelude/epilogue logic that lives around the renderer is pinned byte-for-byte; `render` drives
// the exported renderer directly. Both must stay identical while that logic moves between files.

type HubHumanHarness = {
  log(line: string): void;
  printHuman(command: string, payload: unknown): Promise<void>;
};

let HubClass: typeof import("../src/index.js").Hub;

beforeAll(async () => {
  // Importing the entrypoint auto-runs `Hub.run(process.argv)`; stub it for the import only.
  const autoRun = vi.spyOn(Command, "run").mockResolvedValue(undefined);
  try {
    ({ Hub: HubClass } = await import("../src/index.js"));
  } finally {
    autoRun.mockRestore();
  }
});

async function hubHumanInto(lines: string[], command: string, payload: unknown): Promise<void> {
  const hub = Object.create(HubClass.prototype) as HubHumanHarness;
  hub.log = (line: string) => {
    lines.push(line);
  };
  await hub.printHuman(command, payload);
}

async function hubHuman(command: string, payload: unknown): Promise<string[]> {
  const lines: string[] = [];
  await hubHumanInto(lines, command, payload);
  return lines;
}

function render(command: string, payload: unknown): string[] {
  const lines: string[] = [];
  printHuman(command, payload, (line) => lines.push(line));
  return lines;
}

describe("vault status health rendering", () => {
  it("runs the real CLI with JSON health over a disposable local store without writing to it", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "serai-vault-health-cli-"));
    try {
      const storePath = join(fixtureRoot, "fixture.jsonl");
      const store = new JsonlHubStore(createDemoDataset(), storePath);
      store.appendContextSource({
        id: "ctx_health_cli_fixture", workspaceId: "ws_demo", projectId: "proj_serai",
        scope: "project", type: "obsidian-vault", name: "Fixture Vault", alias: "health-cli-fixture",
        rootUri: "obsidian://health-cli-fixture", includeGlobs: ["**/*.md"], excludeGlobs: [],
        indexStrategy: "manual", enabled: true,
        metadata: { vaultSync: { schemaVersion: 1, syncMode: "folder", manifest: {} } }
      });
      store.upsertDocument({
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
        contextSourceId: "ctx_health_cli_fixture", path: "notes/start.md", content: "# Start\n[[Missing]]"
      });
      const before = readFileSync(storePath, "utf8");
      const result = await runHub([
        "vault", "status", "--health", "--json", "--contextSource", "health-cli-fixture",
        "--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--staleAfterDays", "30"
      ], { SERAI_STORE_PATH: storePath }, "", fixtureRoot);
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        health: { basis: "last-synced", summary: { total: 1, unresolvedLinks: 1, stale: 0, needsReindex: 0 } }
      });
      expect(readFileSync(storePath, "utf8")).toBe(before);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it.each(["vault-status", "vault:status"])("renders %s with English health labels, reason codes and next steps", (command) => {
    const lines = render(command, {
      source: { id: "ctx_fixture", name: "Fixture Vault" },
      manifestCount: 3, skippedCount: 3, lastSyncedAt: "2026-10-03T10:00:00.000Z",
      health: {
        basis: "last-synced", evaluatedAt: "2026-10-03T12:00:00.000Z",
        summary: { total: 3, unresolvedLinks: 2, stale: 1, needsReindex: 1 },
        skippedByReason: { attachment: 2, secret: 1 }
      }
    });
    expect(lines).toEqual([
      "Serai vault: Fixture Vault",
      "  manifest entries: 3",
      "  skipped entries: 3",
      "  last synced: 2026-10-03T10:00:00.000Z",
      "  health: last synced snapshot (local files not re-read)",
      "  evaluated at: 2026-10-03T12:00:00.000Z",
      "  readable active documents: 3",
      "  unresolved links: 2",
      "  stale documents: 1",
      "  documents needing reindex: 1",
      "  skipped (attachment): 2",
      "  skipped (secret): 1",
      "  next: fix the unresolved links in the vault, then sync again",
      "  next: reindex the affected documents",
      "  next: review the stale notes at their source"
    ]);
  });

  it("prints only ASCII English health lines", () => {
    const lines = render("vault:status", {
      source: { id: "ctx_fixture", name: "Fixture Vault" },
      health: {
        basis: "last-synced", evaluatedAt: "2026-10-03T12:00:00.000Z",
        summary: { total: 1, unresolvedLinks: 1, stale: 1, needsReindex: 1 },
        skippedByReason: { attachment: 1, canvas: 1, excalidraw: 1, "embedded-attachment": 1, symlink: 1, "too-large": 1, "excluded-by-glob": 1, secret: 1, other: 1 }
      }
    });
    for (const line of lines) expect(line, line).toMatch(/^[\x20-\x7e]+$/);
  });

  it("renders a reason key outside the fixed vocabulary as other, never verbatim", () => {
    const canary = "notes/canary-reason-path.md";
    const lines = render("vault:status", { health: {
      evaluatedAt: "2026-10-03T12:00:00.000Z", summary: { total: 0, unresolvedLinks: 0, stale: 0, needsReindex: 0 },
      skippedByReason: { [canary]: 4 }
    } });
    expect(lines).toContain("  skipped (other): 4");
    expect(lines.join("\n")).not.toContain("canary-reason-path");
  });

  it("warns about an unsynced empty source without interpreting zero counts as missing data", () => {
    const lines = render("vault:status", { health: {
      evaluatedAt: "2026-10-03T12:00:00.000Z", summary: { total: 0, unresolvedLinks: 0, stale: 0, needsReindex: 0 }, skippedByReason: {}
    } });
    expect(lines).toContain("  warning: no completed sync yet");
    expect(lines).toContain("  unresolved links: 0");
    expect(lines.some((line) => line.startsWith("  next:"))).toBe(false);
  });

  it("preserves the plain status output when health is omitted", () => {
    expect(render("vault:status", { source: { id: "ctx_fixture", name: "Fixture Vault" }, manifestCount: 2, skippedCount: 0 })).toEqual([
      "Serai vault: Fixture Vault", "  manifest entries: 2", "  skipped entries: 0"
    ]);
  });
});

// Fake claim values, assembled so this file never carries a contiguous claim-shaped literal.
const FULL_CLAIM_CODE = ["SERAI", "FAKE", "TEST", "QZ7K"].join("-");
const CLAIM_PREVIEW = "…QZ7K";
const CLAIM_URL = ["https://hub.example.invalid/agents#code=", encodeURIComponent(FULL_CLAIM_CODE)].join("");

function hostedEnrollment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: "enrolled",
    backend: "supabase",
    agentId: "agent_fixture",
    surface: "codex",
    tokenPreview: "…tok1",
    claimCode: FULL_CLAIM_CODE,
    claimCodePreview: CLAIM_PREVIEW,
    claimUrl: CLAIM_URL,
    claimExpiresAt: "2026-10-03T12:00:00.000Z",
    hubUrl: "https://hub.example.invalid/app",
    agentConfigPath: "/fixture/home/.serai/agent.codex.json",
    machineLabel: "fixture",
    agentConfigPersisted: true,
    ...overrides
  };
}

const BYPASS_BANNER_ENV = [
  "========================================================================",
  "  !!!  GOVERNANCE BYPASSED — ungoverned session  !!!",
  "       source: env SERAI_BYPASS",
  "       Serai hooks exit silently in this tree before any hub contact:",
  "       no policy, no approvals, and NO receipts are recorded.",
  "       Remove the .serai-bypass marker (or unset SERAI_BYPASS) to restore governance.",
  "========================================================================",
  ""
];

describe("Hub human output: join", () => {
  it("prints exactly the continuation command and nothing else", async () => {
    expect(await hubHuman("join", {
      connectState: {
        state: "bound",
        nextAction: { command: "/hooks", instruction: "ignored when a command is present" }
      },
      humanLines: ["must not print"],
      enrollment: hostedEnrollment()
    })).toEqual(["/hooks"]);
  });

  it("falls back to the next-action instruction when there is no command", async () => {
    expect(await hubHuman("join", {
      connectState: { state: "awaiting-browser", nextAction: { instruction: "Open the invitation link in a browser." } }
    })).toEqual(["Open the invitation link in a browser."]);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a string", "text"],
    ["an array", []],
    ["an empty record", {}],
    ["a connectState without nextAction", { connectState: { state: "bound" } }],
    ["a non-record connectState", { connectState: "bound" }],
    ["an empty nextAction", { connectState: { nextAction: {} } }],
    ["a non-string command and instruction", { connectState: { nextAction: { command: 7, instruction: ["x"] } } }]
  ])("throws and prints nothing for %s", async (_label, payload) => {
    const lines: string[] = [];
    await expect(hubHumanInto(lines, "join", payload)).rejects.toThrow(
      /^hub join did not resolve a continuation instruction\.$/
    );
    expect(lines).toEqual([]);
  });
});

describe("Hub human output: connect enrollment masking", () => {
  it("prints only the claim-code preview, never the full code or the claim URL", async () => {
    const payload = {
      mode: "plan",
      surfaces: ["codex"],
      workspaceId: "ws_fixture",
      projectId: "proj_fixture",
      connectState: { state: "needs-binding", nextAction: { command: "hub connect --apply" } },
      enrollment: hostedEnrollment()
    };
    const lines = await hubHuman("connect", payload);
    expect(lines).toEqual([
      "Connect state: needs-binding",
      "Next: hub connect --apply",
      "Serai connect — plan / dry-run",
      "surfaces: codex",
      "workspace: ws_fixture",
      "project: proj_fixture",
      "\nAgent identity enrolled: agent_fixture (codex)",
      "  token preview: …tok1 (stored: /fixture/home/.serai/agent.codex.json, mode 0600)",
      `  claim code (shown once): ${CLAIM_PREVIEW}`,
      "  expires: 2026-10-03T12:00:00.000Z",
      "  Sign in at https://hub.example.invalid and paste the code to re-home this agent into your workspace.",
      "\nThis was a dry run. Re-run without --dryRun to connect now."
    ]);
    const human = lines.join("\n");
    expect(human).not.toContain(FULL_CLAIM_CODE);
    expect(human).not.toContain(CLAIM_URL);
    expect(human).not.toContain(encodeURIComponent(FULL_CLAIM_CODE));
    expect(human).not.toContain("claim URL");
    expect(human).not.toContain("#code=");
    // The mask works on a copy: the caller's payload keeps the one-time values.
    expect(payload.enrollment.claimCode).toBe(FULL_CLAIM_CODE);
    expect(payload.enrollment.claimUrl).toBe(CLAIM_URL);
  });

  it("is load-bearing: the bare renderer would print the full code and URL for the same payload", () => {
    const human = render("connect", { mode: "plan", enrollment: hostedEnrollment() }).join("\n");
    expect(human).toContain(`claim code (shown once): ${FULL_CLAIM_CODE}`);
    expect(human).toContain(`claim URL: ${CLAIM_URL}`);
  });

  it.each([
    ["absent", {}],
    ["non-string", { claimCodePreview: 1234 }],
    ["null", { claimCodePreview: null }]
  ])("omits the claim-code line entirely when the preview is %s", async (_label, previewOverride) => {
    const enrollment = hostedEnrollment();
    delete enrollment.claimCodePreview;
    const lines = await hubHuman("connect", { mode: "plan", enrollment: { ...enrollment, ...previewOverride } });
    const human = lines.join("\n");
    expect(lines.some((line) => line.includes("claim code"))).toBe(false);
    expect(human).not.toContain(FULL_CLAIM_CODE);
    expect(human).not.toContain("claim URL");
    expect(lines).toContain("  expires: 2026-10-03T12:00:00.000Z");
  });

  it("masks a local-store enrollment the same way and keeps its local guidance", async () => {
    const lines = await hubHuman("connect", {
      mode: "plan",
      enrollment: hostedEnrollment({ backend: "jsonl", storePath: "/fixture/home/hub-store.jsonl" })
    });
    expect(lines.slice(4)).toEqual([
      "\nAgent identity enrolled: agent_fixture (codex)",
      "  token preview: …tok1 (stored: /fixture/home/.serai/agent.codex.json, mode 0600)",
      `  claim code (shown once): ${CLAIM_PREVIEW}`,
      "  expires: 2026-10-03T12:00:00.000Z",
      "  Local enrollment (jsonl): /fixture/home/hub-store.jsonl.",
      "  The local owner manages this store. Use approval decide for local approvals; an explicit --ownerOverride is required to approve your own request.",
      "  This claim code belongs to the local store; it cannot be claimed on the hosted app.",
      "\nThis was a dry run. Re-run without --dryRun to connect now."
    ]);
    expect(lines.join("\n")).not.toContain(FULL_CLAIM_CODE);
  });

  it("prints a reused identity without any claim material", async () => {
    const lines = await hubHuman("connect", {
      mode: "plan",
      enrollment: hostedEnrollment({ status: "reused" })
    });
    expect(lines.slice(4)).toEqual([
      "\nAgent identity: agent_fixture (codex, token …tok1) — already claimed.",
      "  config: /fixture/home/.serai/agent.codex.json",
      "\nThis was a dry run. Re-run without --dryRun to connect now."
    ]);
  });

  it("renders a connect payload without enrollment through the plain renderer", async () => {
    const payload = { mode: "plan", surfaces: ["codex", "claude-code"], warnings: ["fixture warning"] };
    expect(await hubHuman("connect", payload)).toEqual(render("connect", payload));
  });
});

describe("Hub human output: connect-state prelude", () => {
  it.each(["connect", "doctor"])("prints the prelude for %s only when both state and continuation exist", async (command) => {
    const withBoth = await hubHuman(command, {
      connectState: { state: "bound", nextAction: { instruction: "Restart the client." } }
    });
    expect(withBoth.slice(0, 2)).toEqual(["Connect state: bound", "Next: Restart the client."]);

    const stateOnly = await hubHuman(command, { connectState: { state: "bound" } });
    expect(stateOnly.some((line) => line.startsWith("Connect state:"))).toBe(false);
    expect(stateOnly.some((line) => line.startsWith("Next:"))).toBe(false);
  });

  it("stringifies a non-string state verbatim", async () => {
    const lines = await hubHuman("connect", { connectState: { state: 3, nextAction: { command: "hub doctor" } } });
    expect(lines.slice(0, 2)).toEqual(["Connect state: 3", "Next: hub doctor"]);
  });

  it.each(["status", "whoami", "session-start"])("never prints the prelude for %s", async (command) => {
    const payload = { connectState: { state: "bound", nextAction: { command: "/hooks" } } };
    expect(await hubHuman(command, payload)).toEqual(render(command, payload));
  });
});

describe("Hub human output: doctor epilogue", () => {
  const GiB = 1024 ** 3;

  it("renders doctor advisories as informational findings", async () => {
    const lines = await hubHuman("doctor", {
      allWired: true,
      surfaces: [],
      advisories: [
        { detail: "Existing skill skill_reserved uses the reserved slug \"doctor\"." },
        { detail: "Host-command config directory /fixture/config has mode 0770." }
      ]
    });
    expect(lines).toContain("\nAdvisories (informational):");
    expect(lines).toContain("  - Existing skill skill_reserved uses the reserved slug \"doctor\".");
    expect(lines).toContain("  - Host-command config directory /fixture/config has mode 0770.");
  });

  it("appends Host pressure and the Runtime provenance block after the renderer, in order", async () => {
    const payload = {
      allWired: false,
      surfaces: [],
      connectState: { state: "bound", nextAction: { command: "hub session-start" } },
      hostResources: {
        swapTotalBytes: 2 * GiB,
        swapUsedBytes: GiB / 2,
        nodeProcessCount: 0,
        mcpProcessCount: null,
        possibleMcpHostProcessCount: 5
      },
      hostPressureReason: "swap is above the comfort threshold",
      identity: { source: "agent-config", agentId: "agent_fixture", verified: true, divergent: false },
      runtime: {
        cli: { commit: "abc1234", builtAt: "2026-10-01T00:00:00.000Z", bundleSha256: "f00d", current: true },
        mcp: {
          launchMode: "bundle",
          distStale: true,
          distNewestAt: "2026-10-01T01:00:00.000Z",
          srcNewestAt: "2026-10-01T02:00:00.000Z",
          processes: [
            { pid: 4242, startedAt: "2026-10-01T00:30:00.000Z", predatesSource: true },
            "not-a-record",
            { pid: 4343 }
          ]
        }
      },
      restartRequired: true,
      restartReasons: ["mcp-predates-source", 7],
      restartFixes: [{ reason: "mcp-predates-source", fix: "Restart the client." }, "skip", {}]
    };
    expect(await hubHuman("doctor", payload)).toEqual([
      "Connect state: bound",
      "Next: hub session-start",
      "Serai doctor — wiring incomplete",
      "\nNo local agent surfaces detected. Run `hub connect --surfaces <surface>` to wire one.",
      "Host pressure: swap=0.50/2.00 GiB node=0 named-mcp=unavailable possible-mcp-hosts=5",
      "  swap is above the comfort threshold",
      "\nRuntime provenance:",
      "  CLI commit=abc1234 builtAt=2026-10-01T00:00:00.000Z sha256=f00d current=true",
      "  MCP launch=bundle distStale=true distNewestAt=2026-10-01T01:00:00.000Z srcNewestAt=2026-10-01T02:00:00.000Z",
      "  MCP pid=4242 startedAt=2026-10-01T00:30:00.000Z predatesSource=true",
      "  MCP pid=4343 startedAt=unknown predatesSource=false",
      "  identity source=agent-config agent=agent_fixture verified=true divergent=false",
      "  restartRequired=true reasons=mcp-predates-source,7",
      "  fix[mcp-predates-source]: Restart the client.",
      "  fix[unknown]: "
    ]);
  });

  it("falls back to 'unavailable' and 'unknown' when host and runtime facts are missing", async () => {
    expect(await hubHuman("doctor", { allWired: true, hostResources: { swapTotalBytes: GiB } })).toEqual([
      "Serai doctor — all surfaces wired",
      "\nNo local agent surfaces detected. Run `hub connect --surfaces <surface>` to wire one.",
      "Host pressure: swap=unavailable node=unavailable named-mcp=unavailable possible-mcp-hosts=unavailable",
      "\nRuntime provenance:",
      "  CLI commit=unknown builtAt=unknown sha256=unknown current=false",
      "  MCP launch=unknown distStale=false distNewestAt=unknown srcNewestAt=unknown",
      "  restartRequired=false reasons=none"
    ]);
  });

  it("omits the Host pressure line (and its reason) without hostResources but keeps provenance", async () => {
    const lines = await hubHuman("doctor", {
      allWired: true,
      hostPressureReason: "must not print without hostResources",
      identity: { agentId: "agent_fixture" }
    });
    expect(lines.some((line) => line.startsWith("Host pressure"))).toBe(false);
    expect(lines.join("\n")).not.toContain("must not print");
    expect(lines.slice(-4)).toEqual([
      "  CLI commit=unknown builtAt=unknown sha256=unknown current=false",
      "  MCP launch=unknown distStale=false distNewestAt=unknown srcNewestAt=unknown",
      "  identity source=unknown agent=agent_fixture verified=false divergent=false",
      "  restartRequired=false reasons=none"
    ]);
  });

  it("prints each SQLite ledger permission warning with its chmod fix, and nothing when there is none", () => {
    const lines = render("doctor", {
      allWired: true,
      surfaces: [],
      sqliteLedger: {
        path: "/var/serai/hub.sqlite",
        findings: [
          { detail: "SQLite governance ledger /var/serai/hub.sqlite has mode 0644.", fix: "chmod 600 /var/serai/hub.sqlite" },
          { detail: "SQLite governance ledger directory /var/serai has mode 0755.", fix: "chmod 700 /var/serai" }
        ]
      }
    });
    expect(lines).toEqual([
      "Serai doctor — all surfaces wired",
      "\nNo local agent surfaces detected. Run `hub connect --surfaces <surface>` to wire one.",
      "\nLocal SQLite ledger: /var/serai/hub.sqlite",
      "  warning: SQLite governance ledger /var/serai/hub.sqlite has mode 0644.",
      "  fix: chmod 600 /var/serai/hub.sqlite",
      "  warning: SQLite governance ledger directory /var/serai has mode 0755.",
      "  fix: chmod 700 /var/serai"
    ]);
    const quiet = render("doctor", { allWired: true, surfaces: [], sqliteLedger: { path: "/var/serai/hub.sqlite", findings: [] } });
    expect(quiet.join("\n")).not.toMatch(/SQLite ledger/);
    expect(render("doctor", { allWired: true, surfaces: [] }).join("\n")).not.toMatch(/SQLite ledger/);
  });

  it("prints doctor notices only on the quiet doctor channel", () => {
    const lines = render("doctor", {
      allWired: true,
      surfaces: [],
      doctorNotices: [{ detail: "A diagnostic needs attention.", remediation: "Take the bounded next step." }]
    });
    expect(lines).toContain("\nOperator notices:");
    expect(lines).toContain("  warning: A diagnostic needs attention.");
    expect(lines).toContain("  next: Take the bounded next step.");
  });

  it("does not append the epilogue for a non-record doctor payload", async () => {
    expect(await hubHuman("doctor", "plain text")).toEqual(render("doctor", "plain text"));
    expect(await hubHuman("doctor", null)).toEqual(render("doctor", null));
  });
});

describe("Hub human output: context-stats epilogue", () => {
  const base = {
    window: { since: "2026-10-01T00:00:00.000Z", until: "2026-10-02T00:00:00.000Z" },
    totalInjections: 5,
    totalDocumentInjections: 9,
    distinctDocsInjected: 3,
    neverUsedInjectedDocs: [{ documentId: "doc_a" }],
    usedButNeverInjectedDocs: [],
    suggestedThreshold: { value: 0.42, direction: "raise", reason: "many injected docs go unused" }
  };
  const baseLines = [
    "Context stats 2026-10-01T00:00:00.000Z to 2026-10-02T00:00:00.000Z",
    "injections: 5 events, 9 document pointers, 3 distinct docs",
    "never-used injected docs: 1",
    "used but never injected docs: 0",
    "suggested threshold: 0.42 (raise)",
    "reason: many injected docs go unused"
  ];

  it("appends the injection cost, budget and coverage lines after the renderer", async () => {
    expect(await hubHuman("context-stats", {
      ...base,
      injectionCost: {
        aggregate: {
          fires: 4,
          zeroSelectionFires: 1,
          zeroSelectionShare: 0.25,
          tokensConsumed: { total: 400, average: 100, p50: 90, p90: 150 },
          tokenBudget: { utilization: 0.4 }
        },
        coverage: { complete: false, note: "hook events truncated" }
      }
    })).toEqual([
      ...baseLines,
      "injection cost: 4 fires, 1 zero-selection (share 0.25), tokens total=400 avg=100 p50=90 p90=150",
      "injection budget utilization: 0.4",
      "injection coverage: false; hook events truncated"
    ]);
  });

  it("zero-fills an aggregate with empty token blocks and defaults an empty coverage", async () => {
    expect(await hubHuman("context-stats", {
      ...base,
      injectionCost: { aggregate: { tokensConsumed: {}, tokenBudget: {} }, coverage: {} }
    })).toEqual([
      ...baseLines,
      "injection cost: 0 fires, 0 zero-selection (share 0), tokens total=0 avg=0 p50=0 p90=0",
      "injection budget utilization: 0",
      "injection coverage: unknown; no coverage note"
    ]);
  });

  it("prints no cost lines when the aggregate lacks a token budget, but still prints coverage", async () => {
    expect(await hubHuman("context-stats", {
      ...base,
      injectionCost: { aggregate: { fires: 2, tokensConsumed: { total: 1 } }, coverage: { complete: true } }
    })).toEqual([...baseLines, "injection coverage: true; no coverage note"]);
  });

  it("adds nothing without injectionCost", async () => {
    expect(await hubHuman("context-stats", base)).toEqual(baseLines);
  });
});

describe("Hub human output: bench-run comparator epilogue", () => {
  const comparatorPayload = () => ({
    byteStable: { candidate: true, incumbent: true },
    delta: { composite: 0.05 },
    candidate: { composite: 0.95 },
    incumbent: { composite: 0.9 },
    candidateHash: "sha256:fixture",
    passed: true,
    composite: 0.95,
    counts: { scenarioCount: 1, passedCount: 1, failedCount: 0, knownGapCount: 0, violationCount: 0 },
    rows: [{ id: "scenario-a", decision: "allow", composite: 0.95, passed: true, knownGap: null, violations: 0 }],
    corpusDir: "/fixture/corpus",
    receipt: null,
    determinism: { scoredAt: "2026-10-01T00:00:00.000Z", coreClock: "scenario.dataset.nowIso", note: "fixture" }
  });

  it("appends the comparator JSON in a fixed key order after the renderer", async () => {
    const payload = comparatorPayload();
    const lines = await hubHuman("bench-run", payload);
    expect(lines.slice(0, -1)).toEqual(render("bench-run", payload));
    expect(lines.at(-1)).toBe(
      "{\"incumbent\":{\"composite\":0.9},\"candidate\":{\"composite\":0.95},\"delta\":{\"composite\":0.05},"
      + "\"candidateHash\":\"sha256:fixture\",\"byteStable\":{\"candidate\":true,\"incumbent\":true}}"
    );
  });

  it.each([
    ["candidateHash missing", { candidateHash: undefined }],
    ["candidateHash not a string", { candidateHash: 7 }],
    ["incumbent missing", { incumbent: undefined }],
    ["candidate an array", { candidate: [] }],
    ["delta null", { delta: null }],
    ["byteStable a string", { byteStable: "yes" }]
  ])("omits the comparator JSON when %s", async (_label, override) => {
    const payload = { ...comparatorPayload(), ...override };
    expect(await hubHuman("bench-run", payload)).toEqual(render("bench-run", payload));
  });
});

describe("Hub human output: commands without wrappers", () => {
  it.each([
    ["whoami", { actorId: "agent_a", workspaceId: "ws_a" }],
    ["status", { pendingApprovals: 1 }],
    ["memory-add", { humanLines: ["stored"] }],
    ["unknown-verb", { a: 1 }],
    ["context-stats", ["array payloads skip the record-only epilogue"]]
  ])("matches the bare renderer for %s", async (command, payload) => {
    expect(await hubHuman(command, payload)).toEqual(render(command, payload));
  });
});

describe("printHuman renderer branches", () => {
  it("renders whoami with unbound/global defaults", () => {
    expect(render("whoami", { actorId: "agent_a", workspaceId: "ws_a" })).toEqual([
      "actorId: agent_a",
      "workspaceId: ws_a",
      "projectId: global"
    ]);
  });

  it("treats an array payload as an object for a matched command (current behavior)", () => {
    expect(render("whoami", ["x"])).toEqual(["actorId: unbound", "workspaceId: unbound", "projectId: global"]);
  });

  it.each(["session-start", "start"])("renders a corrected %s bootstrap with the bypass banner", (command) => {
    expect(render(command, {
      provenance: {
        observedMedium: "terminal",
        requestedSurface: "claude-code",
        effectiveSurface: "codex",
        corrected: true
      },
      identity: { actor: { id: "agent_a" } },
      frame: { scope: { workspaceId: "ws_a" } },
      sessionStart: { decision: "allow" },
      bypass: { active: true, source: "env" }
    })).toEqual([
      ...BYPASS_BANNER_ENV,
      "Serai bootstrap corrected",
      "",
      "Runtime      terminal",
      "Requested    claude-code",
      "Recorded     codex",
      "Actor        agent_a",
      "Workspace    ws_a",
      "Project      global",
      "Receipt      SessionStart recorded",
      "",
      "Reason       Requested surface disagreed with observed runtime.",
      "Next         Use `hub start --task \"...\"` so Serai detects the current runtime."
    ]);
  });

  it("renders status counters and health facets", () => {
    expect(render("status", {
      pendingApprovals: 2,
      tools: 5,
      localVectorCache: { status: "ready", vectorCount: 10 },
      health: {
        hydration: { status: "degraded", facets: ["kernel", "host"] },
        mem0: { status: "disabled" },
        adoption: { measurementGap: true, reasons: ["a", "b"] },
        retrievalMaintenance: { maintenanceDue: null }
      }
    })).toEqual([
      "Serai hub status",
      "pending approvals: 2",
      "scoped tools: 5",
      "context sources: 0",
      "documents: 0",
      "soul profiles: 0",
      "harness profiles: 0",
      "active keys: 0",
      "local vector cache: ready (10 vectors)",
      "hydration: degraded (kernel, host)",
      "external memory: disabled",
      "adoption measurement: gap (a; b)",
      "retrieval maintenance due: unknown"
    ]);
  });

  it("prints the durable-write prelude before the matched renderer", () => {
    expect(render("whoami", { durableWrite: "queued", outboxSeq: 7, actorId: "agent_a" })).toEqual([
      "queued (outbox seq 7)",
      "actorId: agent_a",
      "workspaceId: unbound",
      "projectId: global"
    ]);
    expect(render("memory-add", {
      durableWrite: "partial",
      outboxReconciliation: "non-prefix",
      outboxSeq: 9,
      capacitySpill: { outboxSeqs: [3, 4.5, 5], redriveWith: "hub cache redrive-dlq" },
      humanLines: ["done"]
    })).toEqual([
      "partial (outbox non-prefix through live seq 9; capacity-spilled seqs 3, 5)",
      "redrive: hub cache redrive-dlq",
      "done"
    ]);
  });

  it.each([
    ["session-start", {}, "Serai bootstrap"],
    ["start", {}, "Serai bootstrap"],
    ["context-stats", {}, "Context stats unknown to unknown"],
    ["sync-status", {}, "sync status UNKNOWN generatedAt=unknown network=unknown reasons=-"],
    ["cache:doctor", {}, "cache doctor dry-run health=UNKNOWN generatedAt=unknown currentCacheDir=none reasons=-"],
    ["health", {}, "hub health computedAt=unknown scope=unknown"],
    ["hub-health", {}, "hub health computedAt=unknown scope=unknown"],
    ["latency-report", {}, "latency spans=0 total=0ms telemetryOverhead=0ms"],
    ["bench-latency-report", {}, "latency spans=0 total=0ms telemetryOverhead=0ms"],
    ["bench-latency-run", {}, "bench-latency-run standard run=unknown scenarios=0 spans=0 failed=0"],
    ["bench-frontend-run", { mode: "dry-run" }, "bench-frontend-run dry-run routes=0"],
    ["bench-frontend-run", {}, "bench-frontend-run run=unknown scenarios=0 spans=0 failed=0"],
    ["bench-frontend-report", {}, "bench-frontend-report spans=0 total=0ms"],
    ["bench-latency-overhead", {}, "latency disabled overhead iterations=0"],
    ["task:brief", { brief: "# Delegation brief" }, "# Delegation brief"],
    ["task:messages", { messages: [] }, "No delegation messages match."],
    ["connect", {}, "Serai connect — applied"],
    ["doctor", {}, "Serai doctor — wiring incomplete"],
    ["onboard", {}, "Serai onboard — surface: ? (plan / dry-run)"],
    ["vault-connect", {}, "Serai vault: unknown"],
    ["vault:connect", {}, "Serai vault: unknown"],
    ["vault-sync", {}, "Serai vault: unknown"],
    ["vault:sync", {}, "Serai vault: unknown"],
    ["vault-status", {}, "Serai vault: unknown"],
    ["vault:status", {}, "Serai vault: unknown"],
    ["crew", {}, "Serai crew"],
    ["status", {}, "Serai hub status"],
    ["adoption", { windowDays: 7 }, "adoption window=7d scope=unknown source=unknown"],
    ["skill-doctor", {}, "skill doctor: 0 staleness findings"],
    ["skill:doctor", {}, "skill doctor: 0 staleness findings"],
    ["whoami", {}, "actorId: unbound"],
    ["approvals", { approvals: [{ id: "apr_1", toolName: "git.push", status: "pending" }] },
      "\"apr_1\" \"git.push\" \"pending\" bound input could not be verified"],
    ["approval", { approval: { id: "apr_1", toolName: "git.push", status: "pending" } },
      "\"apr_1\" \"git.push\" \"pending\" bound input could not be verified"]
  ])("routes %s to its renderer", (command, payload, firstLine) => {
    expect(render(command, payload)[0]).toBe(firstLine);
  });

  it.each([
    ["task:brief without a brief", "task:brief", { humanLines: ["brief fallback"] }],
    ["task:messages without messages", "task:messages", { humanLines: ["messages fallback"] }],
    ["approvals without an input-bound tool", "approvals", {
      approvals: [{ id: "apr_1", toolName: "github.push_branch", status: "pending" }],
      humanLines: ["approval fallback"]
    }],
    ["approval with no approvals at all", "approval", { humanLines: ["approval fallback"] }]
  ])("falls through to humanLines for %s", (_label, command, payload) => {
    expect(render(command, payload)).toEqual([payload.humanLines[0]]);
  });

  it("prefers adoption humanLines over the computed funnel", () => {
    expect(render("adoption", { humanLines: ["adoption line"], windowDays: 7 })).toEqual(["adoption line"]);
  });

  it("labels the tagged bypass proxy on the fallback adoption funnel too", () => {
    const lines = render("adoption", {
      windowDays: 7,
      total: { observedToolCalls: 4, hubRoutedCalls: 3, bypassEvents: 1, bypassRate: 0.25 },
      byActorSurface: [{
        actorId: "agent_codex", surface: "codex", observedToolCalls: 4, hubRoutedCalls: 3, bypassEvents: 1, bypassRate: null
      }]
    });
    // bypassRate is the tagged-direct proxy, never the classified adoption ratio: no render
    // path may present it under a bare "rate" name, and a refused value stays n/a.
    expect(lines[1]).toContain("tagged_bypass_proxy=25.0%");
    expect(lines[2]).toContain("tagged_bypass_proxy=n/a");
    expect(lines.join("\n")).not.toMatch(/(?:^|\s)(?:bypass_rate|rate)=/m);
  });

  it("labels gate approval wait and grant upper-bound deadlines honestly", () => {
    const metadata = { lifetime: { kind: "gate", grantTtlMinutes: 60 } };
    const expiresAt = "2026-10-10T12:00:00.000Z";
    const lines = render("approvals", { approvals: [
      { id: "apr_pending", toolName: "git.push", status: "pending", expiresAt, metadata },
      { id: "apr_approved", toolName: "git.push", status: "approved", expiresAt, metadata }
    ] });
    expect(lines[0]).toContain(`Decision deadline: ${expiresAt}`);
    expect(lines[1]).toContain(`Request deadline (approval upper bound): ${expiresAt}`);
    expect(lines.join("\n")).not.toContain(" Expires:");
  });

  // Maintainer follow-up to #354: without an input-bound row the deadline lines are a header over
  // the full payload, which carries what a reviewer decides on.
  it("labels deadlines for a list with no input-bound row and still prints every field", () => {
    const expiresAt = "2026-10-10T12:00:00.000Z";
    const payload = {
      approvals: [
        { id: "apr_gate", toolName: "github.create_issue", status: "pending", expiresAt, reason: "File the incident.", riskLevel: "write", actorId: "agent_codex", metadata: { lifetime: { kind: "gate", grantTtlMinutes: 60 } } },
        { id: "apr_plain", toolName: "github.create_issue", status: "approved", expiresAt, reason: "Second request.", riskLevel: "external" },
        { id: "apr_open_ended", toolName: "github.create_issue", status: "pending", reason: "No deadline." }
      ]
    };
    const lines = render("approvals", payload);
    expect(lines.slice(0, 2)).toEqual([
      `"apr_gate" "github.create_issue" "pending" Decision deadline: ${expiresAt}`,
      `"apr_plain" "github.create_issue" "approved" Expires: ${expiresAt}`
    ]);
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[2]!)).toEqual(payload);
  });

  it("keeps the receipt of a requested approval that is not input-bound", () => {
    const expiresAt = "2026-10-10T12:00:00.000Z";
    const payload = {
      approval: { id: "apr_1", toolName: "github.create_issue", status: "pending", expiresAt, reason: "File the incident." },
      receipt: { id: "rcpt_1" }
    };
    const lines = render("approval", payload);
    expect(lines[0]).toBe(`"apr_1" "github.create_issue" "pending" Expires: ${expiresAt}`);
    expect(JSON.parse(lines.slice(1).join("\n"))).toEqual(payload);
  });

  it.each([
    ["an unparseable deadline", { expiresAt: "not-a-date" }],
    ["no deadline", {}]
  ])("prints only the payload for a not-input-bound list with %s", (_label, extra) => {
    const payload = { approvals: [{ id: "apr_1", toolName: "github.create_issue", status: "pending", ...extra }] };
    const lines = render("approvals", payload);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual(payload);
  });

  it("leaves a list with an input-bound row as lines only", () => {
    const expiresAt = "2026-10-10T12:00:00.000Z";
    const lines = render("approvals", { approvals: [
      { id: "apr_push", toolName: "git.push", status: "pending", expiresAt },
      { id: "apr_plain", toolName: "github.create_issue", status: "pending" }
    ] });
    expect(lines).toEqual([
      `"apr_push" "git.push" "pending" Expires: ${expiresAt} bound input could not be verified`,
      "\"apr_plain\" \"github.create_issue\" \"pending\""
    ]);
  });

  it("prints humanLines for an unmatched command", () => {
    expect(render("memory-add", { humanLines: ["one", "two"], other: 1 })).toEqual(["one", "two"]);
  });

  it("falls back to JSON when humanLines are not all strings or the command is unmatched", () => {
    expect(render("memory-add", { humanLines: ["one", 2] })).toEqual([
      "{\"humanLines\":[\"one\",2]}"
    ]);
    expect(render("unknown-verb", { a: 1 })).toEqual(["{\"a\":1}"]);
  });

  it.each([
    ["null", null, "null"],
    ["a string", "text", "\"text\""],
    ["a number", 42, "42"],
    ["a boolean", false, "false"]
  ])("serializes a %s payload as JSON even for a matched command", (_label, payload, expected) => {
    expect(render("whoami", payload)).toEqual([expected]);
    expect(render("status", payload)).toEqual([expected]);
  });

  it.each(["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf"])(
    "never resolves the Object prototype member %s as a renderer",
    (command) => {
      expect(render(command, { humanLines: ["safe"] })).toEqual(["safe"]);
      expect(render(command, { a: 1 })).toEqual(["{\"a\":1}"]);
    }
  );
});

describe("printHumanForCommand (the module behind the Hub human emit)", () => {
  function renderForCommand(command: string, payload: unknown): string[] {
    const lines: string[] = [];
    printHumanForCommand(command, payload, (line) => lines.push(line));
    return lines;
  }

  it.each([
    ["join", { connectState: { state: "bound", nextAction: { command: "/hooks" } } }],
    ["connect", {
      mode: "plan",
      connectState: { state: "needs-binding", nextAction: { command: "hub connect --apply" } },
      enrollment: hostedEnrollment()
    }],
    ["doctor", {
      surfaces: [],
      hostResources: { swapTotalBytes: 1024 ** 3, swapUsedBytes: 0, nodeProcessCount: 2 },
      runtime: { mcp: { processes: [{ pid: 1 }] } },
      restartReasons: ["x"]
    }],
    ["context-stats", { injectionCost: { aggregate: { tokensConsumed: {}, tokenBudget: {} } } }],
    ["whoami", { actorId: "agent_a" }],
    ["memory-add", { humanLines: ["stored"] }]
  ])("produces the same lines as the Hub human emit for %s", async (command, payload) => {
    expect(renderForCommand(command, payload)).toEqual(await hubHuman(command, payload));
  });

  it("masks connect claim material when called directly", () => {
    const human = renderForCommand("connect", { mode: "plan", enrollment: hostedEnrollment() }).join("\n");
    expect(human).toContain(`claim code (shown once): ${CLAIM_PREVIEW}`);
    expect(human).not.toContain(FULL_CLAIM_CODE);
    expect(human).not.toContain(CLAIM_URL);
  });

  it("throws for join without a continuation and logs nothing", () => {
    const lines: string[] = [];
    expect(() => printHumanForCommand("join", { humanLines: ["x"] }, (line) => lines.push(line))).toThrow(
      /^hub join did not resolve a continuation instruction\.$/
    );
    expect(lines).toEqual([]);
  });

  it.each(["toString", "__proto__", "constructor"])("treats the Object.prototype name %s as an unwrapped command", (command) => {
    expect(renderForCommand(command, { humanLines: ["safe"] })).toEqual(["safe"]);
  });
});

describe("run() pre-auth local verbs: one JSON-or-human emit", () => {
  let root: string;
  let home: string;
  let repo: string;
  let cacheDir: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "serai-print-human-emit-"));
    home = join(root, "home");
    repo = join(root, "repo");
    cacheDir = join(root, "cache");
    for (const dir of [home, join(repo, ".git"), cacheDir]) mkdirSync(dir, { recursive: true });
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function emitBoth(args: string[]): Promise<{ json: string; human: string }> {
    const env = { HOME: home };
    const [json, human] = await Promise.all([
      runHub([...args, "--json"], env, "", repo),
      runHub(args, env, "", repo)
    ]);
    expect(json.code, json.stderr).toBe(0);
    expect(human.code, human.stderr).toBe(0);
    // JSON mode emits exactly one compact document on one line.
    expect(json.stdout.endsWith("\n")).toBe(true);
    expect(json.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(() => JSON.parse(json.stdout) as unknown).not.toThrow();
    return { json: json.stdout, human: human.stdout };
  }

  it("harness-version: human mode falls back to the same JSON bytes", async () => {
    const { json, human } = await emitBoth(["harness-version"]);
    expect(JSON.parse(json)).toMatchObject({ bundleVersion: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(human).toBe(json);
  });

  it("sync-status: human mode renders the sync status table", async () => {
    const { json, human } = await emitBoth(["sync-status", "--homeDir", home, "--projectRoot", repo]);
    expect(JSON.parse(json)).toMatchObject({ network: "not-used", health: { verdict: expect.any(String) } });
    expect(human.split("\n")[0]).toMatch(/^sync status (?:OK|WARN|CRIT|UNKNOWN) generatedAt=\S+ network=not-used reasons=/);
    expect(human).not.toContain("{");
  });

  it("cache doctor: human mode renders the doctor summary", async () => {
    const { json, human } = await emitBoth(["cache", "doctor", "--homeDir", home, "--projectRoot", repo]);
    expect(JSON.parse(json)).toMatchObject({ mode: "dry-run" });
    const lines = human.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^cache doctor dry-run health=(?:OK|WARN|CRIT|UNKNOWN) generatedAt=/);
    expect(lines.at(-1)).toBe("fixes none");
  });

  it.each([
    ["triage-outbox"],
    ["redrive-dlq"]
  ])("cache %s: human mode prints exactly the payload's humanLines", async (verb) => {
    const { json, human } = await emitBoth(["cache", verb, "--cacheDir", cacheDir, "--homeDir", home]);
    const payload = JSON.parse(json) as { mode?: string; humanLines?: string[] };
    expect(payload.mode).toBe("dry-run");
    expect(payload.humanLines?.length).toBeGreaterThan(0);
    expect(human).toBe(`${payload.humanLines!.join("\n")}\n`);
  });

  it("cache ack-dlq-loss: human mode falls back to the same JSON bytes", async () => {
    const { json, human } = await emitBoth(["cache", "ack-dlq-loss", "--cacheDir", cacheDir, "--homeDir", home]);
    expect(JSON.parse(json)).toEqual({ acknowledged: false, cacheDir, reason: "no-recorded-dlq-loss" });
    expect(human).toBe(json);
  });
  it.each([
    ["an unknown verb", ["definitely-not-a-verb"], {
      code: "unknown_command",
      message: "Unknown command \"definitely-not-a-verb\".",
      hint: "Run 'hub commands' to list commands.",
      retryable: false
    }, "Unknown command \"definitely-not-a-verb\".\nfix: Run 'hub commands' to list commands.\n"],
    ["--harnessPreview off session-start", ["status", "--harnessPreview"], {
      code: "invalid_arguments",
      message: "--harnessPreview applies only to `session-start --harness`.",
      retryable: false
    }, "--harnessPreview applies only to `session-start --harness`.\n"]
  ])("renders a local problem for %s as a stdout JSON envelope or stderr text", async (_label, args, error, humanStderr) => {
    const env = { HOME: home };
    const [json, human] = await Promise.all([
      runHub([...args, "--json"], env, "", repo),
      runHub(args, env, "", repo)
    ]);
    expect(json.code).toBe(1);
    const failure = error.code === "unknown_command" ? {
      ok: false, code: "TOOL_NOT_FOUND", category: "stale_catalog", message: error.message,
      retryable: false, restartRequired: false, recovery: "Run 'hub commands' to list commands.",
      doNotRetrySameRoute: true
    } : {
      ok: false, code: "INVALID_TOOL_INPUT", category: "validation", message: error.message,
      retryable: false, restartRequired: false,
      recovery: "Load this tool's schema and re-send the request with the named field corrected.",
      doNotRetrySameRoute: false
    };
    expect(JSON.parse(json.stdout)).toEqual({ error, failure });
    expect(json.stdout).toBe(`${JSON.stringify({ error, failure })}\n`);
    expect(json.stderr).toBe("");
    expect(human.code).toBe(1);
    expect(human.stdout).toBe("");
    expect(human.stderr).toBe(humanStderr);
  });
});

// REFRESH-TIMEOUT-0925 F3: an operator could not see which facets a scope's snapshot carried
// forward. The human sync-status names them per scope from the snapshot header; the --json payload
// is a frozen contract and stays exactly as it was.
describe("sync-status human render: stale facets", () => {
  const NOW = new Date("2026-09-25T14:10:00.000Z");
  const OLDER = "2026-09-25T13:00:00.000Z";
  const NEWER = "2026-09-25T14:00:00.000Z";
  let home: string;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "serai-print-human-stale-"));
  });

  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function registeredCache(name: string): string {
    const cacheDir = join(home, name, ".serai", "cache");
    mkdirSync(cacheDir, { recursive: true });
    upsertSyncScope(syncScopeRegistryPath(home), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, NOW);
    return cacheDir;
  }

  function status(): unknown {
    return handleSyncStatusCommand({
      flags: { homeDir: home },
      now: NOW,
      env: { SERAI_DESKTOP_NOTIFY: "0" },
      notifyDesktop: () => undefined
    });
  }

  it("lists a scope's stale facets under its row, sorted, and keeps them out of the payload", () => {
    const stale = registeredCache("stale-repo");
    const fresh = registeredCache("fresh-repo");
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
    persistMirrorSnapshot(stale, createEmptyDataset(), scope, {
      staleFacets: [{ facet: "retrieval", since: NEWER }, { facet: "documents", since: OLDER }]
    });
    persistMirrorSnapshot(fresh, createEmptyDataset(), scope);

    const payload = status();
    const json = JSON.stringify(payload);
    const lines = render("sync-status", payload);

    expect(json).not.toMatch(/staleFacets|stale facets/);
    const staleRow = lines.findIndex((line) => line.endsWith(` ${stale}`));
    expect(staleRow).toBeGreaterThan(0);
    expect(lines[staleRow + 1]).toBe(`  stale facets: documents since ${OLDER}, retrieval since ${NEWER}`);
    const freshRow = lines.findIndex((line) => line.endsWith(` ${fresh}`));
    expect(freshRow).toBeGreaterThan(0);
    expect(lines[freshRow + 1] ?? "").not.toContain("stale facets");
    expect(lines.filter((line) => line.includes("stale facets"))).toHaveLength(1);
    // Rendering reads the header from disk; it never adds the facets to the payload it was given.
    expect(JSON.stringify(payload)).toBe(json);
  });

  it("prints no stale-facets line for a scope whose cache holds no snapshot", () => {
    const lines = render("sync-status", {
      scopes: [{ cacheDir: join(home, "never-synced", ".serai", "cache"), health: { verdict: "warn" } }]
    });
    expect(lines.some((line) => line.includes("stale facets"))).toBe(false);
  });
});
