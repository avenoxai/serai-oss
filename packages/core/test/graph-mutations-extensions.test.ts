import { afterEach, describe, expect, it, vi } from "vitest";
import "../src/policy-cedar.js"; // registers the default Cedar policy engine (side effect)
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { applyGraphMutation } from "../src/graph-mutations.js";
import type { GraphMutationInput } from "../src/types.js";

// PRD operator-activation-loop E2: web-native extension install/bind/activate routes
// through the SAME unified graph-mutation envelope (and the SAME core store methods)
// that CLI and MCP already call. These tests pin the dispatch + the three-artifact
// envelope (receipt + version + war-room event) and the dispatch-equality invariant.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const OWNER_AGENT = "agent_codex"; // owned by user_avenox (workspace owner → admin access)
const NATIVE_CATALOG = "ext_cat_hub_native"; // demo-seeded native catalog entry (tool slug "diagnostics")

function freshStore() {
  return new InMemoryHubStore(createDemoDataset());
}

function counts(store: InMemoryHubStore) {
  const d = store.snapshot();
  return {
    receipts: d.receipts.length,
    versions: d.resourceVersions.length,
    events: d.warRoomEvents.length,
    installs: d.extensionInstalls.length,
    bindings: d.projectToolBindings.length,
    activations: d.sessionExtensionActivations.length
  };
}

