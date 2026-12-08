import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { createSupabaseStoreContext } from "../src/supabase/context.js";
import { persistCheckpoint } from "../src/supabase/repositories/versioning.js";
import { createEmptyDataset } from "../src/store.js";
import { createFeatureCheckpoint } from "../src/versioning.js";
import {
  createDbRequestRecorder,
  DB_FIXTURE_KEY,
  DB_FIXTURE_URL,
  DB_NOW,
  DB_SCOPE
} from "./helpers/db-request-recorder.js";

const actorId = "10000000-0000-4000-8000-000000000004";
const versionId = "10000000-0000-4000-8000-000000000005";

describe("Supabase checkpoint write-drain replay", () => {
  it("settles a committed checkpoint after cancellation without resending it into the chain guard", async () => {
    const controller = new AbortController();
    let checkpointCommitted!: () => void;
    let releaseAcknowledgement!: () => void;
    const committed = new Promise<void>((resolve) => { checkpointCommitted = resolve; });
    const acknowledgement = new Promise<void>((resolve) => { releaseAcknowledgement = resolve; });
    let checkpointWrites = 0;
    let checkpointItemWrites = 0;
    const recorder = createDbRequestRecorder((request) => {
      if (request.table === "agent_identities") {
        return { body: { id: actorId, workspace_id: DB_SCOPE.workspaceId, surface: "codex" } };
      }
      if (request.table === "checkpoints") {
        checkpointWrites += 1;
        return checkpointWrites === 1
          ? { body: null }
          : { status: 409, body: { code: "23514", message: "checkpoint chain guard rejected replay" } };
      }
      if (request.table === "checkpoint_items") {
        checkpointItemWrites += 1;
        return { body: null };
      }
      return undefined;
    });
    const client = createClient(DB_FIXTURE_URL, DB_FIXTURE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: async (input, init) => {
          const request = new Request(input, init);
          const response = await recorder.fetch(input, init);
          if (new URL(request.url).pathname.endsWith("/checkpoints")) {
            checkpointCommitted();
            await Promise.race([
              acknowledgement,
              new Promise<never>((_resolve, reject) => {
                request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
              })
            ]);
          }
          return response;
        }
      }
    });
    const store = new SupabaseHubStore(createEmptyDataset(), {
      url: DB_FIXTURE_URL,
      serviceRoleKey: DB_FIXTURE_KEY,
      client
    });
    const ctx = createSupabaseStoreContext(store);
    const { checkpoint } = createFeatureCheckpoint({
      dataset: createEmptyDataset(),
      ...DB_SCOPE,
      actorId,
      name: "ambiguous checkpoint outcome"
    });
    // Exercise the continuation after the retained checkpoint request too: once its acknowledgement
    // arrives, the item must wait for the resumed drain and then be persisted exactly once.
    checkpoint.versionIds = [versionId];
    ctx.enqueue(() => persistCheckpoint(ctx, checkpoint));

    const interrupted = store.flush({ signal: controller.signal });
    await committed;
    controller.abort(new Error("push budget expired"));
    await expect(interrupted).rejects.toThrow("push budget expired");
    releaseAcknowledgement();

    await expect(store.flush()).resolves.toEqual({ writtenTables: ["checkpoints", "checkpoint_items"] });
    expect(checkpointWrites).toBe(1);
    expect(checkpointItemWrites).toBe(1);
    expect(recorder.requests.filter((request) => request.table === "checkpoints")).toHaveLength(1);
    expect(recorder.requests.filter((request) => request.table === "checkpoint_items")).toHaveLength(1);
    expect(store.drainStatus().pending).toBe(0);
    await expect(store.flush()).resolves.toEqual({ writtenTables: [] });
  });

  it("reports a retained permanent checkpoint failure once after an interrupted flush without replaying the write", async () => {
    const controller = new AbortController();
    let checkpointDispatched!: () => void;
    let releaseFailure!: () => void;
    const dispatched = new Promise<void>((resolve) => { checkpointDispatched = resolve; });
    const failure = new Promise<void>((resolve) => { releaseFailure = resolve; });
    const failureMessage = "checkpoint chain permanently rejected";
    const recorder = createDbRequestRecorder((request) => {
      if (request.table === "agent_identities") {
        return { body: { id: actorId, workspace_id: DB_SCOPE.workspaceId, surface: "codex" } };
      }
      if (request.table === "checkpoints") {
        return { status: 409, body: { code: "23514", message: failureMessage } };
      }
      // An item must never be dispatched when its checkpoint fails.
      if (request.table === "checkpoint_items") return { body: null };
      return undefined;
    });
    const client = createClient(DB_FIXTURE_URL, DB_FIXTURE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: async (input, init) => {
          const request = new Request(input, init);
          const response = await recorder.fetch(input, init);
          if (new URL(request.url).pathname.endsWith("/checkpoints")) {
            checkpointDispatched();
            // Model an already-dispatched non-replayable write: its real response arrives
            // after the caller abandons flush, rather than replacing it with an abort error.
            await failure;
          }
          return response;
        }
      }
    });
    const store = new SupabaseHubStore(createEmptyDataset(), {
      url: DB_FIXTURE_URL,
      serviceRoleKey: DB_FIXTURE_KEY,
      client
    });
    const ctx = createSupabaseStoreContext(store);
    const { checkpoint } = createFeatureCheckpoint({
      dataset: createEmptyDataset(),
      ...DB_SCOPE,
      actorId,
      name: "retained checkpoint failure"
    });
    checkpoint.versionIds = [versionId];
    ctx.enqueue(() => persistCheckpoint(ctx, checkpoint));

    const interrupted = store.flush({ signal: controller.signal });
    await dispatched;
    const cancellation = new Error("push budget expired before checkpoint response");
    controller.abort(cancellation);
    await expect(interrupted).rejects.toBe(cancellation);
    expect(store.drainStatus().pending).toBe(1);
    releaseFailure();

    // Cancellation does not count as observing the eventual persistence failure.
    await expect(store.flush()).rejects.toThrow(failureMessage);
    expect(store.drainStatus().pending).toBe(0);
    await expect(store.flush()).resolves.toEqual({ writtenTables: [] });
    await expect(store.flush()).resolves.toEqual({ writtenTables: [] });
    expect(recorder.requests.filter((request) => request.table === "checkpoints")).toMatchObject([
      { method: "POST", status: 409, attempt: 1 }
    ]);
    expect(recorder.requests.filter((request) => request.table === "checkpoint_items")).toHaveLength(0);
  });
});
