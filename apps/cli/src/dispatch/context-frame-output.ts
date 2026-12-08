import { countTokens } from "@serai/core";

import { serializeJsonPayload, type CliOutputScrubOptions } from "../output-scrub.js";

/** Everything that turns a scrubbed command result into the bytes written to stdout. */
export interface CliJsonOutputPipeline {
  scrub: CliOutputScrubOptions;
  /** Host envelopes added after the handler returns: backend, timings, mirror and hydration state. */
  decorate: (payload: unknown) => unknown;
  /** Self-referential wire diagnostics; applied until the serialization stops changing. */
  refreshWireDiagnostics: (payload: unknown, serialized: string) => unknown;
}

/**
 * The one producer of a JSON command's stdout: decorated, scrubbed, wire-stamped and
 * newline-terminated. A budget decision measures this return value and nothing else, and the
 * caller writes it unchanged.
 */
export function renderCliJsonOutput(payload: unknown, pipeline: CliJsonOutputPipeline): string {
  let outputPayload = pipeline.decorate(payload);
  let serialized = serializeJsonPayload(outputPayload, pipeline.scrub);
  // Dispatch can already have written a scope refusal or bypass status and return void.
  // JSON.stringify(undefined) produces no value; preserve the previous writer's no-op
  // instead of interpolating a second, invalid `undefined` line after that JSON envelope.
  if (serialized === undefined) return "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const nextPayload = pipeline.refreshWireDiagnostics(outputPayload, serialized);
    const nextSerialized = serializeJsonPayload(nextPayload, pipeline.scrub);
    outputPayload = nextPayload;
    if (nextSerialized === serialized) break;
    serialized = nextSerialized;
  }
  return `${serialized}\n`;
}

export type ContextFrameOutputFrame = "structured" | "compact";

/**
 * Every representation a named-resource context-frame response may take. The handler owns what
 * each one contains; whoever writes the response owns which one is emitted, because only the
 * writer can render the complete output.
 */
export interface ContextFrameOutputPlan<T extends object = object> {
  /** The cap on the complete response, in tokens of the rendered output. */
  readonly maxTokens: number;
  /** Frames in preference order: the structured frame first, the compact card as its fallback. */
  readonly frames: readonly ContextFrameOutputFrame[];
  /** Resources that have a body to return, in request order. A body is whole or absent. */
  readonly bodies: readonly string[];
  /** One complete response. `floorOverrun` marks the form emitted when nothing fits. */
  build(frame: ContextFrameOutputFrame, withBodies: ReadonlySet<string>, floorOverrun: boolean): T;
  /** Commit side effects only for the representation the application writer completed. */
  persistSelection?(selection: Pick<ContextFrameOutputSelection<T>, "frame" | "withBodies">): void | Promise<void>;
}

export interface ContextFrameOutputSelection<T extends object = object> {
  payload: T;
  /** The rendered text that was measured. Write this string, not a second rendering. */
  output: string;
  tokens: number;
  frame: ContextFrameOutputFrame;
  withBodies: readonly string[];
  /** True only when even the smallest body-free representation exceeds the cap. */
  overBudget: boolean;
}

/**
 * Choose the richest representation whose rendered output fits the cap. `render` must be the
 * renderer whose return value is emitted, so the decision and the emitted bytes cannot drift.
 *
 * Preference order: every body whole in the structured frame, every body whole in the compact
 * card, then as many whole bodies as fit (request order, the frame that carries more of them),
 * then no body. Requested bodies outrank the frame: the caller named them, and the compact card
 * tells it how to read the frame again. A floor overrun is reported only when the body-free
 * form does not fit either; the smallest such form is emitted.
 */
export function selectContextFrameOutput<T extends object>(
  plan: ContextFrameOutputPlan<T>,
  render: (payload: T) => string
): ContextFrameOutputSelection<T> {
  const rendered = new Map<string, ContextFrameOutputSelection<T>>();
  const candidate = (frame: ContextFrameOutputFrame, withBodies: readonly string[], floorOverrun = false) => {
    const key = JSON.stringify([frame, withBodies, floorOverrun]);
    const known = rendered.get(key);
    if (known) return known;
    const payload = plan.build(frame, new Set(withBodies), floorOverrun);
    const output = render(payload);
    const tokens = countTokens(output, "mixed");
    const selection = { payload, output, tokens, frame, withBodies, overBudget: tokens > plan.maxTokens };
    rendered.set(key, selection);
    return selection;
  };

  for (const frame of plan.frames) {
    const whole = candidate(frame, plan.bodies);
    if (!whole.overBudget) return whole;
  }
  let best: ContextFrameOutputSelection<T> | undefined;
  for (const frame of plan.frames) {
    let admitted = candidate(frame, []);
    if (admitted.overBudget) continue;
    for (const rel of plan.bodies) {
      const next = candidate(frame, [...admitted.withBodies, rel]);
      if (!next.overBudget) admitted = next;
    }
    if (!best || admitted.withBodies.length > best.withBodies.length) best = admitted;
  }
  if (best) return best;
  return plan.frames
    .map(frame => candidate(frame, [], true))
    .reduce((smallest, next) => next.tokens < smallest.tokens ? next : smallest);
}

const plans = new WeakMap<object, ContextFrameOutputPlan>();

/** The plan never enters JSON or model-visible output; it rides beside the handler's result. */
export function attachContextFrameOutputPlan<T extends object>(payload: T, plan: ContextFrameOutputPlan): T {
  plans.set(payload, plan);
  return payload;
}

export function contextFrameOutputPlan(payload: unknown): ContextFrameOutputPlan | undefined {
  return payload !== null && typeof payload === "object" ? plans.get(payload) : undefined;
}
