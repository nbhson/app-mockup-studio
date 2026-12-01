import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { UiDocument } from "@ai-mockup-studio/ui-schema";
import { ApiError, type SseEvent } from "../services/api";

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  postSse: vi.fn(),
}));

vi.mock("../services/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api")>();
  return {
    ...actual,
    // ApiError must stay the real class: the store discriminates with instanceof.
    api: { ...actual.api, post: mocks.post },
    postSse: mocks.postSse,
  };
});

import { useAiStore } from "./ai";

const DOC = { name: "Home" } as unknown as UiDocument;

/** Drive postSse by replaying frames, then resolving (stream completed). */
function replayFrames(frames: Array<[string, unknown]>) {
  mocks.postSse.mockImplementation(
    async (_path: string, _body: unknown, onEvent: (e: SseEvent) => void) => {
      for (const [event, data] of frames) onEvent({ event, data });
    },
  );
}

beforeEach(() => {
  setActivePinia(createPinia());
  mocks.post.mockReset();
  mocks.postSse.mockReset();
});

describe("useAiStore.generate — streaming state (plan/15)", () => {
  it("accumulates thinking + json preview and applies the done document", async () => {
    replayFrames([
      ["meta", { attempt: 1 }],
      ["thinking", { text: "người dùng muốn " }],
      ["thinking", { text: "landing page" }],
      ["delta", { text: '{"schemaVersion"' }],
      ["done", { document: DOC, summary: "Đã tạo mockup." }],
    ]);
    const ai = useAiStore();
    const applied: UiDocument[] = [];

    await ai.generate("landing page", (doc) => applied.push(doc), "mobile");

    expect(ai.thinkingText).toBe("người dùng muốn landing page");
    expect(ai.jsonPreview).toBe('{"schemaVersion"');
    expect(ai.isGenerating).toBe(false);
    expect(applied).toEqual([DOC]);
    expect(ai.messages.at(-1)).toEqual({ role: "assistant", content: "Đã tạo mockup." });
    // viewportMode travels in the body, same contract as the JSON endpoint.
    expect(mocks.postSse.mock.calls[0][1]).toEqual({ prompt: "landing page", viewportMode: "mobile" });
    expect(mocks.postSse.mock.calls[0][0]).toBe("/ai/generate/stream");
    expect(mocks.postSse.mock.calls[0][3]).toBeInstanceOf(AbortSignal);
  });

  it("handles a retry frame: attempt counter, separator, preview reset", async () => {
    replayFrames([
      ["thinking", { text: "làm sai" }],
      ["delta", { text: "{" }],
      ["retry", { attempt: 2, reason: "schema error" }],
      ["thinking", { text: "sửa rồi" }],
      ["done", { document: DOC, summary: "ok" }],
    ]);
    const ai = useAiStore();

    await ai.generate("p");

    expect(ai.streamAttempt).toBe(2);
    expect(ai.thinkingText).toContain("làm sai");
    expect(ai.thinkingText).toContain("⟳ Lần 2");
    expect(ai.thinkingText).toContain("sửa rồi");
    // The stale half-JSON of the failed attempt must not linger.
    expect(ai.jsonPreview).toBe("");
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("falls back to the JSON endpoint only when the stream never opened", async () => {
    mocks.postSse.mockRejectedValue(new ApiError(404, "Cannot POST /api/ai/generate/stream"));
    mocks.post.mockResolvedValue({ document: DOC, summary: "offline ok" });
    const ai = useAiStore();
    const applied: UiDocument[] = [];

    await ai.generate("p", (doc) => applied.push(doc));

    expect(mocks.post).toHaveBeenCalledWith("/ai/generate", { prompt: "p" });
    expect(applied).toEqual([DOC]);
    expect(ai.error).toBeNull();
  });

  it("does NOT fall back once frames arrived — a broken stream is an error", async () => {
    mocks.postSse.mockImplementation(async (_p: string, _b: unknown, onEvent: (e: SseEvent) => void) => {
      onEvent({ event: "thinking", data: { text: "đang nghĩ dở" } });
      throw new ApiError(0, "Luồng AI bị ngắt giữa chừng.");
    });
    const ai = useAiStore();

    await ai.generate("p");

    expect(mocks.post).not.toHaveBeenCalled();
    expect(ai.error).toContain("ngắt giữa chừng");
    expect(ai.messages.at(-1)?.content).toContain("⚠️");
  });

  it("surfaces a server error event as the assistant error message", async () => {
    replayFrames([
      ["meta", { attempt: 1 }],
      ["error", { message: "Kết nối tới tiến trình AI bị ngắt." }],
    ]);
    const ai = useAiStore();

    await ai.generate("p");

    expect(mocks.post).not.toHaveBeenCalled();
    expect(ai.messages.at(-1)?.content).toContain("Kết nối tới tiến trình AI bị ngắt");
  });

  it("stop() aborts the stream and records a neutral cancel message", async () => {
    mocks.postSse.mockImplementation(
      (_p: string, _b: unknown, _on: unknown, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    );
    const ai = useAiStore();

    const running = ai.generate("p");
    ai.stop();
    await running;

    expect(ai.isGenerating).toBe(false);
    expect(ai.error).toBeNull();
    expect(ai.messages.at(-1)?.content).toContain("Đã dừng");
  });

  it("clearHistory resets the stream buffers", async () => {
    replayFrames([["thinking", { text: "suy nghĩ" }]]);
    const ai = useAiStore();
    await ai.generate("p");
    expect(ai.thinkingText).toBe("suy nghĩ");

    ai.clearHistory();

    expect(ai.thinkingText).toBe("");
    expect(ai.jsonPreview).toBe("");
    expect(ai.streamAttempt).toBe(1);
    expect(ai.messages).toEqual([]);
  });
});
