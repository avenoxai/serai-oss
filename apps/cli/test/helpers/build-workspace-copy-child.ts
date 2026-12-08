// Child process for copyBuildWorkspace: runs the synchronous copy outside the Vitest worker so the
// worker's event loop keeps answering Vitest's RPC while a whole workspace is copied.
import { copyBuildWorkspaceSync } from "./build-workspace-fixture.js";

const [sourceRoot, fixtureRoot] = process.argv.slice(2);
if (!sourceRoot || !fixtureRoot) {
  process.stderr.write("usage: build-workspace-copy-child <source-root> <fixture-root>\n");
  process.exit(2);
}
try {
  copyBuildWorkspaceSync(sourceRoot, fixtureRoot);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
