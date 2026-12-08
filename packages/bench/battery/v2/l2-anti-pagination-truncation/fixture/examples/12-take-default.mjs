// generic helper everyone copies. Returns "the records". One page of them.
// ANTI-PATTERN: the name lies — it is not all records, it is the default page.
import { listPage } from "../mock-source.mjs";

export function take() {
  return listPage().records;
}
