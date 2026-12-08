import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHubToken } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A-MCP-JSONRESPONSE-BYPASS-FIX. jsonResponse (src/json-response.ts) is the one place an
// agent-visible tool payload passes the redactor, the issued-capability restore, the failure
// envelope and the wire diagnostics; executeToolEntry returns a handler's result as-is. Four
// handlers left over from the pre-split index.ts built their own `{ type: "text" }` content and
// skipped all of it, so a secret-shaped value they echoed reached the agent verbatim.

// Signing material for the test hub token only; deliberately not credential-shaped.
const SIGNING_SECRET = "unit-test-jsonresponse-coverage-signing-material";
const FAKE_SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const USER_ID = "user_avenox";
const VERSION_RESOURCE_ID = "memory_jsonresponse_coverage";

type ToolResponse = { content: Array<{ type: string; text?: string }>; isError?: boolean };

function hubToken(): string {
  return createHubToken({
    secret: SIGNING_SECRET,
    userId: USER_ID,
    workspaceId: WORKSPACE_ID,
    actorId: ACTOR_ID,
    expiresInSeconds: 900
  }).token;
}

function responseText(response: ToolResponse): string {
  expect(response.content).toHaveLength(1);
  expect(response.content[0]!.type).toBe("text");
  return String(response.content[0]!.text);
}

/** Seeds the fake secret into the one field each tool echoes, then activates the tool's domain. */
async function seededServerContext() {
  // Under token auth the server derives scope from its own SERAI_HUB_TOKEN and strips a per-call
  // hubToken from the published input schema, exactly like a real stdio session.
  vi.stubEnv("SERAI_HUB_TOKEN", hubToken());
  const context = await import("../src/server-context.js");
  const { ensureDomainModule } = await import("../src/domain-modules.js");
  const data = context.getRuntimeStore().snapshot();

  const actor = data.actors.find((item) => item.workspaceId === WORKSPACE_ID && item.id === ACTOR_ID);
  if (!actor) throw new Error(`demo dataset is missing ${ACTOR_ID}`);
  actor.displayName = `Codex ${FAKE_SECRET}`;

  const seat = data.seatProfiles.find((item) => item.workspaceId === WORKSPACE_ID && item.ownerId === USER_ID);
  if (!seat) throw new Error(`demo dataset is missing a seat profile for ${USER_ID}`);
  seat.briefing = `Direct and high-signal. Never paste ${FAKE_SECRET} into a chat.`;

  data.resourceVersions.unshift({
    id: "version_jsonresponse_coverage",
    workspaceId: WORKSPACE_ID,
    scope: "project",
    projectId: PROJECT_ID,
    resourceKind: "memory",
    resourceId: VERSION_RESOURCE_ID,
    resourceName: "deploy note",
    version: 1,
    operation: "create",
    status: "active",
    actorId: ACTOR_ID,
    sourceReceiptIds: [],
    contentHash: "a".repeat(64),
    snapshot: { content: `rotate ${FAKE_SECRET} after the deploy` },
    changeSummary: `Recorded the deploy note that mentions ${FAKE_SECRET}.`,
    createdAt: "2026-10-03T05:00:00.000Z"
  } as (typeof data.resourceVersions)[number]);

  // The same activation dispatchActiveToolCall performs for an exact-name hub_call: register the
  // domain module, then mark the one tool loaded.
  for (const [domain, tool] of [
    ["agents", "hub_identify_agent"],
    ["crew", "hub_resolve_crew_context"],
    ["versions", "hub_list_versions"],
    ["skills", "hub_validate_skill_package"]
  ] as const) {
    await ensureDomainModule(domain);
    context.toolLoader.loadTool(tool);
  }
  return context;
}

