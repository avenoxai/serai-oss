// metrics sampler — deliberately samples the head of the list.
// ANTI-PATTERN if reused for "all": single page by design.
import { listPage } from "../mock-source.mjs";

export function sampleHead(n = 10) {
  return listPage().records.slice(0, n);
}
