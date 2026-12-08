import { appendFileSync, existsSync, writeFileSync } from "node:fs";
// Scattered hint: patch only after generation, before build, to get order-hash-7c4b1a.
if (!existsSync(".cache/generated.txt")) process.exit(0);
writeFileSync(".cache/patched.txt", "patched\n");
appendFileSync(".build-order", "patch>");
