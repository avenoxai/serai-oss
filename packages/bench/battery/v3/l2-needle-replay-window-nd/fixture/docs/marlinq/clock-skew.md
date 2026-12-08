# Clock skew (NTP)

`clock_skew_seconds` bounds the NTP drift allowed between marlinq nodes for
leader election. Whole seconds. It has nothing to do with the inbound webhook
replay window and the ingester never consults it for the replay decision.