function baseInput(overrides: Partial<GraphMutationInput>): GraphMutationInput {
  return {
    workspaceId: WS,
    projectId: PROJECT,
    actorId: OWNER_AGENT,
    mutationType: "install_extension",
    params: {},
    ...overrides
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("applyGraphMutation — install_extension (E2.A1)", () => {
  it("mints the full three-artifact envelope and a new install row", () => {
    const store = freshStore();
    const before = counts(store);
    const result = applyGraphMutation(
      store,
      baseInput({ mutationType: "install_extension", params: { catalogEntryId: NATIVE_CATALOG } })
    );

    expect(result.applied).toBe(true);
    expect(result.resourceKind).toBe("extension-install");
    const after = counts(store);
    expect(after.receipts).toBe(before.receipts + 1);
    expect(after.versions).toBe(before.versions + 1);
    expect(after.events).toBe(before.events + 1);
    expect(after.installs).toBe(before.installs + 1);
  });

  it("attaches the resource_version to the same receipt (no second receipt)", () => {
    const store = freshStore();
    const result = applyGraphMutation(
      store,
      baseInput({ mutationType: "install_extension", params: { catalogEntryId: NATIVE_CATALOG } })
    );
    expect(result.version).toBeDefined();
    expect(result.version!.sourceReceiptIds).toContain(result.receipt.id);
  });
});

describe("applyGraphMutation — dispatch equality (E2.A2)", () => {
  it("install_extension dispatches to store.installExtension with the envelope scope", () => {
    const store = freshStore();
    const spy = vi.spyOn(store, "installExtension"); // call-through: observes, does not fake behavior
    applyGraphMutation(
      store,
      baseInput({ mutationType: "install_extension", params: { catalogEntryId: NATIVE_CATALOG } })
    );
    expect(spy).toHaveBeenCalledTimes(1);
    const arg = spy.mock.calls[0]![0]!;
    expect(arg.workspaceId).toBe(WS);
    expect(arg.actorId).toBe(OWNER_AGENT);
    expect(arg.catalogEntryId).toBe(NATIVE_CATALOG);
  });

  it("produces the same install record as a direct store.installExtension call (no re-impl)", () => {
    const viaMutation = freshStore();
    applyGraphMutation(
      viaMutation,
      baseInput({ mutationType: "install_extension", params: { catalogEntryId: NATIVE_CATALOG } })
    );
    const mutationInstall = viaMutation.snapshot().extensionInstalls.at(-1)!;

    const direct = freshStore();
    const directInstall = direct.installExtension({
      dataset: direct.snapshot(),
      workspaceId: WS,
      actorId: OWNER_AGENT,
      catalogEntryId: NATIVE_CATALOG
    }).resource!;

    // Same core method → identical install shape (modulo generated id + timestamp).
    expect(mutationInstall.catalogEntryId).toBe(directInstall.catalogEntryId);
    expect(mutationInstall.status).toBe(directInstall.status);
    expect(mutationInstall.scope).toBe(directInstall.scope);
    expect(mutationInstall.installedBy).toBe(directInstall.installedBy);
  });

  it("strips client-smuggled identity/scope from params — the envelope wins (authz)", () => {
    const store = freshStore();
    const spy = vi.spyOn(store, "installExtension");
    applyGraphMutation(
      store,
      baseInput({
        mutationType: "install_extension",
        actorId: OWNER_AGENT,
        // A malicious client tries to act as another principal / workspace via params.
        params: { catalogEntryId: NATIVE_CATALOG, actorId: "agent_readonly", workspaceId: "ws_evil", projectId: "proj_evil" }
      })
    );
    const arg = spy.mock.calls[0]![0]!;
    expect(arg.actorId).toBe(OWNER_AGENT);
    expect(arg.workspaceId).toBe(WS);
  });
});

describe("applyGraphMutation — install_extension idempotency", () => {
  it("replaying the same idempotencyKey writes nothing new", () => {
    const store = freshStore();
    const input = baseInput({
      mutationType: "install_extension",
      params: { catalogEntryId: NATIVE_CATALOG },
      idempotencyKey: "idem-install-1"
    });
    applyGraphMutation(store, input);
    const afterFirst = counts(store);
    const second = applyGraphMutation(store, input);
    expect(second.idempotent).toBe(true);
    expect(counts(store).installs).toBe(afterFirst.installs);
    expect(counts(store).receipts).toBe(afterFirst.receipts);
  });
});

describe("applyGraphMutation — bind_extension_tool + activate_session_extension", () => {
  function installNative(store: InMemoryHubStore): string {
    applyGraphMutation(
      store,
      baseInput({ mutationType: "install_extension", params: { catalogEntryId: NATIVE_CATALOG } })
    );
    return store.snapshot().extensionInstalls.at(-1)!.id;
  }

  it("bind_extension_tool dispatches to bindExtensionToolToProject and creates a binding (E2.A2)", () => {
    const store = freshStore();
    const installId = installNative(store);
    const spy = vi.spyOn(store, "bindExtensionToolToProject");

    const result = applyGraphMutation(
      store,
      baseInput({
        mutationType: "bind_extension_tool",
        params: { installId, toolSlug: "diagnostics", allowedSurfaces: ["web", "cli", "mcp"] }
      })
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.applied).toBe(true);
    expect(result.resourceKind).toBe("project-tool-binding");
    expect(
      store.snapshot().projectToolBindings.some((b) => b.installId === installId && b.toolSlug === "diagnostics")
    ).toBe(true);
  });

  it("activate_session_extension dispatches to activateSessionExtension and records an activation", () => {
    const store = freshStore();
    const installId = installNative(store);
    applyGraphMutation(
      store,
      baseInput({
        mutationType: "bind_extension_tool",
        params: { installId, toolSlug: "diagnostics", allowedSurfaces: ["web", "cli", "mcp"] }
      })
    );
    const bindingId = store.snapshot().projectToolBindings.at(-1)!.id;
    const spy = vi.spyOn(store, "activateSessionExtension");

    const result = applyGraphMutation(
      store,
      baseInput({
        mutationType: "activate_session_extension",
        params: { bindingId, sessionId: "session_skeleton", surface: "web" }
      })
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.resourceKind).toBe("session-extension-activation");
    // The envelope always mints a receipt, whether the mutator allowed or blocked.
    expect(result.receipt).toBeDefined();
    expect(result.applied).toBe(true);
    expect(store.snapshot().sessionExtensionActivations.some((a) => a.bindingId === bindingId)).toBe(true);
  });
});
