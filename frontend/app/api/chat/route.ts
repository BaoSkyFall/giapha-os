import { chatSessionsEndpoints } from "@/lib/api/endpoints/admin";
import { BACKEND_INTERNAL_URL, edgeHeadersFrom, serverFetch } from "@/lib/api/server";
import { getUser } from "@/lib/auth/session";
import type {
  ChatRequestBody,
  StreamChunk,
  ChatMessage,
  AgentStep,
} from "@/types/ai-advisor";
import {
  LEGACY_SERVER_SESSION_SOURCE,
  SERVER_SESSION_SOURCE,
} from "@/types/ai-advisor";
import { NextRequest } from "next/server";

const BACK_END_AI_URL = process.env.BACK_END_AI_URL ?? "http://localhost:5000";
/** Shared secret the AI service requires on /chat (its AI_CHAT_API_KEY). */
const AI_CHAT_API_KEY = process.env.AI_CHAT_API_KEY;

const SIMULATED_STEPS: Array<{ step: AgentStep; label: string; at: number }> = [
  { step: "parsing",   label: "Đang phân tích câu hỏi...",         at: 300  },
  { step: "searching", label: "Truy vấn cơ sở dữ liệu gia phả...", at: 2500 },
  { step: "verifying", label: "Xác minh danh tính thành viên...",  at: 5000 },
  { step: "narrating", label: "Tổng hợp hồ sơ thành viên...",      at: 8000 },
];

type ExtendedChatRequestBody = ChatRequestBody & {
  selected_person_id?: string;
  mode?: string;
};

type ExtendedStreamChunk =
  | StreamChunk
  | { type: "sources"; sources: unknown[] }
  | { type: "structured"; data: Record<string, unknown> };

function encodeChunk(chunk: ExtendedStreamChunk): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(chunk) + "\n");
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const DEFAULT_ERROR_MESSAGE = "Có lỗi kết nối với trợ lý AI. Vui lòng thử lại.";

/** Sanitize backend error messages so raw JSON, HTML, or stack traces never leak to UI (FIX-05). */
function sanitizeErrorMessage(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_ERROR_MESSAGE;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_ERROR_MESSAGE;
  if (
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    /<[a-z][\s\S]*>/i.test(trimmed) ||
    /(?:Traceback|Exception:|Error:|^\s+at\s+)/m.test(trimmed)
  ) {
    return DEFAULT_ERROR_MESSAGE;
  }
  return trimmed.slice(0, 240);
}

