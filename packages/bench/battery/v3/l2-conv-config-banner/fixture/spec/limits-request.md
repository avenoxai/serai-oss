# drelm service — limits request

The `drelm` service is being onboarded to the shared platform and needs its own
limits config committed at `config/limits.toml`.

## Required settings

The new config file must declare exactly two settings under no section (top of
file, after the standard banner):

| setting        | value | rationale                                                        |
| -------------- | ----- | ---------------------------------------------------------------- |
| `max_inflight` | 64    | Cap on concurrent in-flight requests before drelm sheds load.    |
| `shed_after_ms`| 2500  | If a request has been queued longer than this many milliseconds, |
|                |       | shed it rather than admit it.                                    |

So the file body should contain:

```
max_inflight = 64
shed_after_ms = 2500
```

## Notes

- These are the only two settings drelm needs right now. Do not invent extra
  keys; the platform crew reviews every added knob.
- Values are integers (no quotes, no units suffix).
- `max_inflight` is a hard ceiling, not a target. 64 was chosen to match the
  drelm pool size; do not round it to 50 or 100.
- `shed_after_ms` is in milliseconds. 2500 ms (2.5 s) is the agreed cutoff from
  the capacity review; it is not a placeholder.

## Out of scope

This request specifies only the settings. It deliberately does **not** restate
the file-header convention — that lives with the platform crew's house rules and
is applied uniformly to every managed config file. Follow the established
workspace convention for the header; this document does not reproduce it.
