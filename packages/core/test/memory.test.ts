import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertSafeMemoryContent, applyMemorySupersession, createMemoryRecord, findLiveMemoriesByNamespaceSubject, maxMemoryContentCharacters, MemoryClassificationError } from "../src/memory.js";
import { createDemoDataset } from "../src/fixtures.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("createMemoryRecord", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("identity and timestamps", () => {
    it("returns a UUID id", () => {
      const record = createMemoryRecord({
        workspaceId: "ws_demo",
        namespace: "product.scope",
        subject: "What is Serai",
        content: "Serai is an AI Agent Hub."
      });
      expect(record.id).toMatch(UUID_PATTERN);
    });

    it("returns createdAt as an ISO timestamp matching the frozen clock", () => {
      const record = createMemoryRecord({
        workspaceId: "ws_demo",
        namespace: "product.scope",
        subject: "What is Serai",
        content: "Serai is an AI Agent Hub."
      });
      expect(record.createdAt).toBe("2026-05-17T12:00:00.000Z");
      expect(Number.isNaN(Date.parse(record.createdAt))).toBe(false);
    });

    it("produces distinct ids on repeated calls", () => {
      const ids = new Set<string>();
      for (let i = 0; i < 20; i += 1) {
        ids.add(
          createMemoryRecord({
            workspaceId: "ws_demo",
            namespace: "product.scope",
            subject: "n",
            content: "c"
          }).id
        );
      }
      expect(ids.size).toBe(20);
    });
  });

  describe("scope inference", () => {
    it("infers project scope when projectId is provided", () => {
      const record = createMemoryRecord({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        namespace: "agent.surfaces",
        subject: "CLI plus skill",
        content: "Coding agents prefer CLI."
      });
      expect(record.scope).toBe("project");
      expect(record.projectId).toBe("proj_serai");
    });

    it("infers global scope when projectId is omitted", () => {
      const record = createMemoryRecord({
        workspaceId: "ws_demo",
        namespace: "product.scope",
        subject: "Serai is global",
        content: "Hub is workspace-scoped, not project-scoped here."
      });
      expect(record.scope).toBe("global");
      expect(record.projectId).toBeUndefined();
    });
  });

  describe("defaults", () => {
    it("defaults source to 'agent' when omitted", () => {
      const record = createMemoryRecord({
        workspaceId: "ws_demo",
        namespace: "ns",
        subject: "s",
        content: "c"
      });
      expect(record.source).toBe("agent");
    });

    it("defaults confidence to 0.72 when omitted", () => {
      const record = createMemoryRecord({
        workspaceId: "ws_demo",
        namespace: "ns",
        subject: "s",
        content: "c"
      });
      expect(record.confidence).toBe(0.72);
    });
  });

  describe("overrides", () => {
    it.each(["human", "document", "integration", "agent"] as const)(
      "passes through source override '%s'",
      (source) => {
        const record = createMemoryRecord({
          workspaceId: "ws_demo",
          namespace: "ns",
          subject: "s",
          content: "c",
          source
        });
        expect(record.source).toBe(source);
      }
    );

    it("passes through a custom non-default confidence", () => {
      const record = createMemoryRecord({
        workspaceId: "ws_demo",
        namespace: "ns",
        subject: "s",
        content: "c",
        confidence: 0.93
      });
      expect(record.confidence).toBe(0.93);
    });

    it("treats an explicit confidence of 0 as a real value (not falsy default)", () => {
      const record = createMemoryRecord({
        workspaceId: "ws_demo",
        namespace: "ns",
        subject: "s",
        content: "c",
        confidence: 0
      });
      expect(record.confidence).toBe(0);
    });

    it("treats an explicit confidence of 1 as a real value", () => {
      const record = createMemoryRecord({
        workspaceId: "ws_demo",
        namespace: "ns",
        subject: "s",
        content: "c",
        confidence: 1
      });
      expect(record.confidence).toBe(1);
    });
  });

  describe("payload passthrough", () => {
    it("echoes workspaceId, namespace, subject, and content unchanged", () => {
      const record = createMemoryRecord({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        namespace: "agent.surfaces",
        subject: "CLI plus skill for coding agents",
        content: "Codex/Claude Code/Hermes/OpenClaw use CLI; ChatGPT Desktop uses MCP."
      });
      expect(record.workspaceId).toBe("ws_demo");
      expect(record.namespace).toBe("agent.surfaces");
      expect(record.subject).toBe("CLI plus skill for coding agents");
      expect(record.content).toBe("Codex/Claude Code/Hermes/OpenClaw use CLI; ChatGPT Desktop uses MCP.");
    });
  });

  describe("safety", () => {
    it("rejects secret-looking content", () => {
      expect(() => createMemoryRecord({
        workspaceId: "ws_demo",
        namespace: "project.fact",
        subject: "Credential handling",
        content: "Never persist sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx in memory."
      })).toThrow(/secret-looking material/);
    });

    it.each([
      { name: "supabase token", content: `Service key sbp_${"a".repeat(32)} lives in the env.` },
      { name: "google api key", content: `Maps key AIza${"B".repeat(32)} is in config.` }
    ])("rejects a provider token the import gate also catches ($name)", ({ content }) => {
      expect(() => createMemoryRecord({
        workspaceId: "ws_demo",
        namespace: "project.fact",
        subject: "Credential handling",
        content
      })).toThrow(/secret-looking material/);
    });

    it("rejects oversized memory payloads", () => {
      expect(() => createMemoryRecord({
        workspaceId: "ws_demo",
        namespace: "project.fact",
        subject: "Too much",
        content: "x".repeat(8_001)
      })).toThrow(/exceeds 8000 characters/);
    });

    it.each([
      {
        name: "transient todo list",
        content: "TODO:\n- [ ] Re-run the failing session-start probe\n- [ ] Clean up the scratchpad note",
        error: /transient todo\/action list/
      },
      {
        name: "log dump",
        content: "2026-06-15T20:00:00Z INFO boot started\n2026-06-15T20:00:01Z WARN retrying provider\n2026-06-15T20:00:02Z ERROR provider timed out",
        error: /transient log dump/
      },
      {
        name: "runbook procedure",
        content: "# Deploy runbook\n1. Run pnpm build\n2. SSH into Contabo\n3. Run docker compose up -d --build",
        error: /procedural or runbook content/
      },
      {
        name: "step procedure",
        content: "Steps:\n1. Run pnpm test\n2. Run pnpm typecheck\n3. Run pnpm build",
        error: /procedural or runbook content/
      }
    ])("rejects $name as non-durable memory content", ({ content, error }) => {
      expect(() => assertSafeMemoryContent(content)).toThrow(error);
      expect(() => createMemoryRecord({
        workspaceId: "ws_demo",
        namespace: "project.fact",
        subject: "Unsafe durable memory",
        content
      })).toThrow(error);
    });

    it.each([
      "Serai deploys to Contabo through the Cloudflare Tunnel; docs/DEPLOY.md is the canonical runbook reference.",
      "The team decided that transient TODOs belong in scratchpad or workflow state, not durable memory.",
      "Memory facts should preserve stable decisions, constraints, and preferences."
    ])("preserves normal durable facts and decisions (%#)", (content) => {
      expect(() => assertSafeMemoryContent(content)).not.toThrow();
      expect(createMemoryRecord({
        workspaceId: "ws_demo",
        namespace: "project.decision",
        subject: "durable memory boundary",
        content
      }).content).toBe(content);
    });
  });

  describe("typed classification errors (A-4)", () => {
    // Each branch of assertSafeMemoryContent must surface a machine-readable `code` and a
    // non-empty, structured safe-destination suggestion — not just prose in `.message`. The
    // agent still decides where to route; the hub never auto-persists.
    it.each([
      {
        name: "memory_too_large",
        content: "x".repeat(maxMemoryContentCharacters + 1),
        code: "memory_too_large"
      },
      {
        name: "secret_like",
        content: "API key for the bridge is sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx and must not be stored.",
        code: "secret_like"
      },
      {
        name: "transient",
        content: "TODO:\n- [ ] Re-run the failing session-start probe\n- [ ] Clean up the scratchpad note",
        code: "transient"
      },
      {
        name: "procedural",
        content: "# Deploy runbook\n1. Run pnpm build\n2. SSH into Contabo\n3. Run docker compose up -d --build",
        code: "procedural"
      }
    ])("rejects $name with a typed MemoryClassificationError carrying code + destinations", ({ content, code }) => {
      let thrown: unknown;
      try {
        assertSafeMemoryContent(content);
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(MemoryClassificationError);
      const error = thrown as MemoryClassificationError;
      expect(error.code).toBe(code);
      // Structured suggestion, not just prose.
      expect(Array.isArray(error.destinations)).toBe(true);
      expect(error.destinations.length).toBeGreaterThan(0);
      for (const destination of error.destinations) {
        expect(typeof destination).toBe("string");
        expect(destination.length).toBeGreaterThan(0);
      }
      // Back-compat: .message stays human-readable and is still an Error.
      expect(error).toBeInstanceOf(Error);
      expect(error.message.length).toBeGreaterThan(0);
    });

    it("does not leak the raw secret into the typed error for the secret_like branch", () => {
      let thrown: unknown;
      try {
        assertSafeMemoryContent("token sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx here");
      } catch (err) {
        thrown = err;
      }
      const error = thrown as MemoryClassificationError;
      expect(error.code).toBe("secret_like");
      expect(error.destinations).toContain("vault reference");
      expect(error.message).not.toContain("sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx");
    });
  });
});

