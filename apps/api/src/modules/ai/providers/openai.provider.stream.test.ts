import { beforeEach, describe, expect, it, vi } from "vitest";
import { AiAbortedError } from "@ai-mockup-studio/ai-core";
import { OpenAIProviderService } from "./openai.provider";

// ---------------------------------------------------------------------------
// chatStream (plan/15). The wire shapes below mirror what was measured on a
// real OpenAI-compatible reasoning gateway: thinking arrives as
// `delta.reasoning` (some providers use `reasoning_content`), deltas can share
// a chunk with the terminal `finish_reason`, usage rides on a `choices: []`
// chunk, and TCP frames split anywhere — even mid-JSON.
// ---------------------------------------------------------------------------

const ENCODER = new TextEncoder();

function streamOf(parts: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(ENCODER.encode(part));
      controller.close();
    },
  });
}

function sseResponse(parts: string[], status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    body: streamOf(parts),
    text: async () => "",
  } as unknown as Response;
}

function jsonResponse(status: number, text: string): Response {
  return {
    ok: false,
    status,
    body: null,
    text: async () => text,
  } as unknown as Response;
}

function frame(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function makeProvider(): OpenAIProviderService {
  const config = {
    AI_TIMEOUT_MS: "30000",
    OPENAI_BASE_URL: "https://gateway.test/v1",
    OPENAI_API_KEY: "test-key",
    OPENAI_MODEL: "reasoner-v1",
  } as Record<string, string>;
  return new OpenAIProviderService({
    get: (key: string) => config[key],
  } as never);
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

describe("OpenAIProviderService.chatStream — delta plumbing", () => {
  it("forwards reasoning deltas, assembles content, and survives split frames", async () => {
    const thinking: string[] = [];
    const deltas: string[] = [];
    const provider = makeProvider();
    // Deliberately cut the second frame in the middle of its JSON payload.
    const chunk2 = frame({
      choices: [{ delta: { reasoning: "thinking-2" }, finish_reason: null, index: 0 }],
    });
    fetchMock.mockResolvedValue(
      sseResponse([
        frame({ choices: [{ delta: { content: "", role: "assistant" }, finish_reason: null }] }) +
          chunk2.slice(0, 24),
        chunk2.slice(24),
        frame({ choices: [{ delta: { reasoning: "thinking-1" } }] }),
        frame({ choices: [{ delta: {} }] }), // empty keep-alive delta
        frame({ choices: [{ delta: { content: '{"ok"' }, finish_reason: null }] }),
        frame({ choices: [{ delta: { content: ":true}" }, finish_reason: null }] }),
        // terminal finish_reason sharing a chunk with a last reasoning delta
        frame({ choices: [{ delta: { reasoning: " done" }, finish_reason: "stop" }] }),
        frame({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 22 } }),
        "data: [DONE]\n\n",
      ]),
    );

    const result = await provider.chatStream(
      [{ role: "user", content: "hi" }],
      { jsonMode: true, reasoningEffort: "low" },
      { onThinking: (t) => thinking.push(t), onDelta: (t) => deltas.push(t) },
    );

    expect(thinking).toEqual(["thinking-2", "thinking-1", " done"]);
    expect(deltas).toEqual(['{"ok"', ":true}"]);
    expect(result.text).toBe('{"ok":true}');
    expect(result.finishReason).toBe("stop");
    expect(result.usage).toEqual({ promptTokens: 11, completionTokens: 22 });
    expect(result.model).toBe("reasoner-v1");

    // The request really asked for a stream, keeping the JSON-mode contract.
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.stream).toBe(true);
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.reasoning_effort).toBe("low");
  });

  it("also accepts the reasoning_content spelling from DeepSeek-style APIs", async () => {
    const thinking: string[] = [];
    const provider = makeProvider();
    fetchMock.mockResolvedValue(
      sseResponse([
        frame({ choices: [{ delta: { reasoning_content: "alt-spelling" } }] }),
        frame({ choices: [{ delta: { content: "x" }, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ]),
    );

    await provider.chatStream([{ role: "user", content: "hi" }], undefined, {
      onThinking: (t) => thinking.push(t),
    });

    expect(thinking).toEqual(["alt-spelling"]);
  });

  it("flushes a trailing frame when the upstream closes without a blank line", async () => {
    const deltas: string[] = [];
    const provider = makeProvider();
    fetchMock.mockResolvedValue(
      sseResponse([frame({ choices: [{ delta: { content: "tail" } }] }).replace(/\n\n$/, "\n")]),
    );

    const result = await provider.chatStream([{ role: "user", content: "hi" }], undefined, {
      onDelta: (t) => deltas.push(t),
    });

    expect(deltas).toEqual(["tail"]);
    expect(result.text).toBe("tail");
  });
});

describe("OpenAIProviderService.chatStream — gateway fallbacks", () => {
  it("drops reasoning_effort and stream_options when the gateway rejects the keys", async () => {
    const provider = makeProvider();
    fetchMock
      .mockResolvedValueOnce(jsonResponse(400, '{"error":"unknown field: reasoning_effort"}'))
      .mockResolvedValueOnce(
        sseResponse([
          frame({ choices: [{ delta: { content: "{}" }, finish_reason: "stop" }] }),
          "data: [DONE]\n\n",
        ]),
      );

    const result = await provider.chatStream([{ role: "user", content: "hi" }], {
      reasoningEffort: "low",
    });

    expect(result.text).toBe("{}");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retryBody = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(retryBody.reasoning_effort).toBeUndefined();
    expect(retryBody.stream_options).toBeUndefined();
    expect(retryBody.stream).toBe(true);
  });

  it("surfaces non-ok responses without the rejected-key marker as errors", async () => {
    const provider = makeProvider();
    fetchMock.mockResolvedValue(jsonResponse(500, "upstream exploded"));

    await expect(provider.chatStream([{ role: "user", content: "hi" }])).rejects.toThrow(
      /OpenAI error 500/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("OpenAIProviderService.chatStream — cancellation & timeout", () => {
  it("throws AiAbortedError when the caller cancels before the response", async () => {
    const provider = makeProvider();
    const controller = new AbortController();
    controller.abort();
    fetchMock.mockImplementation(() => {
      throw new DOMException("Aborted", "AbortError");
    });

    await expect(
      provider.chatStream([{ role: "user", content: "hi" }], { signal: controller.signal }),
    ).rejects.toBeInstanceOf(AiAbortedError);
  });

  it("throws AiAbortedError when the stream dies after a client abort", async () => {
    const provider = makeProvider();
    const controller = new AbortController();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => {
            controller.abort();
            throw new DOMException("Aborted", "AbortError");
          },
          cancel: async () => undefined,
        }),
      },
    } as unknown as Response);

    await expect(
      provider.chatStream([{ role: "user", content: "hi" }], { signal: controller.signal }),
    ).rejects.toBeInstanceOf(AiAbortedError);
  });

  it("normalizes a timeout into the pipeline's 'AI timeout' message", async () => {
    const provider = makeProvider();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => {
            throw new Error("TimeoutError");
          },
          cancel: async () => undefined,
        }),
      },
    } as unknown as Response);
    // Match the classifier: the timeout path throws by *name*, not message.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async (): Promise<never> => {
            throw Object.assign(new Error("signal timed out"), { name: "TimeoutError" });
          },
          cancel: async () => undefined,
        }),
      },
    } as unknown as Response);

    await expect(
      provider.chatStream([{ role: "user", content: "hi" }], { timeoutMs: 5000 }),
    ).rejects.toThrow(/AI timeout after 5000ms/);
  });
});
