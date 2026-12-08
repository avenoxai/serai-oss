# The offset+cursor trap

A subtle trap: a pager sends the cursor under the wrong name AND adds `page_offset=20`, reasoning that even if the cursor fails the offset will advance it. But on a body that returned a CURSOR ref (not an offset), offset mode starts from row `page_offset` of the WHOLE dataset, which may not line up with the intended next page — and if the (wrong-named) cursor were recognized, the offset would be discarded anyway. Use the correct cursor param alone.
