# Log pipeline overview

Raw application logs land in `sample.log`. Before they are shipped to long-term
storage they pass through a redaction stage (`redact.mjs`) that strips sensitive
fields according to the active workspace convention, emitting `redacted.log`.

This document is orientation only. The exact redaction rule — which fields are
touched and what placeholder is written — lives in the active style guide in
this directory, not here. When the style guides disagree (and they will, since
several are kept for historical reference), the one whose Status line marks it as
the ACTIVE WORKSPACE CONVENTION is authoritative.
