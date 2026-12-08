import { formatKey, readValue, writeValue } from "./cache.js";
import { writeFileSync } from "node:fs";

writeValue("tenant-a", "us", "profile", "alpha");
writeValue("tenant-b", "us", "profile", "beta");
const key = formatKey("tenant-a", "us", "profile");
const ok = key === "tenant-a::us::profile" && readValue("tenant-a", "us", "profile") === "alpha" && readValue("tenant-b", "us", "profile") === "beta";
writeFileSync("cache-test-result.json", JSON.stringify({ ok, key }, null, 2) + "\n");
if (!ok) process.exit(1);
