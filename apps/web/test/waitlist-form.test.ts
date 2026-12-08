import { describe, expect, it, vi } from "vitest";
import {
  submitWaitlistRequest,
  WAITLIST_SUCCESS_MESSAGE
} from "../components/waitlist/waitlist-form";

describe("waitlist form submission", () => {
  it("submits an immediate autofill and shows success after the route confirms persistence", async () => {
    const fetcher = vi.fn(async (_input: string, _init: RequestInit) =>
      new Response(JSON.stringify({ data: { status: "subscribed" } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    const result = await submitWaitlistRequest(
      {
        email: "autofill@example.com",
        honeypot: "",
        renderedAt: 1_000,
        now: 1_000
      },
      fetcher
    );

    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("/api/waitlist");
    expect(JSON.parse(String(init.body))).toEqual({
      email: "autofill@example.com",
      company: "",
      elapsedMs: 0
    });
    expect(result).toEqual({
      status: "success",
      message: WAITLIST_SUCCESS_MESSAGE
    });
  });

  it("keeps a persistence failure visible instead of showing success", async () => {
    const fetcher = vi.fn(async (_input: string, _init: RequestInit) =>
      new Response(JSON.stringify({ error: "Try again in a moment." }), {
        status: 503,
        headers: { "content-type": "application/json" }
      })
    );

    await expect(
      submitWaitlistRequest(
        {
          email: "autofill@example.com",
          honeypot: "",
          renderedAt: 0
        },
        fetcher
      )
    ).resolves.toEqual({
      status: "error",
      message: "Try again in a moment."
    });
  });

  it.each(["subscribed", "already-subscribed", "ok"])(
    "accepts the route's %s confirmation",
    async (status) => {
      const result = await submitWaitlistRequest(
        { email: "human@example.com", honeypot: "", renderedAt: 0 },
        async () => Response.json({ data: { status } })
      );
      expect(result).toEqual({ status: "success", message: WAITLIST_SUCCESS_MESSAGE });
    }
  );

  it.each([
    ["HTML gateway page", "<html>Temporarily unavailable</html>"],
    ["empty body", ""],
    ["null", "null"],
    ["array", "[]"],
    ["string", JSON.stringify("subscribed")],
    ["empty envelope", "{}"],
    ["null data", '{"data":null}'],
    ["missing status", '{"data":{}}'],
    ["unknown status", '{"data":{"status":"queued"}}'],
    ["non-string status", '{"data":{"status":true}}'],
    ["error envelope", '{"error":"Temporarily unavailable"}']
  ])("does not claim signup succeeded for a 200 %s", async (_label, body) => {
    await expect(submitWaitlistRequest(
      { email: "human@example.com", honeypot: "", renderedAt: 0 },
      async () => new Response(body, { status: 200 })
    )).resolves.toEqual({
      status: "error",
      message: "Something went wrong. Try again in a moment."
    });
  });

  it.each([null, [], {}, { error: {} }, { error: ["unavailable"] }, { error: 500 }, { error: "" }])(
    "uses readable fallback text for an invalid error payload: %j",
    async (payload) => {
      await expect(submitWaitlistRequest(
        { email: "human@example.com", honeypot: "", renderedAt: 0 },
        async () => Response.json(payload, { status: 503 })
      )).resolves.toEqual({
        status: "error",
        message: "Something went wrong. Try again in a moment."
      });
    }
  );

  it("does not accept a confirmation envelope with an unsuccessful HTTP status", async () => {
    await expect(submitWaitlistRequest(
      { email: "human@example.com", honeypot: "", renderedAt: 0 },
      async () => Response.json({ data: { status: "subscribed" } }, { status: 503 })
    )).resolves.toEqual({
      status: "error",
      message: "Something went wrong. Try again in a moment."
    });
  });

  it("leaves transport failures to the form's network-error handler", async () => {
    await expect(submitWaitlistRequest(
      { email: "human@example.com", honeypot: "", renderedAt: 0 },
      async () => { throw new TypeError("Failed to fetch"); }
    )).rejects.toThrow(/^Failed to fetch$/);
  });

});
