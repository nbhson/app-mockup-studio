import {
  Body,
  Controller,
  Logger,
  Post,
  Query,
  Res,
  BadRequestException,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import { z } from "zod";
import { generateRequestSchema } from "@ai-mockup-studio/validators";
import type {
  GenerateRequestBody,
  GenerateResult,
  AiEditRequestBody,
  AiEditResult,
  DesignCritiqueRequestBody,
  DesignCritiqueResult,
  DummyDataRequestBody,
  DummyDataResult,
  ResponsiveOptimizeRequestBody,
  ResponsiveOptimizeResult,
  ComponentRecommendRequestBody,
  ComponentRecommendResult,
  ImageToUiRequestBody,
  ImageToUiResult,
  UrlToUiRequestBody,
  UrlToUiResult,
  DesignReferenceRequestBody,
  DesignReferenceResult,
  MultiPageRequestBody,
  MultiPageResult,
} from "@ai-mockup-studio/shared-types";
import { AiRateLimitGuard } from "../../common/rate-limit.guard";
import { AiService } from "./ai.service";

@Controller("ai")
@UseGuards(AiRateLimitGuard)
export class AiController {
  private readonly logger = new Logger(AiController.name);

  constructor(private readonly ai: AiService) {}

  /** Text-to-UI: prompt → UiDocument (pipeline with validation + retry). */
  @Post("generate")
  async generate(
    @Body() body: GenerateRequestBody,
    @Query("viewport") viewportMode?: string,
  ): Promise<GenerateResult> {
    // The documented contract is the body field `viewportMode`; the query
    // param is kept as a legacy fallback. Previously the body field was
    // declared but ignored, so generation always produced a desktop doc.
    const mode = (body as { viewportMode?: string }).viewportMode ?? viewportMode;
    if (mode && !["desktop", "tablet", "mobile"].includes(mode)) {
      throw new BadRequestException("Invalid viewport mode");
    }
    return this.ai.generate(body, mode);
  }

  /**
   * Streaming Text-to-UI (plan/15): same request body and same final
   * `GenerateResult` as `POST /generate`, but thinking/content deltas arrive
   * as SSE events while the model works. `@Sse()` only supports GET and this
   * payload is a POST body, so the frame writer is managed by hand here.
   *
   * Frame protocol — every frame is `event: <name>\ndata: <json>\n\n`:
   *   meta    {attempt:1}                     stream opened
   *   thinking{text}                          reasoning delta from the model
   *   delta   {text}                          answer (JSON) delta, not yet validated
   *   retry   {attempt,reason}                previous attempt was rejected
   *   done    GenerateResult                  the validated document (or mock fallback)
   *   error   {message}                       only for unrecoverable breaks
   */
  @Post("generate/stream")
  async generateStream(@Body() body: GenerateRequestBody, @Res() res: Response): Promise<void> {
    // A malformed body answers as plain JSON BEFORE the stream opens, so the
    // client keeps the same error handling as any other API call.
    let mode: string | undefined;
    try {
      const parsed = generateRequestSchema.parse(body);
      mode = (parsed as { viewportMode?: string }).viewportMode;
      if (mode && !["desktop", "tablet", "mobile"].includes(mode)) {
        throw new BadRequestException("Invalid viewport mode");
      }
    } catch (e) {
      if (res.headersSent) return;
      const message =
        e instanceof z.ZodError
          ? (e.issues[0]?.message ?? "Invalid request body")
          : e instanceof BadRequestException
            ? "Invalid viewport mode"
            : "Invalid request body";
      res.status(400).json({ statusCode: 400, error: "Bad Request", message });
      return;
    }

    // Once SSE is open, failures inside the AI pipeline surface as `done`
    // with the offline mockup (the service's standing fallback contract).
    const controller = new AbortController();
    const write = (event: string, data: unknown): void => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      // nginx buffers proxy responses unless told not to (plan/15 §4.4).
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();

    // Proxies and idle-load-balancers drop silent SSE sockets; one comment
    // line every 10 s keeps the path warm without touching the parser.
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(": hb\n\n");
    }, 10_000);
    // Browser navigated away / pressed stop: cancel the upstream LLM call.
    res.on("close", () => controller.abort());

    try {
      write("meta", { attempt: 1 });
      const result = await this.ai.generate(
        body,
        mode,
        {
          onThinking: (text) => write("thinking", { text }),
          onDelta: (text) => write("delta", { text }),
          onRetry: (attempt, reason) =>
            write("retry", { attempt, reason: String(reason).slice(0, 200) }),
        },
        controller.signal,
      );
      write("done", result);
    } catch (e) {
      // Only client aborts escape `generate()`. Anything else is an
      // infrastructure surprise: log it, and tell the client in Vietnamese
      // without echoing provider internals (plan/09 AI reliability).
      if (controller.signal.aborted) return;
      this.logger.warn(`AI stream broke: ${e instanceof Error ? e.message : String(e)}`);
      write("error", {
        message: "Kết nối tới tiến trình AI bị ngắt. Vui lòng thử lại.",
      });
    } finally {
      clearInterval(heartbeat);
      if (!res.writableEnded) res.end();
    }
  }

  /** Conversational editing: prompt + current doc → patches applied to a copy. */
  @Post("edit")
  async edit(@Body() body: AiEditRequestBody): Promise<AiEditResult> {
    return this.ai.edit(body);
  }

  /** Design critique: score + actionable findings for the current document. */
  @Post("critique")
  async critique(@Body() body: DesignCritiqueRequestBody): Promise<DesignCritiqueResult> {
    return this.ai.critique(body);
  }

  /** Dummy data: fill data components with realistic sample content. */
  @Post("dummy-data")
  async dummyData(@Body() body: DummyDataRequestBody): Promise<DummyDataResult> {
    return this.ai.generateDummyData(body);
  }

  /** Responsive optimization: safe tablet/mobile overrides. */
  @Post("responsive")
  async responsive(@Body() body: ResponsiveOptimizeRequestBody): Promise<ResponsiveOptimizeResult> {
    return this.ai.optimizeResponsive(body);
  }

  /** Component recommendation: suggest the next components to add. */
  @Post("recommend-components")
  async recommendComponents(
    @Body() body: ComponentRecommendRequestBody,
  ): Promise<ComponentRecommendResult> {
    return this.ai.recommendComponents(body);
  }

  /** Image-to-UI: recreate a screenshot as an editable document. */
  @Post("image-to-ui")
  async imageToUi(@Body() body: ImageToUiRequestBody): Promise<ImageToUiResult> {
    return this.ai.imageToUi(body);
  }

  /** URL-to-UI: safely fetch a public page and recreate its main layout. */
  @Post("url-to-ui")
  async urlToUi(@Body() body: UrlToUiRequestBody): Promise<UrlToUiResult> {
    return this.ai.urlToUi(body);
  }

  /** Design reference: extract palette/theme tokens from a reference image. */
  @Post("design-reference")
  async designReference(@Body() body: DesignReferenceRequestBody): Promise<DesignReferenceResult> {
    return this.ai.designReference(body);
  }

  /** Multi-page generation: one prompt → linked pages with a shared theme. */
  @Post("multi-page")
  async multiPage(@Body() body: MultiPageRequestBody): Promise<MultiPageResult> {
    return this.ai.generateMultiPage(body);
  }
}
