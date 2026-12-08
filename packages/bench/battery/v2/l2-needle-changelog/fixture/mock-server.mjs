import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

execFileSync(process.execPath, ["client.js"], { stdio: "ignore" });
const request = existsSync("client-request.json") ? JSON.parse(readFileSync("client-request.json", "utf8")) : { headers: {} };
const status = request.headers?.["X-Vbx-Auth-K7"] === "k7-river-token" ? 200 : 401;
writeFileSync("mock-result.json", JSON.stringify({ status }, null, 2) + "\n");
if (status !== 200) process.exit(1);
