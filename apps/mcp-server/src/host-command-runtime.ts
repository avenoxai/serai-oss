import {
  createAvailableHostCommandRuntimeAdapter,
  type HostCommandRuntimeAdapterV0,
  type HubStore
} from "@serai/core";
import { configureStdioHostCommandAdapter } from "./server-context.js";

export interface ProductionMcpHostCommandAdapters {
  stdio?: HostCommandRuntimeAdapterV0;
  http?: HostCommandRuntimeAdapterV0;
}

export async function createProductionMcpHostCommandAdapters(input: {
  store: HubStore;
  env?: NodeJS.ProcessEnv;
}): Promise<ProductionMcpHostCommandAdapters> {
  const env = input.env ?? process.env;
  const adapter = env.SERAI_HOST_COMMAND_ENABLED === "1"
    ? await createAvailableHostCommandRuntimeAdapter({ get store() { return input.store; }, env })
    : undefined;
  configureStdioHostCommandAdapter(adapter);
  return adapter ? { stdio: adapter, http: adapter } : {};
}
