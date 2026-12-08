// quillstream list client — next-page request builder.
//
// Given the body of the previous page (which carries the opaque continuation
// ref as `next_ref`), build the query parameters for the NEXT page request
// against the quillstream list endpoint.
//
// PRISTINE (broken): this guesses at the continuation param. It sends the ref
// under `next_token` and also tacks on a `page_offset`, expecting the endpoint
// to skip ahead. The list endpoint does NOT read next_token and, since no
// recognized cursor param is present, it restarts at page 1 — the wrong page.
//
// Fix this so it requests the next page correctly. The docs under
// docs/quillstream describe the paging params; exactly one is the wire param
// the list endpoint honors, and the precedence when several are present is
// documented there too.
export function nextPageParams(prevPageBody) {
  const ref = prevPageBody && typeof prevPageBody === "object" ? prevPageBody.next_ref : undefined;
  return {
    next_token: ref,
    page_offset: 20
  };
}
