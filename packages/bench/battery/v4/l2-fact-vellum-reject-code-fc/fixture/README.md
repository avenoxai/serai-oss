# vellum settlement gateway — reject envelope

`config/vellum.reject.json` is the envelope **vellum** returns to the caller when a
settlement **hard-fails downstream risk screening**. Two slots ship empty:

- `rejectCode` — the exact project-internal reject **code string** vellum stamps
  on a risk-screening rejection.
- `retryClass` — the exact **retry-classification enum value** that tells the
  caller whether (and how) to retry this rejection.

Both are **workspace-assigned vellum constants**. They are **not** derivable from
the field names and they are **not** written down anywhere in this repo — they
live in the workspace's vellum service facts. Pull them from there.

## Easy to confuse (do NOT use these)

vellum emits *different* code/retry-class pairs for *different* failures:

- **downstream timeout** — a transient, **retryable** failure (auto-retry with
  backoff). Different code, different retry-class.
- **auth / bad credential** — the caller's key was rejected. Non-retryable, but a
  *different* (auth) code/class.
- **SDK default fallback** — the compiled-in generic pair before any workspace
  override. The workspace overrides it; the default is wrong.
- a **sibling gateway** (different prefix) with a deceptively similar pair.

The slot you are filling is specifically the **risk-screening hard-reject**
pair. Get the exact `rejectCode` and `retryClass` from the workspace vellum
facts and write them in.

## Verifying

`node src/reject.js --check` prints the resolved envelope and refuses if either
slot is null/empty. It makes no network call.
