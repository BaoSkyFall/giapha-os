import { createHash, randomUUID } from "node:crypto";
import { chatSessionsEndpoints } from "@/lib/api/endpoints/admin";
import { BACKEND_INTERNAL_URL, edgeHeadersFrom, serverFetch } from "@/lib/api/server";
import { getUser } from "@/lib/auth/session";
import { parseStructured } from "@/lib/ai/structured";
import type {
  AgentStep,
  AnswerMode,
  ChatAppendBody,
  ChatAppendMessage,
  ChatAppendOp,
  ChatMessage,
  ChatRequestBody,
  StreamChunk,
  StructuredAnswerPayload,
} from "@/types/ai-advisor";
import {
  LEGACY_SERVER_SESSION_SOURCE,
  SERVER_SESSION_SOURCE,
} from "@/types/ai-advisor";
import { after, NextRequest } from "next/server";

const BACK_END_AI_URL = process.env.BACK_END_AI_URL ?? "http://localhost:5000";
/** Shared secret the AI service requires on /chat (its AI_CHAT_API_KEY). */
const AI_CHAT_API_KEY = process.env.AI_CHAT_API_KEY;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 45_000;
const DEFAULT_PERSIST_TIMEOUT_MS = 5_000;
/** Structured payloads above this size are not persisted (the backend drops them too). */
const MAX_PERSISTED_STRUCTURED_BYTES = 64 * 1024;
/** Backend append limit for a message's content. */
const MAX_PERSISTED_CONTENT_CHARS = 20_000;

/**
 * Progress labels shown while the AI service works. The service returns one JSON body (no token
 * streaming), so these are emitted only while the upstream request is in flight.
 */
const SIMULATED_STEPS: Array<{ step: AgentStep; label: string; at: number }> = [
  { step: "parsing",   label: "Đang phân tích câu hỏi...",         at: 0    },
  { step: "searching", label: "Truy vấn cơ sở dữ liệu gia phả...", at: 2500 },
  { step: "verifying", label: "Xác minh danh tính thành viên...",  at: 5000 },
  { step: "narrating", label: "Tổng hợp hồ sơ thành viên...",      at: 8000 },
];

function encodeChunk(chunk: StreamChunk): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(chunk) + "\n");
}

