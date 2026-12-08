import { runPublicTreeCli } from './check-public-tree.mjs';
try { process.exitCode = runPublicTreeCli(process.argv.slice(2), { exportMode: true }); }
catch { process.stderr.write('Public export refused; verify inspection findings and destination requirements.\n'); process.exitCode = 1; }
