import { defineStore } from "pinia";
import { ref } from "vue";
import type { UiDocument } from "@ai-mockup-studio/ui-schema";
import type { GenerateResult, AiEditResult } from "@ai-mockup-studio/shared-types";
import { api, ApiError, postSse } from "../services/api";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

/** Thinking text is kept bounded: a 135 s reasoning run can emit ~100 kB,
 *  and the panel only ever shows the tail. Older prefixes are dropped. */
const MAX_THINKING_CHARS = 80_000;
const MAX_PREVIEW_CHARS = 40_000;

function appendCapped(current: string, add: string, cap: number): string {
  const next = current + add;
  return next.length > cap ? next.slice(next.length - cap) : next;
}

// ---------------------------------------------------------------------------
// AI State (plan/09 8.2) — prompt, generation status, conversation history.
// Kept separate from Document State; the canvas works even when AI is down.
// ---------------------------------------------------------------------------

export const useAiStore = defineStore("ai", () => {
  const isGenerating = ref(false);
  const statusText = ref("");
  const messages = ref<ChatMessage[]>([]);
  const error = ref<string | null>(null);

  // Live streaming state for generate (plan/15). Cleared when a new call
  // starts; kept readable after it ends so the user can re-read the thinking.
  const thinkingText = ref("");
  const jsonPreview = ref("");
  const streamAttempt = ref(1);
  let controller: AbortController | null = null;

  /**
   * Text-to-UI: call backend, then push the generated document into the
   * document store (same session keeps chatting afterwards — the AI state
   * retains history, so follow-up edits have full context).
   *
   * Generation streams over SSE (plan/15): reasoning deltas fill
   * `thinkingText` while the model works, and the validated document arrives
   * with the final `done` frame. If the stream cannot even start (old API
   * build, proxy without streaming), the classic request/response endpoint
   * is used so the feature never regresses.
   */
  async function generate(
    prompt: string,
    onGenerated?: (doc: UiDocument) => void,
    viewportMode?: "desktop" | "tablet" | "mobile",
  ) {
    if (!prompt.trim() || isGenerating.value) return;
    isGenerating.value = true;
    error.value = null;
    statusText.value = "Đang phân tích yêu cầu…";
    messages.value.push({ role: "user", content: prompt });
    thinkingText.value = "";
    jsonPreview.value = "";
    streamAttempt.value = 1;
    controller = new AbortController();

    const payload = { prompt, ...(viewportMode ? { viewportMode } : {}) };
    let result: GenerateResult | null = null;
    let sawEvent = false;
    let streamError: string | null = null;

    try {
      try {
        await postSse(
          "/ai/generate/stream",
          payload,
          (e) => {
            sawEvent = true;
            const data = (e.data ?? {}) as {
              text?: string;
              attempt?: number;
              reason?: string;
            } & GenerateResult;
            switch (e.event) {
              case "meta":
                statusText.value = "Đang tạo giao diện…";
                break;
              case "thinking":
                if (data.text) {
                  thinkingText.value = appendCapped(
                    thinkingText.value,
                    data.text,
                    MAX_THINKING_CHARS,
                  );
                }
                break;
              case "delta":
                if (data.text) {
                  jsonPreview.value = appendCapped(jsonPreview.value, data.text, MAX_PREVIEW_CHARS);
                }
                break;
              case "retry":
                streamAttempt.value = data.attempt ?? streamAttempt.value + 1;
                thinkingText.value = appendCapped(
                  thinkingText.value,
                  `\n\n⟳ Lần ${streamAttempt.value}: kết quả trước không hợp lệ, đang làm lại…\n\n`,
                  MAX_THINKING_CHARS,
                );
                jsonPreview.value = "";
                statusText.value = `Đang thử lại (lần ${streamAttempt.value})…`;
                break;
              case "done":
                result = data;
                break;
              case "error": {
                const msg = (e.data as { message?: string } | null)?.message;
                streamError = msg ?? "Luồng AI bị lỗi.";
                break;
              }
            }
          },
          controller.signal,
        );
        if (streamError) throw new ApiError(502, streamError);
        if (!result) throw new ApiError(0, "Luồng AI kết thúc sớm. Hãy thử lại.");
      } catch (e) {
        const abortLike = e instanceof DOMException && e.name === "AbortError";
        if (abortLike) throw e;
        // No frame ever arrived and the endpoint itself is unavailable
        // (404 old API / 0 connection / 502 proxy): fall back to the classic
        // request/response call so generation keeps working.
        const status = e instanceof ApiError ? e.statusCode : 500;
        const streamUnavailable =
          !sawEvent && (status === 404 || status === 405 || status === 0 || status === 502);
        if (!streamUnavailable) throw e;
        statusText.value = "Đang tạo giao diện…";
        result = await api.post<GenerateResult>("/ai/generate", payload);
      }

      messages.value.push({ role: "assistant", content: result.summary });
      onGenerated?.(result.document);
      statusText.value = "Hoàn tất.";
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") {
        statusText.value = "Đã dừng.";
        messages.value.push({
          role: "assistant",
          content: "⏹️ Đã dừng yêu cầu tạo mockup.",
        });
      } else {
        error.value = e instanceof Error ? e.message : "Generation failed";
        messages.value.push({
          role: "assistant",
          content: `⚠️ ${error.value}`,
        });
      }
    } finally {
      controller = null;
      statusText.value = "";
      isGenerating.value = false;
    }
  }

  /** Stop the in-flight generation (abort browser fetch and server call). */
  function stop() {
    controller?.abort();
  }

  /** Conversational editing: send current doc + prompt, apply returned patches. */
  async function edit(
    prompt: string,
    document: UiDocument,
    targetId: string | null,
    onPatches?: (result: AiEditResult) => void,
  ) {
    if (!prompt.trim() || isGenerating.value) return;
    isGenerating.value = true;
    error.value = null;
    statusText.value = "Đang chỉnh sửa…";
    messages.value.push({ role: "user", content: prompt });
    try {
      const result = await api.post<AiEditResult>("/ai/edit", {
        prompt,
        document,
        targetId,
      });
      messages.value.push({ role: "assistant", content: result.summary });
      onPatches?.(result);
      statusText.value = "Hoàn tất.";
    } catch (e) {
      error.value = e instanceof Error ? e.message : "Edit failed";
      messages.value.push({
        role: "assistant",
        content: `⚠️ ${error.value}`,
      });
    } finally {
      statusText.value = "";
      isGenerating.value = false;
    }
  }

  function clearHistory() {
    messages.value = [];
    error.value = null;
    thinkingText.value = "";
    jsonPreview.value = "";
    streamAttempt.value = 1;
  }

  return {
    isGenerating,
    statusText,
    messages,
    error,
    thinkingText,
    jsonPreview,
    streamAttempt,
    generate,
    edit,
    stop,
    clearHistory,
  };
});
