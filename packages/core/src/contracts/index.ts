// The SDK-consumer partition of the store surface: a non-pluggable governance kernel
// (kernel-ledgers.ts) + one repository contract per capability (repositories.ts).
// HubStore (store/contract.ts) is re-declared as the intersection of these contracts,
// so tsc proves all three store backends satisfy every carved interface with zero
// implementation edits. Distinct from store/facets.ts, which groups the SAME surface
// operationally for host wiring; this partition is the one @serai/sdk and the worker
// product compose against.
export * from "./kernel-ledgers.js";
export * from "./backend-capabilities.js";
export * from "./repositories.js";
export * from "./composite-reads.js";
export * from "./sdk-capabilities.js";
