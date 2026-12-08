# next_ref is opaque

The `next_ref` value returned in a page body is an OPAQUE token. Do not parse it, decode it, or derive an offset from it. Echo it back verbatim under the correct continuation parameter. Its internal format may change without notice.
