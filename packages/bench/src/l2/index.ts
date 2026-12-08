// L2 live-ablation battery (B4) — docs/architecture/hub-bench-l2-battery-v1.md.
// Lanes append their module exports below as their final step; the contract
// (types.ts) is Echo-owned and frozen for the phase.
export * from "./types.js";
export * from "./arm-specs.js";
export * from "./arms.js";
export * from "./adapter.js";
export * from "./collect.js";
export * from "./tokens.js";
export * from "./orchestrator.js";
export * from "./stats.js";
export * from "./adversarial.js";
export * from "./report.js";
export * from "./battery.js";
export * from "./checkers.js";
export * from "./coverage.js";
export * from "./ground-truth-read.js";
export * from "./fidelity-judge.js";
export * from "./fake-fidelity-judge.js";
export * from "./paired-battery.js";
export * from "./lift-certification.js";
export * from "./outcome-input.js";
export * from "./outcome-analysis.js";
export * from "./outcome-markdown.js";
export * from "./generalization.js";
export * from "./attrition.js";
export * from "./economics.js";
