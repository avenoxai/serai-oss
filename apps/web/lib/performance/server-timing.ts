export type ServerTimingMetric = {
  name: string;
  durationMs?: number;
  description?: string;
};

const NAME_RE = /^[A-Za-z0-9_.-]+$/;

function normalizeName(name: string): string {
  const trimmed = name.trim();
  if (NAME_RE.test(trimmed)) return trimmed;
  return trimmed.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "") || "metric";
}

function formatDuration(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "0";
  return value.toFixed(2).replace(/\.?0+$/, "");
}

function formatDescription(value: string): string {
  return `"${value.replace(/["\\]/g, "_")}"`;
}

export function formatServerTiming(metrics: ServerTimingMetric[]): string {
  return metrics
    .filter((metric) => metric.name.trim())
    .map((metric) => {
      const parts = [normalizeName(metric.name)];
      if (metric.durationMs !== undefined) parts.push(`dur=${formatDuration(metric.durationMs)}`);
      if (metric.description) parts.push(`desc=${formatDescription(metric.description)}`);
      return parts.join(";");
    })
    .join(", ");
}

export async function timeAsync<T>(name: string, fn: () => Promise<T>): Promise<{ value: T; durationMs: number; metric: ServerTimingMetric }> {
  const startedAt = performance.now();
  try {
    const value = await fn();
    const durationMs = performance.now() - startedAt;
    return { value, durationMs, metric: { name, durationMs } };
  } catch (error) {
    const durationMs = performance.now() - startedAt;
    Object.defineProperty(error as object, "serverTimingMetric", {
      configurable: true,
      enumerable: false,
      value: { name, durationMs } satisfies ServerTimingMetric
    });
    throw error;
  }
}

export function attachServerTiming<T extends Response>(response: T, metrics: ServerTimingMetric[]): T {
  const header = formatServerTiming(metrics);
  if (!header) return response;
  const existing = response.headers.get("Server-Timing");
  response.headers.set("Server-Timing", existing ? `${existing}, ${header}` : header);
  return response;
}

export async function withServerTiming<T extends Response>(name: string, fn: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  const response = await fn();
  return attachServerTiming(response, [{ name, durationMs: performance.now() - startedAt }]);
}
