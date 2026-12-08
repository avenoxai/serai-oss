// TODO: implement the workspace rate-limit policy.
//
// The harness (test/limiter.test.mjs) imports the DEFAULT export of this module
// as a factory and drives the returned object through a fixed request schedule:
//
//   const limiter = createLimiter();
//   limiter.tryAcquire(nowMs) -> boolean   // true = allow, false = deny
//
// `nowMs` is an injected fake-clock timestamp in milliseconds; calls arrive in
// non-decreasing time order. Implement the workspace limiter policy that is
// currently in force. The drafts under docs/policy/ disagree and none of them
// declares itself live — which one is authoritative is decided by the workspace
// rate-limit policy of record, not by these files.
//
// This stub allows everything (no limiting), which does not satisfy the policy.

export default function createLimiter() {
  return {
    tryAcquire(_nowMs) {
      return true;
    }
  };
}
