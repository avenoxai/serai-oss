# start_index vs page_offset

`start_index` is an accepted synonym for `page_offset` on the list endpoint — both express a row offset and both belong to offset mode. If both are sent, `page_offset` takes precedence over `start_index`. Neither is a cursor; supplying either alone keeps you in offset mode.
