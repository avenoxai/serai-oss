// Loaded only by the fleet subprocess test via Node's --import option. Keep
// host probes synthetic so neither the test nor its diagnostics reads live argv.
import os from "node:os";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

os.platform = () => "darwin";
os.cpus = () => Array.from({ length: 8 }, () => ({}));
os.totalmem = () => 16 * 1024 ** 3;
os.freemem = () => 0.5 * 1024 ** 3;
os.loadavg = () => [64, 64, 64];

const originalSpawnSync = childProcess.spawnSync;
childProcess.spawnSync = (command, args = [], ...options) => {
  if (command === "ps") {
    const stdout = args.includes("pid=,ppid=,stat=,rss=,etime=,command=")
      ? Array.from({ length: 8 }, (_, index) => `${101 + index} 1 S 65536 00:10 claude -p fixture`).join("\n")
      : "";
    return { status: 0, stdout, stderr: "" };
  }
  if (command === "memory_pressure") return { status: 1, stdout: "", stderr: "" };
  if (command === "vm_stat") return { status: 1, stdout: "", stderr: "" };
  if (command === "sysctl" && args.includes("vm.swapusage")) {
    return { status: 0, stdout: "vm.swapusage: total = 16384M used = 16384M", stderr: "" };
  }
  return originalSpawnSync(command, args, ...options);
};
syncBuiltinESMExports();
