import { describe, expect, it, vi } from "vitest";
import { startIncomingVideo } from "../components/landing/seamless-video";

type Deferred = {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
};

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function video(play: () => Promise<void>, currentTime = 7) {
  return { currentTime, play: vi.fn(play) };
}

describe("seamless hero video handoff", () => {
  it("does not report the incoming layer ready until play actually resolves", async () => {
    const gate = deferred();
    const incoming = video(() => gate.promise, 4);
    const outgoing = video(async () => undefined, 7);
    let settled = false;

    const handoff = startIncomingVideo(incoming, outgoing).then((ready) => {
      settled = true;
      return ready;
    });
    await Promise.resolve();

    expect(incoming.currentTime).toBe(0);
    expect(settled).toBe(false);
    gate.resolve();
    await expect(handoff).resolves.toBe(true);
    expect(outgoing.play).not.toHaveBeenCalled();
  });

  it("keeps the outgoing layer alive when the incoming play is rejected", async () => {
    const incoming = video(async () => {
      throw new Error("media decode failed");
    });
    const outgoing = video(async () => undefined, 7);

    await expect(startIncomingVideo(incoming, outgoing)).resolves.toBe(false);

    expect(outgoing.currentTime).toBe(0);
    expect(outgoing.play).toHaveBeenCalledOnce();
  });

  it("does not restart detached media after the component has been disposed", async () => {
    const incoming = video(async () => {
      throw new Error("component unmounted");
    });
    const outgoing = video(async () => undefined, 7);

    await expect(startIncomingVideo(incoming, outgoing, () => false)).resolves.toBe(false);

    expect(outgoing.currentTime).toBe(7);
    expect(outgoing.play).not.toHaveBeenCalled();
  });
});
