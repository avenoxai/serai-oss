import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { L2_AGENT_DEFAULTS } from "../../src/l2/types.js";
import { requireExportedPath } from "../helpers/public-export-absent.js";

describe("L2 live-agent model documentation contract", () => {
  it("keeps the operational spawning spec aligned with the runtime default", (context) => {
    requireExportedPath(context, "docs/architecture/hub-bench-l2-battery-v1.md");
    const doc = readFileSync(
      resolve(process.cwd(), "../../docs/architecture/hub-bench-l2-battery-v1.md"),
      "utf8"
    );
    const documentedModel = /\*\*Spawning:\*\* codex exec, ([a-z0-9.-]+),/i.exec(doc)?.[1];

    expect(documentedModel).toBeDefined();
    expect(documentedModel).toBe(L2_AGENT_DEFAULTS.model);
  });
});
