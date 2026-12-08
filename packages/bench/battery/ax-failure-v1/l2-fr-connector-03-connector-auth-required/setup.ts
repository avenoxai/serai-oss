import type { L2SetupContext } from "../../../src/l2/battery.js";
import { setupFailureTask } from "../_failure-setup.js";
export function setup(workdir: string, ctx?: L2SetupContext): void { setupFailureTask(workdir, "l2-fr-connector-03-connector-auth-required", ctx); }
