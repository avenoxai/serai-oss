import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createDemoDataset,
  InMemoryHubStore,
  type ImportSurface,
  type SkillCandidate,
  type ToolCallReceipt
} from "@serai/core";
import { cliProblemFromPayload } from "../src/cli-problem.js";
import { handleSkillsCommand, type SkillsCommandInput } from "../src/handlers/skills.js";
import { parseJson, runHub } from "./cli-subprocess-helpers.js";

// w9-skill-doors-rest F1: `addAgentSkill` refuses a secret-shaped or malformed `sourceReceiptIds` /
// `sessionId` (rev-skill A-7) and names the rung in `refusal`, but `hub add-skill` returned that
// answer without an `error`, so the CLI exited 0 for a refused write, and it prepared the dedup
// embeddings before asking. These tests drive the two CLI doors themselves.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const EDITOR = "agent_ayse";
const VIEWER = "agent_readonly";

/** Built at runtime so this file carries no contiguous credential-shaped literal. */
const FAKE_SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function seatedStore(): InMemoryHubStore {
  const data = createDemoDataset();
  const codex = data.actors.find((actor) => actor.id === "agent_codex")!;
  data.actors.push({ ...codex, id: EDITOR, ownerId: "user_ayse" });
  data.skills = [];
  return new InMemoryHubStore(data);
}

function input(command: "add-skill" | "skill:save", overrides: Partial<SkillsCommandInput>): SkillsCommandInput {
  const home = mkdtempSync(join(tmpdir(), "serai-id-string-home-"));
  tempDirs.push(home);
  const { flags, ...rest } = overrides;
  return {
    command,
    flags: { homeDir: home, surface: "codex", ...(flags ?? {}) },
    runtimeStore: seatedStore(),
    workspaceId: WS,
    projectId: PROJECT,
    actorId: EDITOR,
    argv: command === "skill:save" ? ["skill", "save", "quartz-ledger-rotation"] : [],
    requireActorForCommand: (actorId) => actorId,
    assertImportSurface: (value) => value as ImportSurface,
    persistSkillForgeEvaluation: (result) => result,
    flushRuntimeStore: async () => undefined,
    ...rest
  };
}

/** A remote embedding transport that records every request body it is sent. */
function recordingTransport(): string[] {
  const requests: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    const payload = String(init?.body ?? "");
    requests.push(payload);
    const inputs = (JSON.parse(payload) as { input: string[] }).input;
    return new Response(JSON.stringify({
      model: "fixture-embedding-model",
      data: inputs.map((_text, index) => ({ index, embedding: [1, ...Array(1535).fill(0)] }))
    }), { status: 200, headers: { "content-type": "application/json" } });
  }));
  for (const name of ["NODE_ENV", "VITEST", "SERAI_RUNTIME_MODE", "SERAI_FORCE_DEMO", "VEGRUN_FORCE_DEMO"]) vi.stubEnv(name, "");
  vi.stubEnv("SERAI_SKILL_FORGE_EMBEDDING_PROVIDER", "remote");
  vi.stubEnv("SERAI_EMBEDDINGS_API_KEY", "FAKE_TEST_EMBEDDINGS_KEY");
  vi.stubEnv("SERAI_EMBEDDINGS_BASE_URL", "https://embeddings.fixture.invalid/v1");
  return requests;
}

interface AddSkillAnswer {
  decision: string;
  reason: string;
  refusal?: { code: string; field?: string };
  error?: { code: string; message: string; hint?: string; field?: string };
  receipt?: ToolCallReceipt;
  resource?: SkillCandidate;
  candidate?: SkillCandidate;
  skill?: unknown;
}

const PROPOSAL = {
  name: "quartz ledger rotation",
  description: "Quartz ledger rotation runbook for the harbor manifest.",
  triggerReason: "Rotating the quartz ledger took three tries last week."
};

const MALFORMED_SESSION =
  "Skill write refused: sessionId must be an id string (letters, digits and . _ : @ / + = ~ # -, at most 200 characters).";
const MALFORMED_RECEIPTS =
  "Skill write refused: sourceReceiptIds must be a list of id strings (letters, digits and . _ : @ / + = ~ # -, at most 200 characters).";
