export function tenantJitterMs(job) {
  const key = `${job.tenant}:${job.id}`;
  let total = 0;
  for (const char of key) total += char.charCodeAt(0);
  return (total % 73) - 36;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function buildRetryPlan(policy, jobs) {
  return jobs.map((job) => {
    const rawDelayMs = job.baseMs * (2 ** job.attempt);
    const jitterMs = tenantJitterMs(job);
    const cappedFirst = clamp(rawDelayMs, policy.minMs, policy.maxMs);

    return {
      id: job.id,
      delayMs: cappedFirst + jitterMs
    };
  });
}