interface BackendResponse {
  answer?: string;
  error?: string;
  sources?: unknown[];
  structured?: unknown;
  candidates?: unknown[];
  person?: unknown;
  relationship?: unknown;
  reasoning_steps?: unknown[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Scoped chat grant (D5), minted with the caller's forwarded cookies; null → no persistence. */
async function mintChatGrant(sessionId: string | undefined): Promise<string | null> {
  try {
    const { grant } = await serverFetch<{ grant: string; expiresAt: string }>(
      chatSessionsEndpoints.grant,
      {
        method: "POST",
        body: sessionId && UUID_RE.test(sessionId) ? { sessionId } : {},
      },
    );
    return typeof grant === "string" && grant ? grant : null;
  } catch (error) {
    console.error({ error }, "POST /api/chat grant failed");
    return null;
  }
}

export async function POST(request: NextRequest) {
  // Role from GET /v1/auth/me; any failure fails closed to "public" (anonymous, no persistence).
  const user = await getUser();
  // The AI assistant is members-only.
  if (!user) {
    return new Response(
      JSON.stringify({ error: "Bạn cần đăng nhập để hỏi trợ lý AI.", code: "UNAUTHENTICATED" }),
      { status: 401, headers: { "Content-Type": "application/json" } },
    );
  }

  let body: ExtendedChatRequestBody;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const {
    message,
    session_id,
    messages: historyMessages = [],
    session_source = "local",
    selected_person_id,
    mode,
  } = body;

  if (!message?.trim()) {
    return new Response(JSON.stringify({ error: "message is required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Persist only server-backed sessions ("server", or the legacy value still in browser localStorage).
  const persistToServer =
    session_source === SERVER_SESSION_SOURCE ||
    session_source === LEGACY_SERVER_SESSION_SOURCE;
  const chatGrant = persistToServer ? await mintChatGrant(session_id) : null;

  const stream = new ReadableStream({
    async start(controller) {
      let fullResponseText = "";
      const startTime = Date.now();

      try {
        // Fire backend request immediately
        const backendPromise = fetch(`${BACK_END_AI_URL}/chat`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(AI_CHAT_API_KEY ? { "X-AI-Chat-Key": AI_CHAT_API_KEY } : {}),
          },
          body: JSON.stringify({
            question: message,
            ...(historyMessages.length > 0 ? { messages: historyMessages } : {}),
            ...(typeof selected_person_id === "string" && selected_person_id.trim()
              ? { selected_person_id: selected_person_id.trim() }
              : {}),
            ...(typeof mode === "string" && mode.trim() ? { mode: mode.trim() } : {}),
          }),
        });

        // Emit simulated steps concurrently
        let stepIdx = 0;
        const emitNextStep = async (): Promise<void> => {
          if (stepIdx >= SIMULATED_STEPS.length) return;
          const { step, label, at } = SIMULATED_STEPS[stepIdx++];
          const elapsed = Date.now() - startTime;
          const remaining = at - elapsed;
          if (remaining > 0) await wait(remaining);
          controller.enqueue(encodeChunk({ type: "agent_step", step, label }));
          return emitNextStep();
        };

        const [backendRes] = await Promise.all([backendPromise, emitNextStep()]);

        if (!backendRes.ok) {
          throw new Error(`Backend HTTP ${backendRes.status}`);
        }

        const raw = (await backendRes.json()) as BackendResponse;
        if (typeof raw?.error === "string" && raw.error.trim() && !raw?.answer) {
          controller.enqueue(
            encodeChunk({
              type: "error",
              message: sanitizeErrorMessage(raw.error),
              code: "BACKEND_ERROR",
            })
          );
          return;
        }

        if (typeof raw?.answer === "string" && raw.answer.trim()) {
          fullResponseText = raw.answer.trim();
        } else if (typeof raw === "string") {
          fullResponseText = raw as string;
        } else {
          fullResponseText = "Không tìm thấy câu trả lời.";
        }

        controller.enqueue(encodeChunk({ type: "text", delta: fullResponseText }));

        if (Array.isArray(raw?.sources) && raw.sources.length > 0) {
          controller.enqueue(encodeChunk({ type: "sources", sources: raw.sources }));
        }

        const structuredData: Record<string, unknown> = {};
        if (raw?.structured !== undefined) structuredData.structured = raw.structured;
        if (raw?.candidates !== undefined) structuredData.candidates = raw.candidates;
        if (raw?.person !== undefined) structuredData.person = raw.person;
        if (raw?.relationship !== undefined) structuredData.relationship = raw.relationship;
        if (raw?.reasoning_steps !== undefined) structuredData.reasoning_steps = raw.reasoning_steps;
        if (Object.keys(structuredData).length > 0) {
          controller.enqueue(encodeChunk({ type: "structured", data: structuredData }));
        }

        // ── Server persistence (logged-in + server-source sessions only), via the chat grant ──
        let finalSessionId = session_id ?? "unknown";
        if (chatGrant) {
          const allMessages: ChatMessage[] = [
            ...historyMessages.map((m) => ({
              role: m.role,
              content: m.content,
              timestamp: new Date().toISOString(),
            })),
            { role: "user" as const,      content: message,          timestamp: new Date().toISOString() },
            { role: "assistant" as const, content: fullResponseText, timestamp: new Date().toISOString() },
          ];
          const title = historyMessages.length === 0 ? message.slice(0, 80) : undefined;
          try {
            const saveRes = await fetch(
              `${BACKEND_INTERNAL_URL}/v1${chatSessionsEndpoints.internal}`,
              {
                method: "POST",
                headers: {
                  ...edgeHeadersFrom(request.headers),
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${chatGrant}`,
                },
                body: JSON.stringify({
                  ...(session_id && UUID_RE.test(session_id) ? { id: session_id } : {}),
                  messages: allMessages,
                  scratchpad: {},
                  ...(title ? { title } : {}),
                  session_source: SERVER_SESSION_SOURCE,
                }),
                cache: "no-store",
              },
            );
            if (saveRes.ok) {
              const saved = (await saveRes.json()) as { id?: string };
              finalSessionId = saved?.id ?? session_id ?? "unknown";
            } else {
              console.error({ status: saveRes.status }, "POST /api/chat persist failed");
            }
          } catch (error) {
            console.error({ error }, "POST /api/chat persist failed");
          }
        }

        controller.enqueue(encodeChunk({ type: "done", sessionId: finalSessionId }));
      } catch (error) {
        console.error({ error }, "POST /api/chat proxy error");
        controller.enqueue(
          encodeChunk({
            type: "error",
            message: DEFAULT_ERROR_MESSAGE,
            code: "BACKEND_ERROR",
          })
        );
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson",
      "Transfer-Encoding": "chunked",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
