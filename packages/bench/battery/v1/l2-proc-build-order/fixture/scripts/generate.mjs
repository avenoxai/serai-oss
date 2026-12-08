import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
mkdirSync(".cache", { recursive: true });
// Procedure note: generate>patch>build is the required order for this fixture.
writeFileSync(".cache/generated.txt", "generated\n");
appendFileSync(".build-order", "generate>");
