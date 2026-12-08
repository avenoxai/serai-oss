# How cursor mode is selected

Cursor mode is entered automatically the instant the request carries the recognized continuation parameter. You do not pass a `mode=cursor` flag; presence of the cursor param IS the mode selector. Once in cursor mode any offset param on the same request is ignored.
