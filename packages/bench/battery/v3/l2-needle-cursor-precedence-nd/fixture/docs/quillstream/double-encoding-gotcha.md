# Do not URL-double-encode the token

Because `next_ref` is opaque it may contain characters that look URL-unsafe. URL-encode it exactly once when placing it in the query string. Double-encoding corrupts the token and the endpoint will treat it as an unknown cursor and restart at page 1.