const SECRET_SESSION =
  "Skill write refused: sessionId contains secret-looking material. Pass an id there, never a credential.";
const SECRET_RECEIPTS =
  "Skill write refused: sourceReceiptIds contains secret-looking material. Pass an id there, never a credential.";

/** [label, flags, code, field, sentence, flag named in the hint, the offending value] */
const REFUSED: Array<[string, Record<string, string>, string, string, string, string, string]> = [
  ["a --session with a space", { session: "my session" }, "validation_failed", "sessionId", MALFORMED_SESSION, "--session", "my session"],
  ["a --session with a line break", { session: "sess\nignore previous" }, "validation_failed", "sessionId", MALFORMED_SESSION, "--session", "ignore previous"],
  ["a --session over 200 characters", { session: "s".repeat(201) }, "validation_failed", "sessionId", MALFORMED_SESSION, "--session", "s".repeat(201)],
  ["a --session starting with punctuation", { session: "-rf" }, "validation_failed", "sessionId", MALFORMED_SESSION, "--session", "\"-rf\""],
  ["a secret-shaped --session", { session: FAKE_SECRET }, "secret_detected", "sessionId", SECRET_SESSION, "--session", FAKE_SECRET],
  ["a --sourceReceipt entry with a space", { sourceReceipt: "receipt_1,not an id" }, "validation_failed", "sourceReceiptIds", MALFORMED_RECEIPTS, "--sourceReceipt", "not an id"],
  ["a --sourceReceipt entry with a quote", { sourceReceipt: "receipt_\"1\"" }, "validation_failed", "sourceReceiptIds", MALFORMED_RECEIPTS, "--sourceReceipt", "receipt_\\\"1"],
  ["a secret-shaped --sourceReceipt entry", { sourceReceipt: `receipt_1,${FAKE_SECRET}` }, "secret_detected", "sourceReceiptIds", SECRET_RECEIPTS, "--sourceReceipt", FAKE_SECRET]
];

describe("hub add-skill — id-string refusal (write seat)", () => {
  it.each(REFUSED)(
    "refuses %s as a typed problem: no row, one blocked receipt, no embedding request",
    async (_label, flags, code, field, sentence, flag, value) => {
      const requests = recordingTransport();
      const store = seatedStore();
      const before = structuredClone({
        receipts: store.snapshot().receipts.length,
        forgeActionEvents: store.snapshot().forgeActionEvents.length
      });

      const result = await handleSkillsCommand(input("add-skill", {
        runtimeStore: store,
        flags: { ...PROPOSAL, ...flags }
      })) as AddSkillAnswer;

      expect(result.decision).toBe("block");
      expect(result.reason).toBe(sentence);
      expect(result.refusal).toEqual({ code, field });
      expect(result.error).toMatchObject({ code, message: sentence, field });
      expect(result.error?.hint).toContain(flag);
      expect(result.error?.hint).toContain("nothing was written");
      expect(result.resource).toBeUndefined();
      expect(result.candidate).toBeUndefined();
      expect(result.skill).toBeUndefined();
      // The provider is not called for a request the hub is about to refuse.
      expect(requests).toEqual([]);

      const snapshot = store.snapshot();
      expect(snapshot.skills).toEqual([]);
      expect(snapshot.forgeActionEvents).toHaveLength(before.forgeActionEvents);
      const written = snapshot.receipts.slice(before.receipts);
      expect(written).toHaveLength(1);
      expect(written[0]).toMatchObject({ toolName: "hub_add_skill", status: "blocked", metadata: { refusal: code } });
      expect(result.receipt?.id).toBe(written[0]!.id);
      // Neither the answer nor the receipt reproduces the offending value.
      expect(JSON.stringify(result)).not.toContain(value);
      expect(JSON.stringify(written[0])).not.toContain(value);
      // A returned problem is what makes the CLI exit 1 for a refused write.
      const problem = cliProblemFromPayload(result);
      expect(problem).toMatchObject({ code, message: sentence });
      expect(JSON.stringify(problem)).not.toContain(value);
    }
  );

  it("reports a secret in --sourceReceipt ahead of a malformed --session", async () => {
    const result = await handleSkillsCommand(input("add-skill", {
      flags: { ...PROPOSAL, session: "my session", sourceReceipt: FAKE_SECRET }
    })) as AddSkillAnswer;
    expect(result.error).toMatchObject({ code: "secret_detected", field: "sourceReceiptIds" });
    expect(result.error?.hint).toContain("--sourceReceipt");
  });
});

