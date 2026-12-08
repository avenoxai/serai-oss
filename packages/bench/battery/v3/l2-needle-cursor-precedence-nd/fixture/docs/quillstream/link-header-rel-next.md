# Link header rel=next

Some quillstream responses include an RFC 5988 `Link: <...>; rel="next"` header whose URL already embeds the correct continuation query parameter. Following that URL verbatim is the safest way to page — but if you are constructing the query manually you must know the wire param name yourself.
