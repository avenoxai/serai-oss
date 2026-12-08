import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function readApp(relative: string): Promise<string> {
  return readFile(resolve(appRoot, relative), "utf8");
}

describe("live UI demo id hygiene", () => {
  // The run timeline (with its diagnostics export button) lives on the merged
  // Activity surface; /runs is a redirect stub. T1-17 moved the export call into
  // the client button component (write-gated POST instead of a GET link).
  let runHistory = "";
  let exportButton = "";
  let documentsBrowser = "";

  beforeAll(async () => {
    [runHistory, exportButton, documentsBrowser] = await Promise.all([
      readApp("app/app/activity/run-history.tsx"),
      readApp("app/app/activity/diagnostics-export-button.tsx"),
      readApp("app/app/documents/documents-browser.tsx")
    ]);
  });

  it("does not pin diagnostics export links to the demo scope", () => {
    expect(exportButton).toContain("/api/diagnostics?limit=100");
    expect(exportButton).toContain('method: "POST"');
    for (const source of [runHistory, exportButton]) {
      expect(source).not.toContain("workspaceId=ws_demo");
      expect(source).not.toContain("projectId=proj_serai");
      expect(source).not.toContain("actorId=agent_codex");
    }
  });

  it("does not suggest demo actors in document search examples", () => {
    expect(documentsBrowser).not.toContain("agent_codex");
    expect(documentsBrowser).toContain("author:codex");
  });
});