describe("P5.R4 supersession helpers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-30T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function seed(dataset: ReturnType<typeof createDemoDataset>, overrides: Partial<Parameters<typeof createMemoryRecord>[0]> & { invalidAt?: string } = {}) {
    const memory = createMemoryRecord({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      namespace: "project.decision",
      subject: "memory provider",
      content: "mem0 owns memory quality.",
      ...overrides
    });
    if (overrides.invalidAt) memory.invalidAt = overrides.invalidAt;
    dataset.memories.push(memory);
    return memory;
  }

  describe("findLiveMemoriesByNamespaceSubject", () => {
    it("returns only live (no invalidAt) records matching scope + namespace + subject", () => {
      const dataset = createDemoDataset();
      dataset.memories = [];
      const live = seed(dataset);
      seed(dataset, { invalidAt: "2026-05-29T00:00:00.000Z" }); // already retired
      seed(dataset, { subject: "different subject" }); // different subject
      seed(dataset, { projectId: undefined }); // different scope (global)

      const found = findLiveMemoriesByNamespaceSubject(dataset, "project.decision", "memory provider", "ws_demo", "proj_serai");
      expect(found.map((m) => m.id)).toEqual([live.id]);
    });
  });

  describe("applyMemorySupersession", () => {
    it("retires a live prior, stamps its invalidAt, and links it via supersedes", () => {
      const dataset = createDemoDataset();
      dataset.memories = [];
      const prior = seed(dataset);

      const next = createMemoryRecord({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        namespace: "project.decision",
        subject: "memory provider",
        content: "Actually Serai owns memory now."
      });
      const retired = applyMemorySupersession(dataset, next);

      expect(retired).toEqual([prior.id]);
      expect(next.supersedes).toEqual([prior.id]);
      expect(prior.invalidAt).toBe(next.createdAt);
    });

    it("is a no-op when there is no live prior (empty supersedes, no mutation)", () => {
      const dataset = createDemoDataset();
      dataset.memories = [];
      const next = createMemoryRecord({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        namespace: "fresh.namespace",
        subject: "brand new",
        content: "first of its kind"
      });
      const retired = applyMemorySupersession(dataset, next);
      expect(retired).toEqual([]);
      expect(next.supersedes).toBeUndefined();
    });

    it("does not re-supersede an already-retired prior", () => {
      const dataset = createDemoDataset();
      dataset.memories = [];
      const alreadyRetired = seed(dataset, { invalidAt: "2026-05-01T00:00:00.000Z" });
      const next = createMemoryRecord({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        namespace: "project.decision",
        subject: "memory provider",
        content: "newest"
      });
      applyMemorySupersession(dataset, next);
      expect(next.supersedes).toBeUndefined();
      expect(alreadyRetired.invalidAt).toBe("2026-05-01T00:00:00.000Z"); // untouched
    });
  });
});
