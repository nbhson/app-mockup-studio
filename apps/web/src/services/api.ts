// Thin typed wrapper around the backend API (NestJS at /api).
// SSE streaming for AI generation is also orchestrated here.

export class ApiError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      ...init,
      // Merge, don't clobber: a caller passing custom headers (e.g.
      // x-share-password) used to drop the default JSON content-type.
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers as Record<string, string> | undefined),
      },
    });
  } catch {
    // No response at all: the API is down/restarting or the network dropped.
    // `TypeError: Failed to fetch` is useless in the UI, and every store
    // forwards `e.message`, so translate it here, once.
    throw new ApiError(
      0,
      "Không kết nối được server API. Kiểm tra API đang chạy (pnpm dev:api) rồi thử lại.",
    );
  }
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { message?: string };
      message = body.message ?? message;
    } catch {
      // ignore parse errors
    }
    throw new ApiError(res.status, message);
  }
  return res.json() as Promise<T>;
}

export const api = {
  get: <T>(path: string, init?: RequestInit) => request<T>(path, init),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "POST", body: JSON.stringify(body ?? {}) }),
  patch: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "PATCH", body: JSON.stringify(body ?? {}) }),
  put: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "PUT", body: JSON.stringify(body ?? {}) }),
  delete: <T>(path: string) => request<T>(path, { method: "DELETE" }),
};

// ---------------------------------------------------------------------------
// SSE over POST (plan/15). `EventSource` only speaks GET and the AI endpoints
// take JSON bodies, so the stream is read from fetch().body manually.
// ---------------------------------------------------------------------------

export interface SseEvent {
  event: string;
  data: unknown;
}

/**
 * POST a JSON body and relay every SSE frame to `onEvent`. Resolves when the
 * stream ends. Throws `ApiError` exactly like `request()` when the response is
 * a plain JSON error (400 body validation, 404 old API, 502 dead proxy), so
 * callers can distinguish "no stream support → fallback" from "stream broke".
 * A caller abort (`signal`) surfaces as a DOMException named "AbortError".
 */
export async function postSse(
  path: string,
  body: unknown,
  onEvent: (event: SseEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify(body ?? {}),
      signal,
    });
  } catch {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    throw new ApiError(
      0,
      "Không kết nối được server API. Kiểm tra API đang chạy (pnpm dev:api) rồi thử lại.",
    );
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (!res.ok || !contentType.includes("text/event-stream")) {
    // Not a stream (old API build without the route, proxy 502, bad body):
    // keep the same error contract as the JSON endpoints.
    let message = `HTTP ${res.status}`;
    try {
      const json = (await res.json()) as { message?: string };
      message = json.message ?? message;
    } catch {
      // ignore parse errors
    }
    throw new ApiError(res.status, message);
  }
  if (!res.body) {
    throw new ApiError(502, "Luồng AI không có dữ liệu (proxy có thể không hỗ trợ streaming).");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const dispatchFrame = (raw: string): void => {
    let event = "message";
    const dataLines: string[] = [];
    for (const line of raw.split("\n")) {
      if (line.startsWith(":")) continue; // heartbeat comment
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    if (dataLines.length === 0) return;
    let data: unknown;
    try {
      data = JSON.parse(dataLines.join("\n"));
    } catch {
      return; // a corrupted frame must not kill the whole stream
    }
    onEvent({ event, data });
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf("\n\n");
      while (idx >= 0) {
        dispatchFrame(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 2);
        idx = buffer.indexOf("\n\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) dispatchFrame(buffer);
  } catch {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    throw new ApiError(0, "Luồng AI bị ngắt giữa chừng. Kiểm tra kết nối rồi thử lại.");
  }
}
