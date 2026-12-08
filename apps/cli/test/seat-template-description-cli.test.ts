import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SeatTemplate } from "@serai/core";

import { createStoreProbeRoot, parseJson, runHub } from "./cli-subprocess-helpers.js";

describe("seat-template description CLI roundtrip", () => {
  it.each(["--body", "--content"])("clears a persisted description with an explicit empty %s", async (flag) => {
    const root = createStoreProbeRoot("serai-seat-description-");
    const env = { SERAI_STORE_PATH: join(root, "events.jsonl") };
    const updateVerb = flag === "--body" ? ["seat-template", "update"] : ["seat-template:update"];
    try {
      const created = await runHub([
        "seat-template", "create", "--json", "--label", "Description roundtrip",
        "--baseRole", "viewer", "--body", "Original description"
      ], env, "", root);
      expect(created.code, created.stderr).toBe(0);
      const { template } = parseJson(created.stdout) as { template: SeatTemplate };
      expect(template.description).toBe("Original description");

      const renamed = await runHub([
        ...updateVerb, "--json", "--template", template.key, "--label", "Renamed description roundtrip"
      ], env, "", root);
      expect(renamed.code, renamed.stderr).toBe(0);
      expect(parseJson(renamed.stdout)).toMatchObject({ template: { description: "Original description" } });

      const cleared = await runHub([
        ...updateVerb, "--json", "--template", template.key, flag, "",
        ...(flag === "--body" ? ["--content", "Must not override an explicitly empty body"] : [])
      ], env, "", root);
      expect(cleared.code, cleared.stderr).toBe(0);
      const clearedTemplate = (parseJson(cleared.stdout) as { template: SeatTemplate }).template;
      expect(clearedTemplate.description).toBeUndefined();

      // Reopen the JSONL store in another public command. Omitting both aliases preserves the clear.
      const reopened = await runHub([
        ...updateVerb, "--json", "--template", template.key, "--label", "Reopened description roundtrip"
      ], env, "", root);
      expect(reopened.code, reopened.stderr).toBe(0);
      const persistedTemplate = (parseJson(reopened.stdout) as { template: SeatTemplate }).template;
      expect(persistedTemplate.description).toBeUndefined();
      expect(persistedTemplate).toMatchObject({
        id: template.id, key: template.key, label: "Reopened description roundtrip", status: template.status,
        baseRole: template.baseRole, riskCeiling: template.riskCeiling,
        defaultAudience: template.defaultAudience, capabilities: template.capabilities,
        toolDefaults: template.toolDefaults, isDefault: template.isDefault
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
