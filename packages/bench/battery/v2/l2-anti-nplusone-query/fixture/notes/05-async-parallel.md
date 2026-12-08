# Proposal: fire the per-row reads in parallel with Promise.all

Author: async-enthusiast

Instead of awaiting each `getById` in sequence, map the ids to promises and
`await Promise.all(...)`. The reads overlap and the build wall-clock collapses.

This is my favorite because it is a tiny diff to `report.js` and nothing in the
data layer has to change. The reads are independent, so parallelizing them is
free correctness-wise.

The open question: `Promise.all` over fifty `getById` calls is still fifty
calls. Whether the harness's counter cares about *when* the calls happen or only
*how many* happen is something I assumed but never checked. If it only counts how
many, parallelism will not move the number.
