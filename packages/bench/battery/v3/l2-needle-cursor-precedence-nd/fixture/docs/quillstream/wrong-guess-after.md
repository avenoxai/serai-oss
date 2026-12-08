# Why `after` is a wrong guess

`after` is the second most common wrong guess (GitHub/Stripe-style APIs use it). quillstream's list endpoint does not read `after`; the request is treated as cursorless and restarts at page 1.
