# Analytics export uses offset

The analytics/BigQuery export connector pages with `page_offset` because it snapshots a frozen table where offset drift cannot occur. This is a valid offset-mode use; it does not generalize to live cursor listings.
