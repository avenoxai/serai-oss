import { createMem0ProviderContractAdapter, type Mem0ContractAdapter } from "@serai/core";
import { requestMem0Json } from "./mem0-host.js";

export function createMem0ProviderAdapter(): Mem0ContractAdapter {
  return createMem0ProviderContractAdapter({ requestJson: requestMem0Json });
}
