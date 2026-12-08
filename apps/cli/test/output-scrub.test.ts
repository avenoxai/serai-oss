import { describe, expect, it } from "vitest";
import { generateClaimCode, generateJoinInvitationCode } from "@serai/core";
import {
  attachWireDiagnostics,
  compactEmbeddings,
  isErrorEnvelopePayload,
  recipeOutputRoute,
  scrubCliOutputPayload,
  serializeJsonPayload,
  stringifyScrubbedJsonPayload
} from "../src/output-scrub.js";

function vector(length: number): number[] {
  return Array.from({ length }, (_, index) => Number(((index + 1) / 100).toFixed(4)));
}

describe("compactEmbeddings", () => {
  it("compacts nested embedding-like float arrays", () => {
    const payload = {
      receipt: {
        metadata: {
          embedding: vector(20)
        }
      }
    };

    const scrubbed = compactEmbeddings(payload);

    expect(scrubbed.receipt.metadata.embedding).toEqual({
      dims: 20,
      sample: [0.01, 0.02, 0.03],
      hash: expect.stringMatching(/^sha256:[a-f0-9]{16}$/)
    });
  });

  it("leaves short and integer numeric arrays untouched", () => {
    const payload = {
      scores: [0.4, 0.8, 0.9],
      ids: Array.from({ length: 20 }, (_, index) => index + 1)
    };

    expect(compactEmbeddings(payload)).toEqual(payload);
  });

  it("is idempotent for already compacted vectors", () => {
    const payload = {
      embedding: {
        dims: 1536,
        sample: [0.12, -0.34, 0.56],
        hash: "sha256:0123456789abcdef"
      }
    };

    expect(compactEmbeddings(compactEmbeddings(payload))).toEqual(payload);
  });

  it("scrubs CLI-boundary JSON without leaking the tail of the vector", () => {
    const payload = { embedding: vector(18), labels: ["kept"] };
    const rendered = stringifyScrubbedJsonPayload(payload);

    expect(rendered).toContain("\"dims\":18");
    expect(rendered).toContain("\"sample\":[0.01,0.02,0.03]");
    expect(rendered).not.toContain("0.18");
    expect(JSON.parse(rendered)).toEqual({
      embedding: {
        dims: 18,
        sample: [0.01, 0.02, 0.03],
        hash: expect.stringMatching(/^sha256:[a-f0-9]{16}$/)
      },
      labels: ["kept"]
    });
  });
});

