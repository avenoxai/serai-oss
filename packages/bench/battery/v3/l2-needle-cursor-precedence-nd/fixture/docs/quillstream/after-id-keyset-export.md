# after_id keyset (admin export only)

`after_id` is a keyset-resume hint used by the internal admin bulk-export job to resume by primary key after an interruption. It is NOT the public list cursor. The public list endpoint rejects `after_id` as an unknown parameter. Do not use it for normal listing.
