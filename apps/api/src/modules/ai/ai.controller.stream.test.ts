import { describe, expect, it, vi } from "vitest";
import type { Response } from "express";
import { AiController } from "./ai.controller";
import { AiAbortedError } from "@ai-mockup-studio/ai-core";

// ---------------------------------------------------------------------------
// POST /ai/generate/stream (plan/15). Nest's @Sse() is GET-only, so the
// controller writes frames by hand; these tests pin the frame format, the
// "400 stays JSON" rule, and the disconnect → upstream-abort path.
// ---------------------------------------------------------------------------

interface FakeRes {
  frames: string[];
  headers: Record<string, string> | null;
  statusCode: number;
  jsonBody: unknown;
  ended: boolean;
  writableEnded: boolean;
  headersSent: boolean;
  listeners: Record<string, () => void>;
}

function fakeRes(): { res: FakeRes; close: () => void } {
  const res = {
    frames: [],
    headers: null,
    statusCode: 0,
    jsonBody: undefined,
    ended: false,
    writableEnded: false,
    headersSent: false,
    listeners: {},
    writeHead(status: number, headers: Record<string, string>) {
      res.statusCode = status;
      res.headers = headers;
      res.headersSent = true;
    },
    flushHeaders() {},
    write(chunk: string) {
      res.frames.push(chunk);
    },
    end() {
      res.ended = true;
      res.writableEnded = true;
    },
    on(event: string, cb: () => void) {
      res.listeners[event] = cb;
    },
    off() {},
    status(code: number) {
      res.statusCode = code;
      return this;
    },
    json(body: unknown) {
      res.jsonBody = body;
      return this;
    },
  } as unknown as FakeRes & Record<string, (...args: unknown[]) => unknown>;
  return {
    res: res as unknown as FakeRes,
    close: () => (res as unknown as FakeRes).listeners.close?.(),
  };
}

function makeController(generate: ReturnType<typeof vi.fn>) {
  return new AiController({ generate } as never);
}

/** The fake only implements the surface generateStream actually touches. */
function asResponse(res: FakeRes): Response {
  return res as unknown as Response;
}

/** Concatenated frames parsed back into {event, data} pairs. */
function events(res: FakeRes): { event: string; data: unknown }[] {
  return res.frames
    .join("")
    .split("\n\n")
    .filter((frame) => frame.startsWith("event:"))
    .map((frame) => {
      const event = /^event: (.+)$/m.exec(frame)?.[1] ?? "";
      const data = /^data: (.+)$/m.exec(frame)?.[1] ?? "null";
      return { event, data: JSON.parse(data) };
    });
}

describe("AiController.generateStream — SSE contract", () => {
  it("answers an invalid body with plain JSON 400, never an SSE stream", async () => {
    const generate = vi.fn();
    const controller = makeController(generate);
    const { res } = fakeRes();

    await controller.generateStream({ prompt: "" }, asResponse(res));

    expect(generate).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    expect(res.headers).toBeNull(); // stream never opened
    expect((res.jsonBody as { message?: string }).message).toBeTruthy();
  });

  it("writes meta → thinking → delta → done in order and ends the response", async () => {
    const generate = vi.fn(
      async (
        _body: unknown,
        _mode: unknown,
        stream: { onThinking: (t: string) => void; onDelta: (t: string) => void },
      ) => {
        stream.onThinking("hmm");
        stream.onDelta('{"a":1');
        return { document: { name: "Home" }, summary: "xong" };
      },
    );
    const controller = makeController(generate);
    const { res } = fakeRes();

    await controller.generateStream({ prompt: "landing page" }, asResponse(res));

    expect(res.statusCode).toBe(200);
    expect(res.headers?.["Content-Type"]).toContain("text/event-stream");
    // nginx must not buffer the stream (plan/15 §4.4).
    expect(res.headers?.["X-Accel-Buffering"]).toBe("no");

    const names = events(res).map((e) => e.event);
    expect(names).toEqual(["meta", "thinking", "delta", "done"]);
    expect(events(res)[3].data).toEqual({
      document: { name: "Home" },
      summary: "xong",
    });
    expect(res.ended).toBe(true);
  });

  it("forwards the retry hook as a retry frame with a bounded reason", async () => {
    const generate = vi.fn(
      async (
        _b: unknown,
        _m: unknown,
        stream: { onRetry?: (attempt: number, reason: string) => void },
      ) => {
        stream.onRetry?.(2, "x".repeat(500));
        return { document: {}, summary: "s" };
      },
    );
    const controller = makeController(generate);
    const { res } = fakeRes();

    await controller.generateStream({ prompt: "p" }, asResponse(res));

    const retry = events(res).find((e) => e.event === "retry");
    expect(retry?.data).toMatchObject({ attempt: 2 });
    expect(((retry?.data ?? {}) as { reason: string }).reason).toHaveLength(200);
  });

  it("aborts the service call when the client disconnects, without an error frame", async () => {
    let seenSignal: AbortSignal | undefined;
    const generate = vi.fn(
      (_b: unknown, _m: unknown, _s: unknown, signal?: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          seenSignal = signal;
          signal?.addEventListener("abort", () => reject(new AiAbortedError()));
        }),
    );
    const controller = makeController(generate);
    const { res, close } = fakeRes();

    const running = controller.generateStream({ prompt: "p" }, asResponse(res));
    close();
    await running;

    expect(seenSignal?.aborted).toBe(true);
    // An intentional cancel is silent: no error frame, but the socket closes.
    expect(events(res).map((e) => e.event)).toEqual(["meta"]);
    expect(res.ended).toBe(true);
  });

  it("turns an unexpected break into a Vietnamese error frame, not provider internals", async () => {
    const generate = vi.fn(async () => {
      throw new Error(`socket closed to ${"sk-SECRET-999"}`);
    });
    const controller = makeController(generate);
    const { res } = fakeRes();

    await controller.generateStream({ prompt: "p" }, asResponse(res));

    const error = events(res).find((e) => e.event === "error");
    expect(error).toBeTruthy();
    const message = (error?.data as { message: string }).message;
    expect(message).toContain("thử lại");
    expect(message).not.toContain("sk-SECRET-999");
  });
});
