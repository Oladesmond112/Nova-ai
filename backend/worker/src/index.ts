export interface Env {
  GEMINI_API_KEY: string;
  GEMINI_MODEL?: string;
  CORS_ORIGINS?: string;
}

interface ChatMessage {
  role: "user" | "model";
  text: string;
}

interface ChatRequest {
  message: string;
  history?: ChatMessage[];
}

const MAX_MESSAGE_LENGTH = 10_000;
const MAX_HISTORY_ITEMS = 20;
const MAX_HISTORY_TEXT_LENGTH = 20_000;
const GEMINI_TIMEOUT_MS = 25_000;

const SYSTEM_INSTRUCTION = `You are NOVA AI, a helpful, accurate, creative AI assistant.
Be clear, useful, and honest. If you are unsure, say so.
Do not claim to generate images, videos, or audio in chat. Those features use separate NOVA tools.`;

function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function requestId(): string {
  return crypto.randomUUID();
}

function allowedOrigin(request: Request, env: Env): string {
  const origin = request.headers.get("Origin");
  const configured = (env.CORS_ORIGINS || "*").split(",").map((v) => v.trim());
  if (configured.includes("*")) return "*";
  return origin && configured.includes(origin) ? origin : "";
}

function corsHeaders(request: Request, env: Env): Headers {
  const headers = new Headers();
  const origin = allowedOrigin(request, env);
  if (origin) headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Request-Id");
  headers.set("Access-Control-Max-Age", "86400");
  headers.set("Vary", "Origin");
  return headers;
}

function normalizeHistory(value: unknown): ChatMessage[] {
  if (!Array.isArray(value)) return [];
  return value.slice(-MAX_HISTORY_ITEMS).flatMap((item): ChatMessage[] => {
    if (!item || typeof item !== "object") return [];
    const candidate = item as Record<string, unknown>;
    const role = candidate.role === "assistant" || candidate.role === "model"
      ? "model"
      : candidate.role === "user" ? "user" : null;
    const text = typeof candidate.text === "string" ? candidate.text.trim() : "";
    if (!role || !text || text.length > MAX_HISTORY_TEXT_LENGTH) return [];
    return [{ role, text }];
  });
}

async function handleChat(request: Request, env: Env, id: string): Promise<Response> {
  if (!env.GEMINI_API_KEY) {
    return json({
      success: false,
      request_id: id,
      data: null,
      error: { code: "SERVER_NOT_CONFIGURED", message: "NOVA chat is not configured yet." },
    }, 503);
  }

  let body: ChatRequest;
  try {
    body = await request.json() as ChatRequest;
  } catch {
    return json({
      success: false, request_id: id, data: null,
      error: { code: "INVALID_JSON", message: "Request body must be valid JSON." },
    }, 400);
  }

  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) {
    return json({
      success: false, request_id: id, data: null,
      error: { code: "MESSAGE_REQUIRED", message: "Please enter a message." },
    }, 400);
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return json({
      success: false, request_id: id, data: null,
      error: { code: "MESSAGE_TOO_LONG", message: `Message must be no longer than ${MAX_MESSAGE_LENGTH} characters.` },
    }, 413);
  }

  const history = normalizeHistory(body.history);
  const contents = [
    ...history.map((item) => ({ role: item.role, parts: [{ text: item.text }] })),
    { role: "user", parts: [{ text: message }] },
  ];

  const model = env.GEMINI_MODEL || "gemini-2.5-flash";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
  const startedAt = Date.now();

  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const requestBody = JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
      contents,
      generationConfig: { temperature: 0.7, maxOutputTokens: 2048 },
    });

    // Retry only temporary provider overload/server errors. Keep one overall timeout.
    let upstream: Response | undefined;
    let payload: {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      error?: { message?: string; status?: string };
    } = {};
    const retryableStatuses = new Set([429, 500, 502, 503, 504]);
    for (let attempt = 0; attempt < 3; attempt++) {
      upstream = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": env.GEMINI_API_KEY,
        },
        body: requestBody,
        signal: controller.signal,
      });

      try {
        payload = await upstream.json() as typeof payload;
      } catch {
        payload = {};
      }

      if (upstream.ok || !retryableStatuses.has(upstream.status) || attempt === 2) break;
      console.warn("Gemini temporary provider error; retrying", {
        http_status: upstream.status,
        attempt: attempt + 1,
      });
      await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 500 : 1200));
    }

    if (!upstream) throw new Error("Gemini request was not attempted");

    if (!upstream.ok) {
      // Safe diagnostics: record Google's status and error text, never the API key.
      console.error("Gemini provider error", {
        http_status: upstream.status,
        provider_status: payload.error?.status || "unknown",
        provider_message: payload.error?.message || "No provider error message returned",
      });
      const temporarilyUnavailable = retryableStatuses.has(upstream.status);
      return json({
        success: false, request_id: id, data: null,
        error: {
          code: temporarilyUnavailable ? "AI_PROVIDER_BUSY" : "AI_PROVIDER_ERROR",
          message: temporarilyUnavailable
            ? "NOVA's AI provider is temporarily busy. Please try again in a moment."
            : "NOVA could not get a response from its AI provider.",
        },
      }, temporarilyUnavailable ? 503 : 502);
    }

    const reply = (payload.candidates?.[0]?.content?.parts || [])
      .map((part) => part.text || "")
      .join("")
      .trim();

    if (!reply) {
      return json({
        success: false, request_id: id, data: null,
        error: { code: "EMPTY_AI_RESPONSE", message: "The AI provider returned an empty response. Please try again." },
      }, 502);
    }

    return json({
      success: true,
      request_id: id,
      data: { reply, model, latency_ms: Date.now() - startedAt },
      // Temporary compatibility field for the existing Android chat client.
      reply,
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "AbortError";
    console.error("Gemini connection failure", {
      name: error instanceof Error ? error.name : "unknown",
      message: error instanceof Error ? error.message : "Unknown error",
      timedOut,
    });
    return json({
      success: false, request_id: id, data: null,
      error: {
        code: timedOut ? "AI_TIMEOUT" : "AI_CONNECTION_ERROR",
        message: timedOut
          ? "NOVA's response took too long. Please try again."
          : "NOVA could not connect to its AI provider. Please try again.",
      },
    }, timedOut ? 504 : 502);
  } finally {
    clearTimeout(timeout);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const id = request.headers.get("X-Request-Id") || requestId();
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    let response: Response;

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      response = json({
        success: true,
        name: "NOVA AI",
        service: "nova-ai-v2-api",
        status: "healthy",
        request_id: id,
      });
    } else if (request.method === "POST" && (url.pathname === "/v1/chat/messages" || url.pathname === "/")) {
      // Root POST is a temporary compatibility route for the current Android client.
      response = await handleChat(request, env, id);
    } else {
      response = json({
        success: false, request_id: id, data: null,
        error: { code: "NOT_FOUND", message: "The requested NOVA API route was not found." },
      }, 404);
    }

    const headers = new Headers(response.headers);
    cors.forEach((value, key) => headers.set(key, value));
    headers.set("X-Request-Id", id);
    return new Response(response.body, { status: response.status, headers });
  },
};
