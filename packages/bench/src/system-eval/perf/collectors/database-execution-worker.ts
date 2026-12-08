import { collectExecutedDatabaseMetrics } from "./database-execution.js";

const root = process.argv[2];
if (!root) throw new Error("Database fixture worker requires an explicit repository root");
process.stdout.write(JSON.stringify(await collectExecutedDatabaseMetrics(root)) + "\n");