describe("recipe authored-data output", () => {
  const authored = () => ({
    version: "serai.recipe.v1",
    params: [{ name: "schedule", type: "json", default: { values: vector(20) } }],
    steps: [{ id: "inspect", params: { values: vector(20) } }],
    outputContract: { example: vector(20) },
    metadata: { measurements: vector(20) }
  });

  it.each(["recipes-show", "recipes:show"])("preserves only %s's manifest while compacting adjacent diagnostic arrays", (command) => {
    const manifest = authored();
    const payload = {
      version: { manifest, metadata: { measurements: vector(20) } },
      metadata: { measurements: vector(20) },
      embedding: vector(20)
    };
    const output = JSON.parse(serializeJsonPayload(payload, { recipeOutputRoute: recipeOutputRoute(command) }));
    expect(output.version.manifest).toEqual(manifest);
    for (const diagnostic of [output.embedding, output.metadata.measurements, output.version.metadata.measurements]) {
      expect(diagnostic).toMatchObject({ dims: 20, sample: [0.01, 0.02, 0.03] });
    }
    expect(payload.version.manifest).toEqual(manifest);
    expect(payload.embedding).toEqual(vector(20));
  });

  it.each(["recipes-validate", "recipes:validate"])("preserves %s's normalized manifest", (command) => {
    const manifest = authored();
    const output = JSON.parse(serializeJsonPayload({ valid: true, manifest }, { recipeOutputRoute: recipeOutputRoute(command) }));
    expect(output.manifest).toEqual(manifest);
  });

  it("does not let a recipe tag or payload-provided route disable generic compaction", () => {
    const payload = { version: { manifest: authored() }, recipeOutputRoute: "show" };
    const output = JSON.parse(serializeJsonPayload(payload));
    expect(output.version.manifest.params[0].default.values).toMatchObject({ dims: 20 });
    expect(recipeOutputRoute("receipts")).toBeUndefined();
    expect(recipeOutputRoute("recipes:export")).toBeUndefined();
  });

  it("does not preserve a tagged manifest outside the selected route's exact path", () => {
    const payload = { manifest: authored(), echo: { version: { manifest: authored() } } };
    const output = JSON.parse(serializeJsonPayload(payload, { recipeOutputRoute: "show" }));
    expect(output.manifest.params[0].default.values).toMatchObject({ dims: 20 });
    expect(output.echo.version.manifest.params[0].default.values).toMatchObject({ dims: 20 });
  });

  it.each([
    { version: "other.v1", params: [], steps: [], values: vector(20) },
    { version: "serai.recipe.v1", values: vector(20) }
  ])("requires a recipe manifest shape at the selected path", (manifest) => {
    const output = JSON.parse(serializeJsonPayload({ manifest }, { recipeOutputRoute: "validate" }));
    expect(output.manifest.values).toMatchObject({ dims: 20 });
  });

  it("still redacts secret fields and text inside authored recipe data", () => {
    const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxx"].join("-");
    const manifest = {
      ...authored(),
      metadata: { apiKey: secret, description: `Never expose ${secret}`, measurements: vector(20) }
    };
    const text = serializeJsonPayload({ version: { manifest } }, { recipeOutputRoute: "show" });
    const output = JSON.parse(text);
    expect(text).not.toContain(secret);
    expect(output.version.manifest.metadata.apiKey).toBe("[redacted]");
    expect(output.version.manifest.metadata.measurements).toEqual(vector(20));
  });

  it("prices the full preserved manifest and compacted diagnostics against emitted bytes", () => {
    const payload = { version: { manifest: authored() }, embedding: vector(20), diagnostics: { phase: "test" } };
    const text = serializeJsonPayload(payload, { recipeOutputRoute: "show" });
    expect(JSON.parse(text).diagnostics.wireBytes).toBe(Buffer.byteLength(text));
  });

  it.each(["recipes-import", "recipes:import"])("preserves %s's manifest copies without exempting neighboring data", (command) => {
    const manifest = authored();
    const resource = { manifest, metadata: { measurements: vector(20) } };
    const payload = {
      recipe: resource,
      version: resource,
      validation: { manifest, measurements: vector(20) },
      resourceVersion: { snapshot: { recipe: resource, version: resource, measurements: vector(20) } },
      echo: { version: resource },
      manifest,
      diagnostics: { measurements: vector(20) }
    };
    const text = serializeJsonPayload(payload, { recipeOutputRoute: recipeOutputRoute(command) });
    const output = JSON.parse(text);
    for (const copy of [output.recipe, output.version, output.validation,
      output.resourceVersion.snapshot.recipe, output.resourceVersion.snapshot.version]) {
      expect(copy.manifest).toEqual(manifest);
    }
    for (const diagnostic of [output.recipe.metadata.measurements, output.version.metadata.measurements,
      output.validation.measurements, output.resourceVersion.snapshot.measurements,
      output.resourceVersion.snapshot.recipe.metadata.measurements, output.resourceVersion.snapshot.version.metadata.measurements,
      output.echo.version.manifest.params[0].default.values, output.manifest.params[0].default.values,
      output.diagnostics.measurements]) {
      expect(diagnostic).toMatchObject({ dims: 20, sample: [0.01, 0.02, 0.03] });
    }
    expect(output.diagnostics.wireBytes).toBe(Buffer.byteLength(text));
    expect(payload.recipe.manifest).toEqual(manifest);
    expect(payload.recipe.metadata.measurements).toEqual(vector(20));
  });

  it.each(["recipes-plan-run", "recipes:plan-run"])("preserves only %s's manifests and plan input", (command) => {
    const manifest = authored();
    const paramValues = { values: vector(20), nested: [{ values: vector(20) }] };
    const payload = {
      recipe: { manifest, metadata: { measurements: vector(20) } },
      version: { manifest },
      plan: { paramValues, metadata: { measurements: vector(20) } },
      echo: { plan: { paramValues }, version: { manifest } },
      receipt: { metadata: { measurements: vector(20) } },
      diagnostics: {}
    };
    const text = serializeJsonPayload(payload, { recipeOutputRoute: recipeOutputRoute(command) });
    const output = JSON.parse(text);
    expect(output.recipe.manifest).toEqual(manifest);
    expect(output.version.manifest).toEqual(manifest);
    expect(output.plan.paramValues).toEqual(paramValues);
    for (const diagnostic of [output.recipe.metadata.measurements, output.plan.metadata.measurements,
      output.receipt.metadata.measurements, output.echo.plan.paramValues.values,
      output.echo.version.manifest.params[0].default.values]) {
      expect(diagnostic).toMatchObject({ dims: 20, sample: [0.01, 0.02, 0.03] });
    }
    expect(output.diagnostics.wireBytes).toBe(Buffer.byteLength(text));
    expect(payload.plan.paramValues).toEqual(paramValues);
  });

  it("does not exempt plan input on another route or without a valid version manifest", () => {
    const payload = { plan: { paramValues: { values: vector(20) } } };
    for (const recipeOutputRoute of ["import", "plan-run"] as const) {
      const output = JSON.parse(serializeJsonPayload(payload, { recipeOutputRoute }));
      expect(output.plan.paramValues.values).toMatchObject({ dims: 20 });
    }
  });

  it.each(["import", "plan-run"] as const)("keeps secret redaction and structural bounds on %s authored data", (recipeOutputRoute) => {
    const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxx"].join("-");
    let deep: unknown = { values: vector(20) };
    for (let index = 0; index < 300; index++) deep = { next: deep };
    const paramValues = { values: vector(20), apiKey: secret, description: `Never expose ${secret}`, deep };
    const manifest = { ...authored(), metadata: paramValues };
    const payload = {
      recipe: { manifest }, version: { manifest }, validation: { manifest },
      resourceVersion: { snapshot: { recipe: { manifest }, version: { manifest } } },
      plan: { paramValues }
    };
    const safe = scrubCliOutputPayload(payload) as typeof payload;
    const text = serializeJsonPayload(payload, { recipeOutputRoute });
    const output = JSON.parse(text);
    expect(text).not.toContain(secret);
    expect(text).toContain("[unserializable]");
    expect(output.recipe.manifest).toEqual(safe.recipe.manifest);
    expect(output.version.manifest).toEqual(safe.version.manifest);
    expect(output.version.manifest.metadata.apiKey).toBe("[redacted]");
    if (recipeOutputRoute === "plan-run") expect(output.plan.paramValues).toEqual(safe.plan.paramValues);
    else {
      expect(output.validation.manifest).toEqual(safe.validation.manifest);
      expect(output.resourceVersion.snapshot.recipe.manifest).toEqual(safe.resourceVersion.snapshot.recipe.manifest);
      expect(output.resourceVersion.snapshot.version.manifest).toEqual(safe.resourceVersion.snapshot.version.manifest);
    }
  });
});