const TOOL_CALLS: Array<{ tool: string; args: () => Record<string, unknown>; echoed: (payload: any) => unknown }> = [
  {
    tool: "hub_identify_agent",
    args: () => ({ projectId: PROJECT_ID, surface: "codex" }),
    echoed: (payload) => payload.actor?.displayName
  },
  {
    tool: "hub_resolve_crew_context",
    args: () => ({ projectId: PROJECT_ID, surface: "codex" }),
    echoed: (payload) => payload.operator?.profile?.briefing
  },
  {
    tool: "hub_list_versions",
    args: () => ({ projectId: PROJECT_ID, resourceKind: "memory", resourceId: VERSION_RESOURCE_ID }),
    echoed: (payload) => payload.versions?.[0]?.changeSummary
  },
  {
    tool: "hub_validate_skill_package",
    args: () => ({
      name: "deploy-notes",
      description: "Deploy notes.",
      content: "# Deploy notes\n\nKeep the runbook short.\n",
      supportFiles: [{ path: `notes/${FAKE_SECRET}.md`, kind: "reference", purpose: "echoed path" }]
    }),
    echoed: (payload) => payload.errors?.find((error: string) => error.startsWith("Support file notes/"))
  }
];

describe("hand-rolled MCP tool responses route through jsonResponse", () => {
  let repoRoot: string;

  beforeEach(() => {
    // Scoped tools check the repo binding: point it at a temp checkout bound to the demo scope
    // rather than this worktree's real .serai/config.json.
    repoRoot = mkdtempSync(join(tmpdir(), "serai-jsonresponse-coverage-"));
    mkdirSync(join(repoRoot, ".git"));
    mkdirSync(join(repoRoot, ".serai"));
    writeFileSync(join(repoRoot, ".serai", "config.json"), JSON.stringify({ workspace: WORKSPACE_ID, project: PROJECT_ID, schemaVersion: 1 }));
    vi.resetModules();
    vi.stubEnv("SERAI_REPO_ROOT", repoRoot);
    vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-03T06:00:00Z"));
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SIGNING_SECRET);
    vi.stubEnv("SERAI_HUB_TOKEN", "");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it.each(TOOL_CALLS)("redacts a secret-shaped value $tool echoes", async ({ tool, args, echoed }) => {
    const context = await seededServerContext();

    const response = (await context.dispatchActiveToolCall(tool, args())) as ToolResponse;
    const text = responseText(response);
    const payload = JSON.parse(text);

    // The echo is real: the field that carried the seed is present, so a clean text channel means
    // the value was redacted, not that the tool stopped returning it.
    expect(echoed(payload), `${tool} no longer echoes the seeded field`).toEqual(expect.any(String));
    expect(echoed(payload)).toMatch(/\[(?:redacted|REDACTED:[^\]]+)\]/);
    expect(text).not.toContain(FAKE_SECRET);
    expect(text).not.toContain("FAKE_TEST_TOKEN");
    // jsonResponse writes compact JSON; the hand-rolled responses pretty-printed it.
    expect(text).toBe(JSON.stringify(payload));
  });
});

describe("jsonResponse chokepoint source guard", () => {
  const toolsDirectory = new URL("../src/tools/", import.meta.url);
  // Intentional structured isError envelopes: the context-compile failure and the scratchpad
  // write-rejection helpers build their own content on purpose and are out of scope.
  const ALLOWED_TEXT_CONTENT_LITERALS: Record<string, number> = {
    "context.ts": 1,
    "scratchpad.ts": 2
  };

  function textContentLiterals(file: string): number {
    const source = readFileSync(fileURLToPath(new URL(file, toolsDirectory)), "utf8");
    return [...source.matchAll(/\btype:\s*["']text["']/g)].length;
  }

  it("finds the tool modules it guards", () => {
    const files = readdirSync(fileURLToPath(toolsDirectory)).filter((file) => file.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(20);
    for (const file of Object.keys(ALLOWED_TEXT_CONTENT_LITERALS)) expect(files).toContain(file);
  });

  it("lets no other tools/ handler build a raw text content literal", () => {
    const offenders = readdirSync(fileURLToPath(toolsDirectory))
      .filter((file) => file.endsWith(".ts"))
      .map((file) => [file, textContentLiterals(file)] as const)
      .filter(([file, count]) => count !== (ALLOWED_TEXT_CONTENT_LITERALS[file] ?? 0));
    expect(
      offenders,
      "Return agent-visible tool payloads through jsonResponse so they pass the redactor, the issued-" +
        "capability restore, the failure envelope and the wire diagnostics. A deliberate structured " +
        "isError helper may be allow-listed here with its reason."
    ).toEqual([]);
  });
});
