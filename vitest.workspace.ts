import { defineWorkspace } from "vitest/config";

export default defineWorkspace([
  "packages/core",
  "apps/cli",
  "apps/mcp-server",
  "apps/web"
]);
