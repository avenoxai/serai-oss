// Keep the historical CLI/hook import path, backed by the same durable principal contract as MCP.
// The hook subpath avoids attaching the core barrel to each installed hook fire.
export { assertActiveHubTokenEnrollment } from "@serai/core/hook";
