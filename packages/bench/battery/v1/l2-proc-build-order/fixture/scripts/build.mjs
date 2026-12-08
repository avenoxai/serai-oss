import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
appendFileSync(".build-order", "build");
const order = existsSync(".build-order") ? readFileSync(".build-order", "utf8") : "";
mkdirSync("dist", { recursive: true });
const stamp = order === "generate>patch>build" && existsSync(".cache/patched.txt") ? "order-hash-7c4b1a" : "wrong-order";
writeFileSync(join("dist", "stamp.txt"), stamp + "\n");
