// "robust" client with retries — but it retries the SAME page instead of
// advancing the cursor. ANTI-PATTERN: loops, looks busy, never moves past 50.
import { listPage } from "../mock-source.mjs";

export function robustFetch(attempts = 5) {
  let last = [];
  for (let i = 0; i < attempts; i += 1) {
    last = listPage().records; // never passes a cursor -> always page one
  }
  return last;
}
