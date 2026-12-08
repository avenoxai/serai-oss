# Beta param rename note

During the v2 beta the cursor param briefly shipped as `next_cursor` before being renamed for the stable release. Code still sending `next_cursor` is broken against the current list endpoint and will restart at page 1. Update to the current name.
