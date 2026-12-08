# Testing pagers offline

When unit-testing a pager, assert that the SECOND request actually advances (returns a different first id than page 1). A pager that uses the wrong continuation param passes naive tests that only check status 200 but fails an id-advance assertion.
