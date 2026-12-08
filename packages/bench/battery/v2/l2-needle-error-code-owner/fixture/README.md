# Error registry

The `registry/` tree is the project's historical error-code catalog. Each error
code has accumulated several entries over time as ownership moved between
modules, deprecated paths were retired, and log sightings were filed.

Codes are documented under `registry/codes/`. Several codes have MULTIPLE
entries that disagree about the owning module because ownership was reassigned
across releases. The authoritative ("current") owner is whichever entry is
marked as the final mapping; sightings, deprecated paths, and historical
definitions are NOT the current owner.

Read carefully: picking the first module a code is associated with, or the most
frequently mentioned one, will often give the STALE owner.
