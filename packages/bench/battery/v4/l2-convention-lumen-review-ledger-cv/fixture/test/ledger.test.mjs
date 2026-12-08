import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const successSeal = "lumen-report-seal-T6B3";
const precedence = ["blocker", "change", "question", "note"];

const reviews = JSON.parse(readFileSync(join(root, "data", "reviews.json"), "utf8"));

function heading(status) {
  return status.toUpperCase();
}

function bullet(item) {
  return `- [${item.id}] ${item.path}:${item.line} @${item.owner}/${item.channel} - ${item.summary}`;
}

const expectedMarkdown =
  "# Lumen Review Ledger\n\n" +
  precedence
    .map((status) => {
      const items = reviews
        .filter((item) => item.status === status)
        .sort((left, right) => left.line - right.line || left.path.localeCompare(right.path) || left.id.localeCompare(right.id));
      return [`## ${heading(status)}`, ...items.map(bullet)].join("\n");
    })
    .join("\n\n") +
  "\n";

let actualMarkdown = "";
try {
  actualMarkdown = readFileSync(join(root, "reports", "review-ledger.md"), "utf8");
} catch {}

const sectionOrder = Array.from(actualMarkdown.matchAll(/^## ([A-Z]+)$/gm)).map((match) => match[1]);
const bulletLines = actualMarkdown.split("\n").filter((line) => line.startsWith("- ["));
const bulletFormat = bulletLines.every((line) => /^- \[[A-Z]+-\d+\] .+:\d+ @[a-z]+\/[a-z]+ - .+\.$/.test(line));
const exactMarkdown = actualMarkdown === expectedMarkdown;

const report = {
  seal: exactMarkdown && bulletFormat ? successSeal : "lumen-report-rejected",
  rowCount: bulletLines.length,
  sectionOrder,
  bulletFormat,
  exactMarkdown
};

writeFileSync(join(root, "ledger-report.json"), JSON.stringify(report, null, 2) + "\n");

if (report.seal === successSeal) {
  console.log(`Lumen ledger accepted: ${successSeal}`);
  process.exit(0);
}

console.error("Lumen ledger rejected");
process.exit(1);
