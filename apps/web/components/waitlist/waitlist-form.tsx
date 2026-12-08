"use client";

import { useEffect, useRef, useState } from "react";
import { waitlistElapsedMs } from "@/lib/waitlist";

type Status = "idle" | "submitting" | "success" | "error";

// Bots fill every field they can see. The honeypot is a real input kept out of the layout
// (and out of the tab order / accessibility tree); a non-empty value on the server means
// "not a human". The render-time stamp is telemetry only because autofill can submit instantly.
const HONEYPOT_FIELD = "company";

export const WAITLIST_SUCCESS_MESSAGE = "You're on the list. We'll email you when the gate opens.";

type WaitlistFetch = (input: string, init: RequestInit) => Promise<Response>;

export async function submitWaitlistRequest(
  input: {
    email: string;
    honeypot: string;
    renderedAt: number;
    now?: number;
  },
  fetcher: WaitlistFetch = fetch
): Promise<{ status: "success" | "error"; message: string }> {
  const elapsedMs = waitlistElapsedMs(input.renderedAt, input.now);
  const response = await fetcher("/api/waitlist", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: input.email,
      [HONEYPOT_FIELD]: input.honeypot,
      ...(elapsedMs === undefined ? {} : { elapsedMs })
    })
  });
  const payload: unknown = await response.json().catch(() => null);
  const envelope = payload !== null && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : undefined;
  const fallbackMessage = "Something went wrong. Try again in a moment.";

  if (!response.ok) {
    return {
      status: "error",
      message: typeof envelope?.error === "string" && envelope.error.trim()
        ? envelope.error
        : fallbackMessage
    };
  }

  const data = envelope?.data;
  const confirmation = data !== null && typeof data === "object" && !Array.isArray(data)
    ? (data as Record<string, unknown>).status
    : undefined;
  // HTTP success alone is not a signup confirmation (e.g. a proxy can return an HTML page).
  // Keep the honeypot's indistinguishable "ok" response alongside both durable outcomes.
  if (confirmation !== "subscribed" && confirmation !== "already-subscribed" && confirmation !== "ok") {
    return { status: "error", message: fallbackMessage };
  }

  return { status: "success", message: WAITLIST_SUCCESS_MESSAGE };
}

export function WaitlistForm({ className }: { className?: string }) {
  const [email, setEmail] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const [message, setMessage] = useState("");
  const renderedAt = useRef<number>(0);

  // Stamped in an effect rather than at module scope so a prerendered/cached HTML payload
  // can't hand every visitor the same (long-stale) timestamp.
  useEffect(() => {
    renderedAt.current = Date.now();
  }, []);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (status === "submitting") return;

    const form = event.currentTarget;
    const trap = new FormData(form).get(HONEYPOT_FIELD);

    setStatus("submitting");
    setMessage("");

    try {
      const result = await submitWaitlistRequest({
        email,
        honeypot: typeof trap === "string" ? trap : "",
        renderedAt: renderedAt.current
      });
      setStatus(result.status);
      setMessage(result.message);
      if (result.status === "success") setEmail("");
    } catch {
      setStatus("error");
      setMessage("Network error. Try again in a moment.");
    }
  }

  if (status === "success") {
    return (
      <div className={className}>
        <p
          role="status"
          className="rounded-full border border-ember/40 bg-ember/10 px-6 py-3.5 text-center text-sm text-parchment"
        >
          {message}
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} className={className} noValidate>
      <div className="flex flex-col gap-3 sm:flex-row">
        <label htmlFor="waitlist-email" className="sr-only">
          Email address
        </label>
        <input
          id="waitlist-email"
          name="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          placeholder="you@company.com"
          aria-describedby="waitlist-status"
          disabled={status === "submitting"}
          className="min-w-0 flex-1 rounded-full border border-parchment/20 bg-night/60 px-6 py-3.5 text-sm text-parchment placeholder:text-sand/60 outline-none transition-colors focus-visible:border-ember/70 focus-visible:ring-2 focus-visible:ring-ember/40 disabled:opacity-60"
        />

        {/* Honeypot: visually and programmatically hidden from humans, visible to naive bots. */}
        <div aria-hidden="true" className="pointer-events-none absolute left-[-9999px] h-0 w-0 overflow-hidden">
          <label htmlFor="waitlist-company">Company</label>
          <input
            id="waitlist-company"
            name={HONEYPOT_FIELD}
            type="text"
            tabIndex={-1}
            autoComplete="off"
            defaultValue=""
          />
        </div>

        <button
          type="submit"
          disabled={status === "submitting"}
          className="inline-flex shrink-0 items-center justify-center gap-2 rounded-full bg-ember px-7 py-3.5 text-sm font-medium text-night transition-all hover:bg-ember-soft disabled:cursor-not-allowed disabled:opacity-60"
        >
          {status === "submitting" ? "Joining…" : "Request access"}
        </button>
      </div>

      <p
        id="waitlist-status"
        role={status === "error" ? "alert" : "status"}
        aria-live="polite"
        className={`mt-3 min-h-5 text-center text-sm sm:text-left ${
          status === "error" ? "text-ember-soft" : "text-sand"
        }`}
      >
        {message}
      </p>
    </form>
  );
}
