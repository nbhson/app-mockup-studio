import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, postSse, type SseEvent } from "./api";

// ---------------------------------------------------------------------------
// postSse (plan/15): the browser-side SSE reader for POSTed AI streams.
// Frames may split anywhere across TCP chunks; heartbeats and corrupt frames
// must not kill the stream; JSON error answers keep the ApiError contract.
// ---------------------------------------------------------------------------

const ENCODER = new TextEncoder();

function sseResponse(parts: string[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(ENCODER.encode(part));
        controller.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

describe("postSse", () => {
  it("dispatches events whose JSON payload is split across TCP chunks", async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        'event: thinking\ndata: {"tex',
        't":"a"}\n\nevent: thinking\ndata: {"text":"b"}\n\n',
        'event: done\ndata: {"document":{"name":"H"},"summary":"x"}\n\n',
      ]),
    );
    const events: SseEvent[] = [];

    await postSse("/ai/generate/stream", { prompt: "p" }, (e) => events.push(e));

    expect(events.map((e) => e.event)).toEqual(["thinking", "thinking", "done"]);
    expect(events[0].data).toEqual({ text: "a" });
    expect(events[1].data).toEqual({ text: "b" });
    expect(events[2].data).toEqual({ document: { name: "H" }, summary: "x" });

    // Contract: same /api prefix + JSON body + SSE accept header.
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/ai/generate/stream");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Accept).toBe("text/event-stream");
    expect(JSON.parse(init.body as string)).toEqual({ prompt: "p" });
  });

  it("ignores heartbeat comments and corrupt frames without dropping the rest", async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        ": hb\n\n",
        "event: delta\ndata: {broken json\n\n",
        'event: delta\ndata: {"text":"ok"}\n\n',
      ]),
    );
    const events: SseEvent[] = [];

    await postSse("/x", {}, (e) => events.push(e));

    expect(events).toEqual([{ event: "delta", data: { text: "ok" } }]);
  });

  it("maps a JSON error answer to ApiError so callers can fall back", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ message: "Không tìm thấy route" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const error = await postSse("/ai/generate/stream", {}, () => undefined).catch((e) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect(error.statusCode).toBe(404);
    expect(error.message).toBe("Không tìm thấy route");
  });

  it("surfaces caller cancellation as an AbortError DOMException", async () => {
    const controller = new AbortController();
    controller.abort();
    fetchMock.mockImplementation(() => {
      throw new DOMException("Aborted", "AbortError");
    });

    const error = await postSse(
      "/ai/generate/stream",
      {},
      () => undefined,
      controller.signal,
    ).catch((e) => e);

    expect(error).toBeInstanceOf(DOMException);
    expect(error.name).toBe("AbortError");
  });

  it("keeps the ApiError connection message when the API is unreachable", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    const error = await postSse("/ai/generate/stream", {}, () => undefined).catch((e) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect(error.statusCode).toBe(0);
    expect(error.message).toContain("Không kết nối được server API");
  });
});
