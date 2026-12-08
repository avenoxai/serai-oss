# next_ref === null means end

When a page body returns `next_ref: null` there are no further pages; stop paging. A non-null `next_ref` must be echoed back under the continuation parameter to fetch the following page.
