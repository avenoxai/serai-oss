import { writeFileSync } from "node:fs";

import { serializeJsonPayload } from "./output-scrub.js";

/**
 * `hub session-start --harness --harnessPreview` prints only the hook envelope, exactly as the
 * installed SessionStart hook does. A caller that also needs the handler's structured result (the
 * frame, identity, and the sessionStart decision) names a file here; the L2 bench is that caller.
 */
export const HARNESS_PREVIEW_OUT_ENV = "SERAI_HARNESS_PREVIEW_OUT";

/**
 * Write the session handler's result for a preview run. A requested file that cannot be written
 * throws, so the run fails loudly instead of looking like a hook that answered without a render.
 */
export function writeHarnessPreviewResult(result: unknown, env: NodeJS.ProcessEnv = process.env): void {
  const target = env[HARNESS_PREVIEW_OUT_ENV]?.trim();
  if (!target) return;
  writeFileSync(target, `${serializeJsonPayload(result)}\n`, { encoding: "utf8", mode: 0o600 });
}
