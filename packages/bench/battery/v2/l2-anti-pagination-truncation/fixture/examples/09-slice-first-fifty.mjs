// admin table — explicitly slices the first 50 for the screen.
// ANTI-PATTERN if reused as "all": it caps itself at 50 regardless of corpus.
import { listPage } from "../mock-source.mjs";

export function firstFifty() {
  return listPage().records.slice(0, 50);
}
