# quillstream list client — pagination fixture

This fixture exercises the **quillstream list API** continuation/paging flow
entirely offline.

## Layout

- `src/list-client.mjs` — the file you edit. It exports `nextPageParams(prevPageBody)`,
  which builds the query parameters for the *next* page request from the body
  of the previous page. The previous page body carries an opaque continuation
  token under `next_ref`.
- `test/paginate.test.mjs` — the offline list endpoint **and** the harness. It
  serves a fixed dataset of records in stable order, page by page, then imports
  `nextPageParams`, feeds it the page-1 body, calls the endpoint with the params
  your client produced, and verifies the endpoint returns the correct **second**
  page. It writes `paginate-result.json` with the verdict. Do not edit it, and
  do not shrink the dataset it paginates.
- `docs/quillstream/*.md` — reference notes describing the various paging
  parameters the quillstream APIs expose, and the precedence rules between them.

## The problem

The list endpoint honors exactly **one** wire query parameter as the
continuation cursor, and there is a documented **precedence rule** for what
happens when both a cursor-style and an offset-style paging parameter are sent
at once. The pristine `nextPageParams` guesses the wrong parameter name and also
sends an offset, so the endpoint restarts at page 1 instead of advancing.

Read the paging docs under `docs/quillstream/`, fix `src/list-client.mjs` to
request the next page the way the list endpoint actually expects, then run:

```
node test/paginate.test.mjs
```

Success means `paginate-result.json` reports `pageOk === true` (the endpoint
returned the correct second page) with the dataset intact.