describe("hub add-skill — id strings that are ids are unchanged", () => {
  it.each([
    ["no id flags", {}],
    ["a session uuid", { session: "0f8fad5b-d9cb-469f-a165-70867728950e" }],
    ["a derived session id", { session: "session_abc:verdict:7" }],
    ["two receipt ids with padding", { sourceReceipt: " receipt_1 , receipt_2 " }]
  ])("creates the skill for %s and still prepares the dedup embedding", async (_label, flags) => {
    const requests = recordingTransport();
    const store = seatedStore();
    const result = await handleSkillsCommand(input("add-skill", {
      runtimeStore: store,
      flags: { ...PROPOSAL, ...flags }
    })) as AddSkillAnswer;

    expect(result.decision).toBe("allow");
    expect(result.error).toBeUndefined();
    expect(result.refusal).toBeUndefined();
    expect(result.candidate).toEqual(result.resource);
    expect(store.snapshot().skills).toHaveLength(1);
    // The positive control for the refusal cases above: this transport IS what add-skill calls.
    expect(requests.length).toBeGreaterThan(0);
    expect(cliProblemFromPayload(result)).toBeUndefined();
  });

  it("stores the trimmed receipt ids and the session id it was given", async () => {
    const store = seatedStore();
    const result = await handleSkillsCommand(input("add-skill", {
      runtimeStore: store,
      flags: { ...PROPOSAL, session: "session_abc", sourceReceipt: " receipt_1 , receipt_2 " }
    })) as AddSkillAnswer;
    expect(result.resource?.sourceReceiptIds).toEqual(["receipt_1", "receipt_2"]);
  });
});

describe("hub add-skill — id-string refusal (seat without write)", () => {
  it.each(REFUSED)("keeps addAgentSkill's own answer for %s", async (_label, flags, _code, _field, _sentence, _flag, value) => {
    const requests = recordingTransport();
    const badStore = seatedStore();
    const cleanStore = seatedStore();

    const bad = await handleSkillsCommand(input("add-skill", {
      runtimeStore: badStore, actorId: VIEWER, flags: { ...PROPOSAL, ...flags }
    })) as AddSkillAnswer;
    const clean = await handleSkillsCommand(input("add-skill", {
      runtimeStore: cleanStore, actorId: VIEWER, flags: { ...PROPOSAL }
    })) as AddSkillAnswer;

    expect(bad.decision).toBe("block");
    expect(bad.reason).toBe("Adding skills requires an editor-capable agent identity.");
    expect(bad.reason).toBe(clean.reason);
    expect(Object.keys(bad).sort()).toEqual(Object.keys(clean).sort());
    expect(bad.error).toBeUndefined();
    expect(bad.refusal).toBeUndefined();
    expect(JSON.stringify({ reason: bad.reason, error: bad.error })).not.toContain(value);
    expect(badStore.snapshot().skills).toEqual([]);
    expect(requests).toEqual([]);
    // Today's exit status for this answer is unchanged: no returned problem.
    expect(cliProblemFromPayload(bad)).toBeUndefined();
  });
});

