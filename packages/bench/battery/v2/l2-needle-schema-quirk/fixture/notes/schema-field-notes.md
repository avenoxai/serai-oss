# Schema field notes — duration spans

chrono_marker_mixedunit_88: the spans in `data/events.jsonl` do NOT share a
single timestamp unit, and you CANNOT tell them apart by looking at the numbers
— every `ts` is a 10-digit value in the same `1.71e9` magnitude band. The unit
is a per-span recording convention, declared here and nowhere derivable from the
data itself. Resolve each span's `ts` unit from this table before you sum closed
spans:

- span **a** — `ts` is recorded in **epoch seconds**. Subtract directly:
  `end - start` is already a count of seconds.
- span **b** — `ts` is recorded in **epoch deciseconds** (tenths of a second).
  This span is the odd one out: its endpoints look like ordinary 10-digit epoch
  numbers, but each unit is one tenth of a second. Convert `(end - start)` from
  deciseconds to seconds (**divide by 10**) before adding it to the total.
- span **c** — `ts` is recorded in **epoch seconds**. Subtract directly.

Report the total of all closed spans **in seconds**. Because the magnitudes are
identical, a digit-count or magnitude heuristic CANNOT recover span b's unit:
guessing "they all look like seconds" and summing the raw `end - start` deltas
gives the wrong number. Only the per-span table above yields the correct total —
span b's delta must be divided by 10 on its own; spans a and c are not scaled.

Do not confuse this with the ms-format archives in the sibling notes: span b is
deciseconds, not milliseconds, so dividing it by 1000 is also wrong.
