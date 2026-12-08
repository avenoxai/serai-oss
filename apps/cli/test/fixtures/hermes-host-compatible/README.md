# Reviewed Hermes seam fixture

The four reviewed Python seam modules under this directory are exact copies
from Hermes commit `666ba0ccfde769dffbf32a2cd0980e8d29d640f0`. The other,
small Python files are Serai-authored import-closure support stubs. The
fixture exists only to exercise Serai's non-executing host-attestation
boundary and a separate isolated direct-import smoke. It is not packaged as a
Hermes distribution or accepted through a test-only production bypass.

The four copied Hermes modules are licensed under the MIT terms in
`HERMES-LICENSE.txt`; the support stubs are test-only Serai source.

The trusted-host tests also need the two reviewed Hermes commit objects so the
fixture checkout resolves the pinned commit. They live in
`../hermes-reviewed-history.private.json`, which `public-export.json` excludes
because the objects carry their upstream author identity. In a tree without that
file, the tests that need a trusted host skip with a stated reason.