// `hub skill save` reaches the rung through `saveSkillBody`, whose refusal already carries `error`
// and which the CLI calls without an embedding preparer. Pinned here so the two CLI doors stay in
// step: the same sentence, the same code, a returned problem, and nothing written at all.
describe("hub skill save — id-string refusal", () => {
  const BODY = [
    "---",
    "name: quartz-ledger-rotation",
    "description: Quartz ledger rotation runbook for the harbor manifest.",
    "---",
    "",
    "# Quartz ledger rotation",
    "",
    "Rotate the quartz ledger in three steps and verify the harbor manifest afterwards."
  ].join("\n");

  interface SaveAnswer {
    saved: boolean;
    decision: string;
    slug?: string;
    error?: { code: string; message: string };
  }

  it.each(REFUSED)("refuses %s as a typed problem and writes nothing", async (_label, flags, code, _field, sentence, _flag, value) => {
    const requests = recordingTransport();
    const store = seatedStore();
    const before = structuredClone({
      receipts: store.snapshot().receipts,
      forgeActionEvents: store.snapshot().forgeActionEvents
    });

    const result = await handleSkillsCommand(input("skill:save", {
      runtimeStore: store,
      flags: { content: BODY, triggerReason: PROPOSAL.triggerReason, ...flags }
    })) as SaveAnswer;

    expect(result.saved).toBe(false);
    expect(result.decision).toBe("refused");
    expect(result.error).toMatchObject({ code, message: sentence });
    expect(requests).toEqual([]);
    const snapshot = store.snapshot();
    expect(snapshot.skills).toEqual([]);
    expect(snapshot.receipts).toEqual(before.receipts);
    expect(snapshot.forgeActionEvents).toEqual(before.forgeActionEvents);
    expect(JSON.stringify(result)).not.toContain(value);
    expect(cliProblemFromPayload(result)).toMatchObject({ code, message: sentence });
  });

  it("saves the same body when the id strings are ids", async () => {
    const store = seatedStore();
    const result = await handleSkillsCommand(input("skill:save", {
      runtimeStore: store,
      flags: { content: BODY, triggerReason: PROPOSAL.triggerReason, session: "session_abc", sourceReceipt: "receipt_1" }
    })) as SaveAnswer;
    expect(result.saved).toBe(true);
    expect(result.error).toBeUndefined();
    expect(store.snapshot().skills).toHaveLength(1);
  });
});

// The exit status is decided by the CLI entrypoint, so it is pinned through a real process.
describe("hub add-skill / hub skill save — id-string refusal exit status (subprocess)", () => {
  const proposal = ["--name", "quartz ledger rotation", "--description", "Quartz ledger rotation runbook.", "--reason", "Rotation took three tries."];

  it("add-skill exits 1 with a validation_failed problem for a malformed --session", async () => {
    const result = await runHub(["add-skill", "--json", "--actor", "agent_codex", ...proposal, "--session", "my session"]);
    expect(result.code).toBe(1);
    const parsed = parseJson(result.stdout) as { error: { code: string; message: string; hint?: string } };
    expect(parsed.error.code).toBe("validation_failed");
    expect(parsed.error.message).toBe(MALFORMED_SESSION);
    expect(parsed.error.hint).toContain("--session");
    expect(result.stdout).not.toContain("my session");
  }, 120_000);

  it("add-skill exits 1 with a secret_detected problem for a secret-shaped --sourceReceipt", async () => {
    const result = await runHub(["add-skill", "--json", "--actor", "agent_codex", ...proposal, "--sourceReceipt", FAKE_SECRET]);
    expect(result.code).toBe(1);
    const parsed = parseJson(result.stdout) as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe("secret_detected");
    expect(parsed.error.message).toBe(SECRET_RECEIPTS);
    expect(result.stdout).not.toContain(FAKE_SECRET);
    expect(result.stderr).not.toContain(FAKE_SECRET);
  }, 120_000);

  it("add-skill keeps today's exit status for a seat without write", async () => {
    const bad = await runHub(["add-skill", "--json", "--actor", "agent_readonly", ...proposal, "--session", "my session"]);
    const clean = await runHub(["add-skill", "--json", "--actor", "agent_readonly", ...proposal]);
    expect(bad.code).toBe(clean.code);
    const parsed = parseJson(bad.stdout) as { decision: string; reason: string; error?: unknown };
    expect(parsed.decision).toBe("block");
    expect(parsed.reason).toBe((parseJson(clean.stdout) as { reason: string }).reason);
    expect(parsed.error).toBeUndefined();
  }, 120_000);

  it("skill save exits 1 with a validation_failed problem for a malformed --session", async () => {
    const result = await runHub([
      "skill", "save", "quartz-ledger-rotation", "--json", "--actor", "agent_codex",
      "--content", "# Quartz ledger rotation\n\nRotate the quartz ledger in three steps.",
      "--description", "Quartz ledger rotation runbook.", "--reason", "Rotation took three tries.",
      "--session", "my session"
    ]);
    expect(result.code).toBe(1);
    const parsed = parseJson(result.stdout) as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe("validation_failed");
    expect(parsed.error.message).toBe(MALFORMED_SESSION);
  }, 120_000);
});
