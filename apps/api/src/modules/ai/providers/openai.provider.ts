import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  AiAbortedError,
  type AIProviderConfig,
  type AIProviderService,
  type AiChatOptions,
  type AiChatResult,
  type AiRequestMessage,
  type AiStreamCallbacks,
  type ProviderModelConfig,
} from "@ai-mockup-studio/ai-core";

// ---------------------------------------------------------------------------
// OpenAI-compatible adapter (plan/14). Used when OPENAI_API_KEY is set.
// Any OpenAI-compatible endpoint works (OpenAI, local llama.cpp, LiteLLM,
// OpenRouter, vLLM...) via OPENAI_BASE_URL.
// ---------------------------------------------------------------------------

/** The wire shape of one streamed `chat.completion.chunk`. */
interface StreamChunk {
  choices?: {
    delta?: {
      content?: string | null;
      /** DeepSeek official API spelling. */
      reasoning_content?: string | null;
      /** Crown/vLLM-style gateways use a bare `reasoning` key. */
      reasoning?: string | null;
    };
    finish_reason?: string | null;
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

@Injectable()
export class OpenAIProviderService implements AIProviderService {
  private readonly logger = new Logger(OpenAIProviderService.name);
  readonly config: AIProviderConfig;
  private readonly timeoutMs: number;
  /** Set once the endpoint proves it does not understand `reasoning_effort`. */
  private effortUnsupported = false;
  /** Same idea for `stream_options` (older gateways reject unknown keys). */
  private streamOptionsUnsupported = false;

  constructor(private readonly configService: ConfigService) {
    // LLM calls must never hang forever: without a timeout a stalled
    // endpoint blocks the request, skips the retry loop, and the UI sits on
    // "processing" with no fallback. Override with AI_TIMEOUT_MS (5s–600s).
    //
    // The default is deliberately generous: structured UI output is several
    // thousand tokens and reasoning models (qwen3, o-series, deepseek-r1)
    // spend part of that budget "thinking" before they write any JSON. Real
    // measurements for one page here run 60–90 s, so a 45 s ceiling aborted
    // every attempt and the user always landed on the offline mockup fallback.
    const raw = Number(this.configService.get<string>("AI_TIMEOUT_MS"));
    this.timeoutMs = Number.isFinite(raw) && raw >= 5_000 && raw <= 600_000 ? raw : 90_000;
    const baseURL = (
      this.configService.get<string>("OPENAI_BASE_URL") ?? "https://api.openai.com/v1"
    ).replace(/\/+$/, "");
    const apiKey = this.configService.get<string>("OPENAI_API_KEY");
    const model = this.configService.get<string>("OPENAI_MODEL") ?? "gpt-4o-mini";
    this.config = {
      id: "openai-compatible",
      name: "OpenAI-compatible",
      type: "custom",
      baseURL,
      apiKey: apiKey ?? undefined,
      enabled: Boolean(apiKey),
      models: [
        {
          id: model,
          name: model,
          capabilities: {
            textGeneration: true,
            vision: true,
            streaming: true,
            structuredOutput: true,
            toolCalling: true,
          },
        },
      ],
    };
  }

  get isConfigured(): boolean {
    return Boolean(this.config.apiKey);
  }

  /** Vision models expect the last user message as content parts. Text-only
   *  calls keep the plain string shape so every OpenAI-compatible endpoint
   *  continues to work unchanged. Shared by `chat` and `chatStream` (plan/15). */
  private toPayloadMessages(messages: AiRequestMessage[], opts?: AiChatOptions): unknown[] {
    return messages.map((message, index) => {
      if (index !== messages.length - 1 || message.role !== "user" || !opts?.images?.length) {
        return message;
      }
      return {
        role: message.role,
        content: [
          { type: "text", text: message.content },
          ...opts.images.map((imageUrl) => ({
            type: "image_url",
            image_url: { url: imageUrl },
          })),
        ],
      };
    });
  }

  /** Per-call ceiling: the orchestrator shrinks retries to whatever is left
   *  of its budget, so a slow answer cannot make the browser wait past the
   *  time it has already waited. AI_TIMEOUT_MS stays the hard upper bound. */
  private resolveTimeoutMs(opts?: AiChatOptions): number {
    if (opts?.timeoutMs == null) return this.timeoutMs;
    return Math.max(5_000, Math.min(opts.timeoutMs, this.timeoutMs));
  }

  /** Normalize fetch aborts (timer or caller) into the messages the pipeline
   *  classifies: "timeout" for the budget, AbortError for a client cancel. */
  private toCallError(e: unknown, timeoutMs: number, callerAborted: boolean): Error {
    const name = e instanceof Error ? e.name : "";
    if (callerAborted || name === "AbortError") return new AiAbortedError();
    if (name === "TimeoutError") {
      return new Error(`AI timeout after ${timeoutMs}ms`, { cause: e });
    }
    return e instanceof Error ? e : new Error(String(e));
  }

  async chat(messages: AiRequestMessage[], opts?: AiChatOptions): Promise<AiChatResult> {
    if (!this.config.apiKey) {
      throw new Error("OpenAI API key not configured");
    }
    const url = `${this.config.baseURL}/chat/completions`;
    const responseFormat = opts?.jsonMode ? ({ type: "json_object" } as const) : undefined;
    const payloadMessages = this.toPayloadMessages(messages, opts);
    const timeoutMs = this.resolveTimeoutMs(opts);

    const send = async (body: string): Promise<Response> => {
      const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
      if (opts?.signal) {
        if (opts.signal.aborted) throw new Error("AI call aborted");
        signals.push(opts.signal);
      }
      try {
        return await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.config.apiKey}`,
          },
          body,
          signal: AbortSignal.any(signals),
        });
      } catch (e) {
        // undici surfaces both an aborted timer and a dead endpoint as a
        // generic fetch failure. Normalize the timeout so the pipeline can
        // tell "the model is too slow" from "the answer was invalid" instead
        // of spending three retries on the same wait.
        const name = e instanceof Error ? e.name : "";
        if (name === "TimeoutError" || name === "AbortError") {
          // The rule (and debugging) wants the original error kept as cause.
          throw new Error(`AI timeout after ${timeoutMs}ms`, { cause: e });
        }
        throw e;
      }
    };

    const payload = (effort?: string) =>
      JSON.stringify({
        model: this.config.models[0].id,
        messages: payloadMessages,
        temperature: opts?.temperature ?? 0.2,
        max_tokens: opts?.maxTokens ?? 4000,
        response_format: responseFormat,
        // Reasoning models spend most of the wall clock thinking instead of
        // writing (one page went from ~40 s to ~135 s). The pipeline asks for
        // a bounded effort; AI_REASONING_EFFORT controls it.
        ...(effort ? { reasoning_effort: effort } : {}),
      });

    const effort = this.effortUnsupported ? undefined : opts?.reasoningEffort;
    let res = await send(payload(effort));

    if (!res.ok && effort) {
      // Strict OpenAI-compatible gateways (vLLM, llama.cpp, some proxies)
      // reject unknown body keys, which would break *every* AI feature. If the
      // only complaint is reasoning_effort, stop sending it in this process.
      const text = await res.text().catch(() => "");
      const rejectedKey = (res.status === 400 || res.status === 422) && /reasoning/i.test(text);
      if (!rejectedKey) {
        throw new Error(`OpenAI error ${res.status}: ${text.slice(0, 300)}`);
      }
      this.effortUnsupported = true;
      this.logger.warn(`${this.config.baseURL} rejected reasoning_effort; retrying without it`);
      res = await send(payload(undefined));
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`OpenAI error ${res.status}: ${text.slice(0, 300)}`);
    }

    const data = (await res.json()) as {
      choices?: { message?: { content?: string }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const choice = data.choices?.[0];
    const content = choice?.message?.content ?? "";
    this.logger.debug(`AI call to ${this.config.models[0].id} (${content.length} chars)`);
    return {
      text: content,
      model: this.config.models[0].id,
      usage: {
        promptTokens: data.usage?.prompt_tokens,
        completionTokens: data.usage?.completion_tokens,
      },
      // "length" means the JSON was cut off mid-document: the caller must not
      // read that as "the model is wrong", it must ask for more room.
      finishReason: choice?.finish_reason,
    };
  }

  /**
   * Streaming variant (plan/15): same contract as `chat()` — the promise
   * resolves with the full `AiChatResult` the caller would get non-streamed —
   * but forwards reasoning and answer deltas to `events` while they arrive.
   * Deltas are best-effort: a dead SSE socket must never fail the call.
   */
  async chatStream(
    messages: AiRequestMessage[],
    opts?: AiChatOptions,
    events?: AiStreamCallbacks,
  ): Promise<AiChatResult> {
    if (!this.config.apiKey) {
      throw new Error("OpenAI API key not configured");
    }
    const emit = (fn: (() => void) | undefined): void => {
      try {
        fn?.();
      } catch {
        // Client vanished mid-stream: the abort path will end the call.
      }
    };
    const url = `${this.config.baseURL}/chat/completions`;
    const responseFormat = opts?.jsonMode ? ({ type: "json_object" } as const) : undefined;
    const payloadMessages = this.toPayloadMessages(messages, opts);
    const timeoutMs = this.resolveTimeoutMs(opts);
    const effort = this.effortUnsupported ? undefined : opts?.reasoningEffort;

    const body = (withEffort: boolean, withStreamOptions: boolean) =>
      JSON.stringify({
        model: this.config.models[0].id,
        messages: payloadMessages,
        temperature: opts?.temperature ?? 0.2,
        max_tokens: opts?.maxTokens ?? 4000,
        response_format: responseFormat,
        stream: true,
        ...(withEffort && effort ? { reasoning_effort: effort } : {}),
        ...(withStreamOptions ? { stream_options: { include_usage: true } } : {}),
      });

    const send = async (withEffort: boolean, withStreamOptions: boolean) => {
      const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
      if (opts?.signal) signals.push(opts.signal);
      return fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        body: body(withEffort, withStreamOptions),
        signal: AbortSignal.any(signals),
      });
    };

    const sendGuarded = async (withEffort: boolean, withStreamOptions: boolean) => {
      try {
        return await send(withEffort, withStreamOptions);
      } catch (e) {
        throw this.toCallError(e, timeoutMs, Boolean(opts?.signal?.aborted));
      }
    };

    let res = await sendGuarded(!this.effortUnsupported, !this.streamOptionsUnsupported);

    // Strict gateways reject unknown body keys, which would break every AI
    // feature. Both keys are optional, so on a key-rejection we drop them
    // for good (per process) and resend once — the same fallback pattern
    // `chat()` already uses for `reasoning_effort`.
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const rejectedKeys =
        (res.status === 400 || res.status === 422) && /reasoning|stream_options/i.test(text);
      if (!rejectedKeys) {
        throw new Error(`OpenAI error ${res.status}: ${text.slice(0, 300)}`);
      }
      if (effort && /reasoning/i.test(text)) {
        this.effortUnsupported = true;
        this.logger.warn(
          `${this.config.baseURL} rejected reasoning_effort (stream); sending without it`,
        );
      }
      if (/stream_options/i.test(text)) {
        this.streamOptionsUnsupported = true;
        this.logger.warn(
          `${this.config.baseURL} rejected stream_options (stream); sending without it`,
        );
      }
      res = await sendGuarded(false, false);
      if (!res.ok) {
        const retryText = await res.text().catch(() => "");
        throw new Error(`OpenAI error ${res.status}: ${retryText.slice(0, 300)}`);
      }
    }

    const reader = res.body?.getReader();
    if (!reader) throw new Error("OpenAI stream unavailable: no response body");

    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let usage: AiChatResult["usage"];
    let finishReason: string | undefined;
    let closed = false;

    const handleLine = (line: string): void => {
      if (!line.startsWith("data:")) return;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") {
        closed = true;
        return;
      }
      let chunk: StreamChunk;
      try {
        chunk = JSON.parse(payload) as StreamChunk;
      } catch {
        return; // keep-alive garbage or a frame we cannot trust
      }
      if (chunk.usage) {
        usage = {
          promptTokens: chunk.usage.prompt_tokens,
          completionTokens: chunk.usage.completion_tokens,
        };
      }
      const choice = chunk.choices?.[0];
      if (!choice) return;
      // Deltas can share a chunk with the final finish_reason (measured on
      // crown.ai), so process the delta before noticing the finish.
      const delta = choice.delta;
      if (delta) {
        const thinking = delta.reasoning ?? delta.reasoning_content;
        if (thinking) emit(() => events?.onThinking?.(thinking));
        if (delta.content) {
          const out = delta.content;
          content += out;
          emit(() => events?.onDelta?.(out));
        }
      }
      if (choice.finish_reason && !finishReason) finishReason = choice.finish_reason;
    };

    try {
      while (!closed) {
        const { value, done: streamEnd } = await reader.read();
        if (streamEnd) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf("\n\n");
        while (idx >= 0) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of frame.split("\n")) handleLine(line.trimEnd());
          if (closed) break;
          idx = buffer.indexOf("\n\n");
        }
      }
      // Flush any trailing frame the upstream closed without a blank line.
      buffer += decoder.decode();
      if (buffer) {
        for (const line of buffer.split("\n")) handleLine(line.trimEnd());
      }
    } catch (e) {
      throw this.toCallError(e, timeoutMs, Boolean(opts?.signal?.aborted));
    } finally {
      reader.cancel().catch(() => undefined);
    }

    this.logger.debug(
      `AI stream call to ${this.config.models[0].id} (${content.length} chars, finish=${finishReason ?? "n/a"})`,
    );
    return {
      text: content,
      model: this.config.models[0].id,
      usage,
      finishReason,
    };
  }

  async testConnection(): Promise<{ ok: boolean; message?: string }> {
    if (!this.config.apiKey) return { ok: false, message: "No API key configured" };
    try {
      await this.chat([{ role: "user", content: "ping" }], { maxTokens: 5 });
      return { ok: true };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Convenience for the orchestrator: list configured models. */
  listModels(): ProviderModelConfig[] {
    return this.config.models;
  }
}
