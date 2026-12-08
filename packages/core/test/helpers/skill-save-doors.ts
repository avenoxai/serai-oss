import { vi } from "vitest";

import { createDemoDataset } from "../../src/fixtures.js";
import { applyGraphMutation } from "../../src/graph-mutations.js";
import { saveSkillBody, type SkillSaveResult } from "../../src/skill-save.js";
import { InMemoryHubStore } from "../../src/store.js";
import { handleSkills } from "../../src/tool-executors/native-handlers/skills.js";
import type { ToolExecutionInput } from "../../src/tool-executors.js";
import type { SkillCandidate, ToolCallReceipt, ToolCatalogEntry } from "../../src/types.js";

// The doors a caller can write a skill row through, over a real `InMemoryHubStore`: a direct
// `saveSkillBody` call, the native executor (`hub.add_skill`, `hub.propose_skill`, and
// `hub.skill_save`, which resolves to the propose executor) and the `add_skill` graph mutation.

export const WS = "ws_demo";
export const PROJECT = "proj_serai";
export const ACTOR = "agent_codex";
export const READONLY_ACTOR = "agent_readonly";
export const SESSION = "session_w7_save_doors";
export const NOW = "2026-06-27T12:00:00.000Z";
export const LATER = "2026-06-27T13:00:00.000Z";

/** An obviously fake credential, assembled so no file carries a contiguous token-shaped literal. */
export const FAKE_SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");

export const meta = {
  description: "Exercise the skill write doors with caller-chosen evidence.",
  triggerReason: "A caller sends evidence the hub must not take at face value."
};

export const NATIVE_TOOLS = ["hub.add_skill", "hub.propose_skill", "hub.skill_save"] as const;

export function authored(title: string, line = "Inspect the local build output before reporting."): string {
  return `# ${title}\n\n${line}`;
}

/**
 * A fresh demo dataset with no skill rows: with the demo skills in scope the hermetic embedding
 * provider turns some creates into `must_read_similar` declines, which would hide the row under test.
 */
export function freshStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.skills = [];
  return new InMemoryHubStore(dataset);
}

export function latestRow(store: InMemoryHubStore, name: string): SkillCandidate | undefined {
  return store.snapshot().skills.filter((skill) => skill.name === name).at(-1);
}

export type DoorOutput = Partial<Omit<SkillSaveResult, "receipt">> & {
  receipt?: ToolCallReceipt;
  candidate?: SkillCandidate;
  skill?: unknown;
};

export function executionInput(store: InMemoryHubStore, toolName: string, actorId: string = ACTOR): ToolExecutionInput {
  const dataset = store.snapshot();
  const row = dataset.tools.find((tool: ToolCatalogEntry) => tool.name === "hub.propose_skill");
  if (!row) throw new Error("demo catalog is missing hub.propose_skill");
  return {
    dataset,
    store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId,
    surface: "mcp",
    sessionId: SESSION,
    tool: { ...row, name: toolName },
    executorBackend: "direct"
  };
}

/** One native executor call with the tool input exactly as given. */
export async function nativeCall(
  store: InMemoryHubStore,
  toolName: string,
  toolInput: Record<string, unknown>,
  actorId: string = ACTOR
): Promise<DoorOutput> {
  return (await handleSkills(executionInput(store, toolName, actorId), toolInput)) as DoorOutput;
}

export interface SaveArgs {
  name: string;
  body: string;
  evidence?: Record<string, unknown>;
  at?: string;
  actorId?: string;
}

export interface SaveDoor {
  door: string;
  save(store: InMemoryHubStore, args: SaveArgs): Promise<DoorOutput>;
}

export const DIRECT_DOOR: SaveDoor = {
  door: "direct saveSkillBody",
  save: (store, { name, body, evidence, at, actorId }) =>
    saveSkillBody({
      store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: actorId ?? ACTOR,
      sessionId: SESSION,
      slug: name,
      name,
      body,
      ...meta,
      now: at ?? NOW,
      ...(evidence === undefined ? {} : { evidence })
    })
};

export function nativeDoor(toolName: string): SaveDoor {
  return {
    door: `native ${toolName}`,
    save: (store, { name, body, evidence, actorId }) =>
      nativeCall(store, toolName, { name, ...meta, draftContent: body, ...(evidence === undefined ? {} : { evidence }) }, actorId)
  };
}

/** Every door that reaches `saveSkillBody` with caller evidence. */
export const SAVE_DOORS: SaveDoor[] = [DIRECT_DOOR, ...NATIVE_TOOLS.map(nativeDoor)];

export function graphAdd(store: InMemoryHubStore, params: Record<string, unknown>) {
  return applyGraphMutation(store, {
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    mutationType: "add_skill",
    params: { ...meta, ...params },
    now: NOW
  });
}

/** A recording `fetch` behind the REAL remote embedding provider selection (the C4 harness). */
export async function withRecordingEmbeddingTransport(run: (requests: string[]) => Promise<void>): Promise<void> {
  const DIMS = 1536;
  const requests: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    const payload = String(init?.body ?? "");
    requests.push(payload);
    const inputs = (JSON.parse(payload) as { input?: unknown[] }).input ?? [];
    return new Response(JSON.stringify({
      model: "fixture-embedding-model",
      data: inputs.map((text, index) => {
        let hash = 5381;
        for (const char of String(text)) hash = ((hash * 33) ^ char.charCodeAt(0)) >>> 0;
        const vector = new Array<number>(DIMS).fill(0);
        vector[hash % DIMS] = 1;
        return { index, embedding: vector };
      })
    }), { status: 200, headers: { "content-type": "application/json" } });
  }));
  vi.stubEnv("NODE_ENV", "");
  vi.stubEnv("VITEST", "");
  vi.stubEnv("SERAI_RUNTIME_MODE", "");
  vi.stubEnv("SERAI_FORCE_DEMO", "");
  vi.stubEnv("VEGRUN_FORCE_DEMO", "");
  vi.stubEnv("SERAI_SKILL_FORGE_EMBEDDING_PROVIDER", "remote");
  vi.stubEnv("SERAI_EMBEDDINGS_API_KEY", "FAKE_TEST_EMBEDDINGS_KEY");
  vi.stubEnv("SERAI_EMBEDDINGS_BASE_URL", "https://embeddings.fixture.invalid/v1");
  try {
    await run(requests);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}