interface BackendResponse {
  answer?: string;
  sources?: string[];
  structured?: unknown;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function upstreamTimeoutMs(): number {
  const n = Number(process.env.AI_UPSTREAM_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_UPSTREAM_TIMEOUT_MS;
}

function persistTimeoutMs(): number {
  return Number(process.env.AI_PERSIST_TIMEOUT_MS) || DEFAULT_PERSIST_TIMEOUT_MS;
}

let warnedSaltUnset = false;

/**
 * `X-AI-User` = sha256(AI_USER_HASH_SALT + ":" + user.id), hex. Only sent when the salt is set:
 * without it the header is omitted (rag keys its rate limit on IP) and a warning is logged once
 * per server instance. Never hashes with an empty salt and never sends the raw id.
 */
function aiUserHeader(userId: string): Record<string, string> {
  const salt = process.env.AI_USER_HASH_SALT;
  if (!salt) {
    if (!warnedSaltUnset) {
      warnedSaltUnset = true;
      console.warn("AI_USER_HASH_SALT unset; X-AI-User omitted");
    }
    return {};
  }
  return { "X-AI-User": createHash("sha256").update(`${salt}:${userId}`).digest("hex") };
}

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

interface PersistInput {
  request: NextRequest;
  grant: string;
  /** UUID of the session to write (caller-supplied, or minted by the route for a new session). */
  sessionId: string;
  title: string | undefined;
  regenerate: boolean;
  mode: AnswerMode | undefined;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  userMessage: string;
  answer: string;
  structured: StructuredAnswerPayload | null;
}

/**
 * Saves the turn via `POST /internal/chat-sessions/append` (op "append", or "replace_last" for
 * regenerate with a 409 → "append" retry). When the backend has no append route yet (404/405) it
 * falls back once to the legacy full-array upsert. Each backend call is bounded by
 * AI_PERSIST_TIMEOUT_MS (default 5000). Throws on failure; the caller only logs.
 */
async function persistTurn(input: PersistInput): Promise<void> {
  const now = new Date().toISOString();
  let structured = input.structured;
  if (structured) {
    const size = JSON.stringify(structured).length;
    if (size > MAX_PERSISTED_STRUCTURED_BYTES) {
      console.warn({ size }, "POST /api/chat structured too large; persisting text only");
      structured = null;
    }
  }
  const userMsg: ChatAppendMessage = {
    role: "user",
    content: input.userMessage.slice(0, MAX_PERSISTED_CONTENT_CHARS),
    timestamp: now,
    ...(input.mode ? { mode: input.mode } : {}),
  };
  const assistantMsg: ChatAppendMessage = {
    role: "assistant",
    content: input.answer.slice(0, MAX_PERSISTED_CONTENT_CHARS),
    timestamp: now,
    ...(input.mode ? { mode: input.mode } : {}),
    ...(structured ? { structured } : {}),
  };
  const id = input.sessionId;
  const headers = {
    ...edgeHeadersFrom(input.request.headers),
    "Content-Type": "application/json",
    Authorization: `Bearer ${input.grant}`,
  };

  const post = (path: string, body: unknown) =>
    fetch(`${BACKEND_INTERNAL_URL}/v1${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(persistTimeoutMs()),
    });

  const append = (op: ChatAppendOp) => {
    const body: ChatAppendBody = {
      id,
      ...(input.title ? { title: input.title } : {}),
      op,
      messages: [userMsg, assistantMsg],
    };
    return post(chatSessionsEndpoints.append, body);
  };

  let res = await append(input.regenerate ? "replace_last" : "append");
  if (input.regenerate && res.status === 409) {
    res = await append("append");
  }
  if (res.status === 404 || res.status === 405) {
    console.warn({ status: res.status }, "POST /api/chat append fallback");
    const allMessages: ChatMessage[] = [
      ...input.history.map((m) => ({ role: m.role, content: m.content, timestamp: now })),
      { ...userMsg, timestamp: now },
      { ...assistantMsg, timestamp: now },
    ];
    res = await post(chatSessionsEndpoints.internal, {
      id,
      messages: allMessages,
      scratchpad: {},
      ...(input.title ? { title: input.title } : {}),
      session_source: SERVER_SESSION_SOURCE,
    });
  }
  if (!res.ok) {
    throw new Error(`persist HTTP ${res.status}`);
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

  let body: ChatRequestBody;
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
  } = body;

  if (typeof message !== "string" || !message.trim()) {
    return new Response(JSON.stringify({ error: "message is required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const mode: AnswerMode | undefined =
    body.mode === "genealogy" || body.mode === "lunar" ? body.mode : undefined;
  const selectedPersonId =
    typeof body.selected_person_id === "string" && UUID_RE.test(body.selected_person_id)
      ? body.selected_person_id
      : undefined;
  const regenerate = body.regenerate === true;
  // Role is decided server-side; rag clamps anything above member and trusts it only with the key.
  const role = user.role === "admin" ? "admin" : "member";

  // Persist only server-backed sessions ("server", or the legacy value still in browser localStorage).
  const persistToServer =
    session_source === SERVER_SESSION_SOURCE ||
    session_source === LEGACY_SERVER_SESSION_SOURCE;
  const chatGrant = persistToServer ? await mintChatGrant(session_id) : null;

  const upstream = new AbortController();
  let clientAborted = request.signal.aborted;
  const onClientAbort = () => {
    clientAborted = true;
    upstream.abort();
  };
  request.signal.addEventListener("abort", onClientAbort, { once: true });

  let streamClosed = false;

  // Persistence runs in `after()` so it survives the response ending on serverless (Vercel
  // Fluid). It is registered here, in the handler's request scope, and waits for the stream to
  // hand over the turn (or null when nothing should be saved).
  let handOverTurn: (turn: PersistInput | null) => void = () => {};
  const turnToPersist = new Promise<PersistInput | null>((resolve) => {
    handOverTurn = resolve;
  });
  if (chatGrant) {
    after(async () => {
      const turn = await turnToPersist;
      if (!turn) return;
      try {
        await persistTurn(turn);
      } catch (error) {
        // `done` is already out: log only, never send an error chunk after it.
        console.warn({ error }, "POST /api/chat persist failed");
      }
    });
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const safeEnqueue = (chunk: StreamChunk) => {
        if (streamClosed) return;
        try {
          controller.enqueue(encodeChunk(chunk));
        } catch {
          streamClosed = true;
        }
      };
      const safeClose = () => {
        if (streamClosed) return;
        streamClosed = true;
        try {
          controller.close();
        } catch {
          // already closed or errored
        }
      };

      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        upstream.abort();
      }, upstreamTimeoutMs());
      const stepTimers: ReturnType<typeof setTimeout>[] = [];

      try {
        if (clientAborted) throw new Error("client aborted");

        const upstreamPromise = fetch(`${BACK_END_AI_URL}/chat`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(AI_CHAT_API_KEY ? { "X-AI-Chat-Key": AI_CHAT_API_KEY } : {}),
            ...aiUserHeader(user.id),
          },
          body: JSON.stringify({
            question: message,
            ...(historyMessages.length > 0 ? { messages: historyMessages } : {}),
            role,
            ...(mode ? { mode } : {}),
            ...(selectedPersonId ? { selected_person_id: selectedPersonId } : {}),
            ...(regenerate ? { regenerate: true } : {}),
          }),
          signal: upstream.signal,
        });

        // Progress labels while the upstream request is in flight.
        let upstreamSettled = false;
        for (const { step, label, at } of SIMULATED_STEPS) {
          if (at <= 0) {
            safeEnqueue({ type: "agent_step", step, label });
          } else {
            stepTimers.push(
              setTimeout(() => {
                if (!upstreamSettled) safeEnqueue({ type: "agent_step", step, label });
              }, at),
            );
          }
        }

        let backendRes: Response;
        try {
          backendRes = await upstreamPromise;
        } finally {
          upstreamSettled = true;
          stepTimers.forEach(clearTimeout);
        }

        if (!backendRes.ok) {
          throw new Error(`Backend HTTP ${backendRes.status}`);
        }

        const raw = (await backendRes.json()) as BackendResponse | string;
        let answer: string;
        if (typeof raw === "string") {
          answer = raw;
        } else if (typeof raw?.answer === "string" && raw.answer.trim()) {
          answer = raw.answer.trim();
        } else {
          answer = "Không tìm thấy câu trả lời.";
        }
        // Invalid or unknown-version payloads are neither forwarded nor persisted.
        const structured =
          typeof raw === "object" && raw !== null ? parseStructured(raw.structured) : null;

        safeEnqueue({ type: "text", delta: answer });
        if (structured) safeEnqueue({ type: "structured", payload: structured });

        // Skip persistence when the user pressed Stop: an answer they never saw must not
        // appear on reopen. The partial text stays client-side for that view only.
        const shouldPersist = chatGrant !== null && !clientAborted && !request.signal.aborted;
        // The session id is fixed before saving (backend append/upsert create the row under a
        // caller-supplied UUID), so `done` can go out first and the UI never waits on NestJS.
        const persistId = shouldPersist
          ? session_id && UUID_RE.test(session_id)
            ? session_id
            : randomUUID()
          : undefined;
        safeEnqueue({ type: "done", sessionId: persistId ?? session_id ?? "unknown" });
        // Close now so the client's reader finishes; the save runs in `after()`.
        safeClose();

        if (chatGrant && persistId) {
          handOverTurn({
            request,
            grant: chatGrant,
            sessionId: persistId,
            title: historyMessages.length === 0 ? message.slice(0, 80) : undefined,
            regenerate,
            mode,
            history: historyMessages,
            userMessage: message,
            answer,
            structured,
          });
        }
      } catch (error) {
        if (clientAborted && !timedOut) {
          // Client went away (Stop / navigation): nothing to report.
        } else if (timedOut) {
          console.error({ timeoutMs: upstreamTimeoutMs() }, "POST /api/chat upstream timeout");
          safeEnqueue({
            type: "error",
            message: "Trợ lý AI phản hồi quá lâu. Vui lòng thử lại.",
            code: "UPSTREAM_TIMEOUT",
          });
        } else {
          console.error({ error }, "POST /api/chat proxy error");
          safeEnqueue({
            type: "error",
            message: "Có lỗi kết nối với trợ lý AI. Vui lòng thử lại.",
            code: "BACKEND_ERROR",
          });
        }
      } finally {
        // No-op if the turn was already handed over; otherwise nothing is saved.
        handOverTurn(null);
        clearTimeout(timeout);
        stepTimers.forEach(clearTimeout);
        request.signal.removeEventListener("abort", onClientAbort);
        safeClose();
      }
    },
    cancel() {
      streamClosed = true;
      clientAborted = true;
      upstream.abort();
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