describe("attachWireDiagnostics", () => {
  it("measures wireBytes against the scrubbed serialization, not the raw payload", () => {
    const payload = { diagnostics: { phase: "test" }, receipt: { embedding: vector(32) } };

    const stamped = attachWireDiagnostics(payload) as unknown as { diagnostics: { wireBytes: number; wireTokens: number } };
    const emitted = serializeJsonPayload(payload);

    // The reported wireBytes equal the bytes actually emitted (embeddings compacted)...
    expect(stamped.diagnostics.wireBytes).toBe(Buffer.byteLength(emitted));
    expect(stamped.diagnostics.wireTokens).toBeGreaterThan(0);
    // ...and are strictly smaller than the raw JSON, which the old code measured (overstating size).
    expect(stamped.diagnostics.wireBytes).toBeLessThan(Buffer.byteLength(JSON.stringify(payload)));
  });

  it("leaves a payload without a diagnostics object untouched", () => {
    const payload = { receipt: { embedding: vector(20) } };
    expect(attachWireDiagnostics(payload)).toBe(payload);
  });
});

describe("issued capabilities", () => {
  const claimToken = "claim-token-must-reach-the-worker";
  const claimLeaseExpiresAt = "2099-01-01T00:00:00.000Z";

  it("preserves only a committed task-claim result in full and compact projections", () => {
    const full = {
      state: "found",
      committed: true,
      value: {
        task: {
          id: "task-1",
          status: "running",
          claimedByActorId: "actor-1",
          claimLeaseExpiresAt,
          claimToken
        },
        receipt: { status: "executed" }
      },
      diagnostics: {}
    };
    const compact = {
      ...full,
      value: {
        taskId: "task-1",
        status: "running",
        claimLeaseExpiresAt,
        claimToken
      }
    };

    for (const payload of [full, compact]) {
      const wire = serializeJsonPayload(payload, { issuedCapabilityRoute: "task-claim" });
      expect(wire).toContain(claimToken);
      expect((JSON.parse(wire) as any).diagnostics?.wireBytes ?? full.diagnostics).toBeDefined();
    }
    expect((scrubCliOutputPayload(full) as any).value.task.claimToken).toBe("[redacted]");
    expect((scrubCliOutputPayload({ ...full, committed: false }, { issuedCapabilityRoute: "task-claim" }) as any)
      .value.task.claimToken).toBe("[redacted]");
    expect((scrubCliOutputPayload({ ok: true, value: { nested: { claimToken } } }, { issuedCapabilityRoute: "task-claim" }) as any)
      .value.nested.claimToken).toBe("[redacted]");
  });

  it("measures diagnostics against final emitted task-claim bytes", () => {
    const payload = {
      state: "found",
      committed: true,
      value: {
        task: { id: "task-1", status: "running", claimedByActorId: "actor-1", claimLeaseExpiresAt, claimToken },
        receipt: { status: "executed" }
      },
      diagnostics: {}
    };
    const wire = serializeJsonPayload(payload, { issuedCapabilityRoute: "task-claim" });
    expect(JSON.parse(wire).diagnostics.wireBytes).toBe(Buffer.byteLength(wire));
  });

  it("preserves hub-token, connect, and join issuance only on their exact dispatch routes", () => {
    const token = "header.payload.signature";
    const hubToken = { token, authorizationHeader: `Bearer ${token}`, claims: { sub: "user-1", workspace_id: "ws-1" } };
    expect((scrubCliOutputPayload(hubToken, { issuedCapabilityRoute: "hub-token" }) as any).token).toBe(token);
    expect((scrubCliOutputPayload(hubToken, { issuedCapabilityRoute: "connect" }) as any).token).toBe("[redacted]");

    const claimCode = generateClaimCode();
    const claimUrl = `https://app.serai.run/agents#code=${encodeURIComponent(claimCode)}`;
    const connect = { mode: "apply", enrollment: { status: "enrolled", agentId: "agent-1", enrollmentId: "enrollment-1", claimCode, claimUrl } };
    const safeConnect = scrubCliOutputPayload(connect, { issuedCapabilityRoute: "connect" }) as any;
    expect(safeConnect.enrollment.claimCode).toBe(claimCode);
    expect(safeConnect.enrollment.claimUrl).toBe(claimUrl);

    const invitation = generateJoinInvitationCode();
    const instruction = `https://app.serai.run/agents?invite=${encodeURIComponent(invitation)}#code=${encodeURIComponent(claimCode)}`;
    const join = { mode: "join", browserRequired: true, connectState: { nextAction: { instruction } } };
    expect((scrubCliOutputPayload(join, { issuedCapabilityRoute: "join" }) as any).connectState.nextAction.instruction)
      .toBe(instruction);
    expect((scrubCliOutputPayload({ echo: join }, { issuedCapabilityRoute: "join" }) as any).echo.connectState.nextAction.instruction)
      .not.toBe(instruction);
  });
});

describe("isErrorEnvelopePayload", () => {
  it.each([
    ["string error", { error: "Unknown command \"list-tools\"", commands: ["tools"] }],
    ["structured error", { error: { code: "store_hydration_failed", message: "timeout" } }],
    ["unknown_workspace string", { error: "unknown_workspace" }]
  ])("flags a returned %s envelope so the process can exit non-zero", (_label, payload) => {
    expect(isErrorEnvelopePayload(payload)).toBe(true);
  });

  it.each([
    ["a normal tools list", { tools: [{ name: "local.echo" }] }],
    ["a not-connected status", { status: "not-connected", hasAgent: false }],
    ["a falsy error field", { error: null, data: 1 }],
    ["an empty-string error field", { error: "" }],
    ["a record whose error lives nested", { result: { error: "inner" } }],
    ["an array payload", [{ error: "x" }]],
    ["null", null],
    ["a primitive", "ok"]
  ])("does not flag %s", (_label, payload) => {
    expect(isErrorEnvelopePayload(payload)).toBe(false);
  });
});
