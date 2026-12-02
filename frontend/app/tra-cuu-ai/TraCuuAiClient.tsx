"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import Link from "next/link";
import {
  PanelLeft,
  Home,
  AlertTriangle,
  ArrowDown,
  Loader2,
  X,
  CheckCircle2,
} from "lucide-react";
import {
  LEGACY_SERVER_SESSION_SOURCE,
  SERVER_SESSION_SOURCE,
  type CandidatePerson,
  type ChatMessage,
  type ChatMessageData,
  type ChatSessionSource,
  type PersonDetail,
  type ProvenanceSource,
  type ReasoningStep,
  type RelationshipData,
  type ServerSessionMeta,
  type StreamChunk,
  type StructuredAnswerPayload,
} from "@/types/ai-advisor";
import Sidebar, { type SessionMeta, type SessionSource } from "./components/Sidebar";
import WelcomeState from "./components/WelcomeState";
import MessageBubble from "./components/MessageBubble";
import Composer from "./components/Composer";

interface Props {
  isAuthenticated: boolean;
  serverSessions: ServerSessionMeta[];
}

const LS_SESSION_INDEX = "ai_sessions";

function normalizeSessionSource(source?: ChatSessionSource): SessionSource {
  if (source === SERVER_SESSION_SOURCE || source === LEGACY_SERVER_SESSION_SOURCE) {
    return SERVER_SESSION_SOURCE;
  }
  return "local";
}

function loadLocalSessionIndex(): SessionMeta[] {
  try {
    const raw = localStorage.getItem(LS_SESSION_INDEX);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Array<
      Omit<SessionMeta, "source"> & { source?: ChatSessionSource }
    >;
    return parsed.map((s) => ({
      ...s,
      source: normalizeSessionSource(s.source),
    }));
  } catch {
    return [];
  }
}

function saveLocalSessionIndex(sessions: SessionMeta[]): void {
  try {
    const localOnly = sessions.filter((s) => s.source === "local");
    localStorage.setItem(LS_SESSION_INDEX, JSON.stringify(localOnly));
  } catch {
    // ignore storage errors
  }
}

function loadLocalMessages(sessionId: string): ChatMessage[] {
  try {
    const raw = localStorage.getItem(`ai_session_${sessionId}`);
    return raw ? (JSON.parse(raw) as ChatMessage[]) : [];
  } catch {
    return [];
  }
}

function saveLocalMessages(sessionId: string, messages: ChatMessage[]): void {
  try {
    localStorage.setItem(`ai_session_${sessionId}`, JSON.stringify(messages));
  } catch {
    // ignore storage errors
  }
}

function deleteLocalSession(sessionId: string): void {
  try {
    localStorage.removeItem(`ai_session_${sessionId}`);
  } catch {
    // ignore storage errors
  }
}

function redirectToLogin(): void {
  if (typeof window === "undefined") return;
  const currentPath = window.location.pathname || "/ai-advisor";
  window.location.href = `/login?next=${encodeURIComponent(currentPath)}`;
}

type RawStructuredChunk =
  | { type: "structured"; payload: StructuredAnswerPayload }
  | { type: "structured"; data: Record<string, unknown> };

function normalizeStructuredChunk(
  chunk: RawStructuredChunk
): StructuredAnswerPayload | undefined {
  if ("payload" in chunk && chunk.payload) {
    return chunk.payload;
  }
  if (!("data" in chunk) || !chunk.data || typeof chunk.data !== "object") {
    return undefined;
  }

  const rawData = chunk.data;
  const inner =
    rawData.structured && typeof rawData.structured === "object"
      ? (rawData.structured as Partial<StructuredAnswerPayload>)
      : {};

  const candidates =
    (inner.candidates as CandidatePerson[] | undefined) ??
    (Array.isArray(rawData.candidates)
      ? (rawData.candidates as CandidatePerson[])
      : undefined);

  const reasoningSteps =
    (inner.reasoning_steps as ReasoningStep[] | undefined) ??
    (Array.isArray(rawData.reasoning_steps)
      ? (rawData.reasoning_steps as ReasoningStep[])
      : undefined);

  const mergedData: ChatMessageData = {
    ...(inner.data ?? {}),
  };

  if (!mergedData.primary_person && rawData.person && typeof rawData.person === "object") {
    mergedData.primary_person = rawData.person as PersonDetail;
  }
  if (
    !mergedData.relationship &&
    rawData.relationship &&
    typeof rawData.relationship === "object"
  ) {
    mergedData.relationship = rawData.relationship as RelationshipData;
  }

  const inferredType: StructuredAnswerPayload["type"] =
    inner.type ??
    (candidates && candidates.length > 0
      ? "disambiguation"
      : mergedData.relationship
      ? "relationship"
      : mergedData.primary_person
      ? "person"
      : "answer");

  return {
    type: inferredType,
    message: inner.message ?? inner.answer ?? "",
    answer: inner.answer,
    data: Object.keys(mergedData).length > 0 ? mergedData : undefined,
    candidates,
    suggestions: inner.suggestions,
    reasoning_steps: reasoningSteps,
    verification_status: inner.verification_status,
    data_completeness: inner.data_completeness,
    missing_fields: inner.missing_fields,
    provenance: inner.provenance,
    reason_code: inner.reason_code,
    is_demo_data: inner.is_demo_data,
    sources: inner.sources,
    meta: inner.meta,
  };
}

export default function TraCuuAiClient({
  isAuthenticated,
  serverSessions,
}: Props) {
  const [sessions, setSessions] = useState<SessionMeta[]>(() =>
    serverSessions.map((s) => ({
      id: s.id,
      title: s.title ?? "Phiên tra cứu",
      updatedAt: s.updated_at,
      source: SERVER_SESSION_SOURCE,
    }))
  );
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>(
    undefined
  );
  const [activeSessionSource, setActiveSessionSource] = useState<SessionSource>(
    isAuthenticated ? SERVER_SESSION_SOURCE : "local"
  );
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [streamingContent, setStreamingContent] = useState<string>("");
  const [isThinking, setIsThinking] = useState(false);
  const [thinkingLabel, setThinkingLabel] = useState("Đang tra cứu gia phả...");
  const [hasError, setHasError] = useState(false);
  const [lastQuery, setLastQuery] = useState<{
    message: string;
    selectedPersonId?: string;
  } | null>(null);

  // FIX-02: 1-shot Disambiguation state
  const [resolvedPerson, setResolvedPerson] = useState<{
    id: string;
    full_name: string;
  } | null>(null);
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const isResolvingRef = useRef(false);

  // Sidebar states
  const [isDesktopSidebarOpen, setIsDesktopSidebarOpen] = useState(true);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);

  // Smart scroll states
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const [isNearBottom, setIsNearBottom] = useState(true);
  const shouldForceScrollRef = useRef(false);

  // Mobile keyboard visualViewport height sync
  const [viewportHeight, setViewportHeight] = useState<number | null>(null);

  // AbortController ref for request cancellation
  const abortControllerRef = useRef<AbortController | null>(null);

  // Correction report modal state
  const [reportingMessage, setReportingMessage] = useState<ChatMessage | null>(
    null
  );
  const [reportNote, setReportNote] = useState("");
  const [reportSubmitted, setReportSubmitted] = useState(false);

  // Sync visualViewport height on mobile keyboard open/close
  useEffect(() => {
    if (typeof window === "undefined" || !window.visualViewport) return;
    const vv = window.visualViewport;
    const handleResize = () => {
      setViewportHeight(vv.height);
    };
    vv.addEventListener("resize", handleResize);
    return () => vv.removeEventListener("resize", handleResize);
  }, []);

  // Merge server sessions + local sessions after mount (microtask avoids sync setState-in-effect)
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const localSessions = loadLocalSessionIndex().filter((s) => s.source === "local");
      const serverMetas: SessionMeta[] = serverSessions.map((s) => ({
        id: s.id,
        title: s.title ?? "Phiên tra cứu",
        updatedAt: s.updated_at,
        source: SERVER_SESSION_SOURCE,
      }));
      const serverIds = new Set(serverMetas.map((s) => s.id));
      const uniqueLocal = localSessions.filter((s) => !serverIds.has(s.id));
      setSessions([...serverMetas, ...uniqueLocal]);
    });
    return () => {
      cancelled = true;
    };
  }, [serverSessions]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = messagesContainerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  const handleContainerScroll = useCallback(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setIsNearBottom(distance <= 100);
  }, []);

  useEffect(() => {
    if (shouldForceScrollRef.current || isNearBottom) {
      scrollToBottom("smooth");
      shouldForceScrollRef.current = false;
    }
  }, [messages, streamingContent, isThinking, isNearBottom, scrollToBottom]);

  const refreshServerSessions = useCallback(async () => {
    try {
      const res = await fetch("/api/chat/sessions");
      if (res.status === 401) {
        redirectToLogin();
        return;
      }
      if (!res.ok) return;
      const { sessions: updated } = (await res.json()) as {
        sessions: ServerSessionMeta[];
      };
      setSessions((prev) => {
        const localSessions = prev.filter((s) => s.source === "local");
        const serverMetas: SessionMeta[] = (updated ?? []).map((s) => ({
          id: s.id,
          title: s.title ?? "Phiên tra cứu",
          updatedAt: s.updated_at,
          source: SERVER_SESSION_SOURCE,
        }));
        const serverIds = new Set(serverMetas.map((s) => s.id));
        const uniqueLocal = localSessions.filter((s) => !serverIds.has(s.id));
        return [...serverMetas, ...uniqueLocal];
      });
    } catch (err) {
      console.error({ err }, "Failed to refresh server sessions");
    }
  }, []);

  // Session management
  const handleNewSession = useCallback(() => {
    abortControllerRef.current?.abort();
    setActiveSessionId(undefined);
    setActiveSessionSource(isAuthenticated ? SERVER_SESSION_SOURCE : "local");
    setMessages([]);
    setHasError(false);
    setIsNearBottom(true);
    setResolvedPerson(null);
    setPendingQuestion(null);
    isResolvingRef.current = false;
  }, [isAuthenticated]);

  const handleSelectSession = useCallback(async (session: SessionMeta) => {
    abortControllerRef.current?.abort();
    setActiveSessionId(session.id);
    setActiveSessionSource(session.source);
    setHasError(false);
    setResolvedPerson(null);
    setPendingQuestion(null);
    isResolvingRef.current = false;
    shouldForceScrollRef.current = true;

    if (session.source === "local") {
      setMessages(loadLocalMessages(session.id));
    } else {
      try {
        const res = await fetch(`/api/chat/sessions/${encodeURIComponent(session.id)}`);
        if (res.status === 401) {
          redirectToLogin();
          return;
        }
        if (res.ok) {
          const { session: data } = (await res.json()) as {
            session: { messages: ChatMessage[] };
          };
          setMessages(data.messages ?? []);
        }
      } catch (err) {
        console.error({ err }, "Failed to load server session");
      }
    }
  }, []);

  const handleRenameSession = useCallback(
    async (session: SessionMeta, newTitle: string) => {
      const trimmedTitle = newTitle.trim().slice(0, 80);
      if (!trimmedTitle) return;

      // Guard: only allow rename when messages are loaded in state so history is never wiped
      if (session.id !== activeSessionId || messages.length === 0) {
        return;
      }

      if (session.source === "local") {
        setSessions((prev) => {
          const updated = prev.map((s) =>
            s.id === session.id ? { ...s, title: trimmedTitle } : s
          );
          saveLocalSessionIndex(updated);
          return updated;
        });
        return;
      }

      try {
        const res = await fetch("/api/v1/chat-sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            id: session.id,
            title: trimmedTitle,
            messages,
            scratchpad: {},
            session_source: SERVER_SESSION_SOURCE,
          }),
        });
        if (res.status === 401) {
          redirectToLogin();
          return;
        }
        if (res.ok) {
          setSessions((prev) =>
            prev.map((s) =>
              s.id === session.id ? { ...s, title: trimmedTitle } : s
            )
          );
        }
      } catch (err) {
        console.error({ err }, "Failed to rename server session");
      }
    },
    [activeSessionId, messages]
  );

  const handleDeleteSession = useCallback(
    async (session: SessionMeta, e: React.MouseEvent) => {
      e.stopPropagation();

      if (session.source === "local") {
        deleteLocalSession(session.id);
      } else {
        try {
          const res = await fetch(
            `/api/chat/sessions/${encodeURIComponent(session.id)}`,
            { method: "DELETE" }
          );
          if (res.status === 401) {
            redirectToLogin();
            return;
          }
        } catch (err) {
          console.error({ err }, "Failed to delete server session");
        }
      }

      setSessions((prev) => {
        const updated = prev.filter((s) => s.id !== session.id);
        saveLocalSessionIndex(updated);
        return updated;
      });

      if (activeSessionId === session.id) {
        setActiveSessionId(undefined);
        setMessages([]);
        setResolvedPerson(null);
        setPendingQuestion(null);
      }
    },
    [activeSessionId]
  );

  // Execute chat request
  const executeSend = useCallback(
    async (
      userMessage: string,
      options?: {
        selectedPersonId?: string;
        isDisambiguationResolution?: boolean;
      }
    ) => {
      const explicitPersonId = options?.selectedPersonId;
      const effectivePersonId = explicitPersonId ?? resolvedPerson?.id;

      if ((!userMessage.trim() && !effectivePersonId) || isThinking) return;

      if (!options?.isDisambiguationResolution && userMessage.trim()) {
        setPendingQuestion(userMessage.trim());
      }

      const sessionSource: SessionSource = activeSessionId
        ? activeSessionSource
        : isAuthenticated
        ? SERVER_SESSION_SOURCE
        : "local";

      const historySnapshot = messages.slice(-20).map((m) => ({
        role: m.role,
        content: m.content,
      }));

      const displayPrompt =
        userMessage.trim() || `Chọn thành viên tra cứu [${effectivePersonId}]`;
      const newUserMsg: ChatMessage = {
        role: "user",
        content: displayPrompt,
        timestamp: new Date().toISOString(),
      };

      const updatedWithUser = [...messages, newUserMsg];
      shouldForceScrollRef.current = true;
      setMessages(updatedWithUser);
      setIsThinking(true);
      setThinkingLabel("Đang tra cứu cây gia phả...");
      setHasError(false);
      setLastQuery({
        message: userMessage,
        selectedPersonId: effectivePersonId,
      });

      const currentSessionId = activeSessionId ?? crypto.randomUUID();
      if (!activeSessionId) {
        setActiveSessionId(currentSessionId);
        setActiveSessionSource(sessionSource);
      }

      let accumulatedText = "";
      let structuredResult: StructuredAnswerPayload | undefined;
      let streamedSources: Array<string | ProvenanceSource | Record<string, unknown>> | undefined;
      let resolvedSessionId = currentSessionId;
      let rafId: number | null = null;
      let dirtyStream = false;

      const flushStreamingPreview = () => {
        if (!dirtyStream) return;
        dirtyStream = false;
        setStreamingContent(accumulatedText);
      };

      const scheduleStreamingPreview = () => {
        dirtyStream = true;
        if (rafId !== null) return;
        if (
          typeof window !== "undefined" &&
          typeof window.requestAnimationFrame === "function"
        ) {
          rafId = window.requestAnimationFrame(() => {
            rafId = null;
            flushStreamingPreview();
          });
        } else {
          flushStreamingPreview();
        }
      };

      const fetchController = new AbortController();
      abortControllerRef.current = fetchController;
      const fetchTimeoutId = setTimeout(() => fetchController.abort(), 25_000);

      try {
        const response = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: fetchController.signal,
          body: JSON.stringify({
            message: userMessage,
            ...(effectivePersonId ? { selected_person_id: effectivePersonId } : {}),
            session_id: currentSessionId,
            messages: historySnapshot,
            session_source: sessionSource,
          }),
        });

        if (response.status === 401) {
          redirectToLogin();
          return;
        }

        if (!response.ok || !response.body) {
          throw new Error(`HTTP ${response.status}`);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        const processLine = (trimmed: string) => {
          let chunk:
            | StreamChunk
            | { type: "sources"; sources: Array<string | ProvenanceSource | Record<string, unknown>> }
            | { type: "structured"; data: Record<string, unknown> };
          try {
            chunk = JSON.parse(trimmed);
          } catch {
            return;
          }

          if (chunk.type === "agent_step") {
            setThinkingLabel(chunk.label);
          } else if (chunk.type === "text") {
            if (!structuredResult?.message) {
              accumulatedText += chunk.delta;
              scheduleStreamingPreview();
            }
          } else if (chunk.type === "sources") {
            if (Array.isArray(chunk.sources) && chunk.sources.length > 0) {
              streamedSources = chunk.sources;
            }
          } else if (chunk.type === "structured") {
            const normalized = normalizeStructuredChunk(chunk as RawStructuredChunk);
            if (normalized) {
              structuredResult = normalized;
              if (normalized.message) {
                accumulatedText = normalized.message;
                scheduleStreamingPreview();
              }
            }
          } else if (chunk.type === "done") {
            if (chunk.sessionId && chunk.sessionId !== "unknown") {
              resolvedSessionId = chunk.sessionId;
            }
          } else if (chunk.type === "error") {
            accumulatedText = chunk.message;
            setHasError(true);
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            processLine(trimmed);
          }
        }

        if (buffer.trim()) {
          processLine(buffer.trim());
        }

        if (rafId !== null && typeof window !== "undefined") {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        setStreamingContent("");

        if (accumulatedText) {
          const assistantMsg: ChatMessage = {
            role: "assistant",
            content: accumulatedText,
            timestamp: new Date().toISOString(),
            subject_id: effectivePersonId,
            response_type: structuredResult?.type,
            candidates: structuredResult?.candidates,
            suggestions: structuredResult?.suggestions,
            reasoning_steps: structuredResult?.reasoning_steps,
            data: structuredResult?.data,
            verification_status: structuredResult?.verification_status,
            data_completeness: structuredResult?.data_completeness,
            missing_fields: structuredResult?.missing_fields,
            provenance: structuredResult?.provenance,
            reason_code: structuredResult?.reason_code,
            is_demo_data: structuredResult?.is_demo_data,
            sources: structuredResult?.sources ?? streamedSources,
            meta: structuredResult?.meta,
          };

          const finalMessages = [...updatedWithUser, assistantMsg];
          setMessages(finalMessages);

          if (resolvedSessionId !== currentSessionId) {
            setActiveSessionId(resolvedSessionId);
          }

          if (sessionSource === "local") {
            saveLocalMessages(resolvedSessionId, finalMessages);
            setSessions((prev) => {
              const title =
                prev.find((s) => s.id === resolvedSessionId)?.title ??
                (userMessage.trim() || "Tra cứu gia phả").slice(0, 60);
              const meta: SessionMeta = {
                id: resolvedSessionId,
                title,
                updatedAt: new Date().toISOString(),
                source: "local",
              };
              const filtered = prev.filter((s) => s.id !== resolvedSessionId);
              const next = [meta, ...filtered];
              saveLocalSessionIndex(next);
              return next;
            });
          } else {
            await refreshServerSessions();
          }
        }
      } catch (error) {
        if (rafId !== null && typeof window !== "undefined") {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        setStreamingContent("");
        const isAbort =
          error instanceof DOMException && error.name === "AbortError";
        if (isAbort) {
          setMessages((prev) => [
            ...prev,
            {
              role: "assistant",
              content: accumulatedText || "Đã dừng tạo câu trả lời.",
              timestamp: new Date().toISOString(),
              verification_status: accumulatedText ? "partial" : "not_found",
            },
          ]);
        } else {
          setHasError(true);
          setMessages((prev) => [
            ...prev,
            {
              role: "assistant",
              content:
                "Không thể kết nối đến hệ thống tra cứu gia phả. Vui lòng kiểm tra kết nối và thử lại.",
              timestamp: new Date().toISOString(),
              response_type: "error",
            },
          ]);
        }
      } finally {
        clearTimeout(fetchTimeoutId);
        abortControllerRef.current = null;
        setStreamingContent("");
        setIsThinking(false);
      }
    },
    [
      isThinking,
      activeSessionId,
      activeSessionSource,
      isAuthenticated,
      messages,
      resolvedPerson,
      refreshServerSessions,
    ]
  );

  const handleCancel = useCallback(() => {
    abortControllerRef.current?.abort();
  }, []);

  const handleRegenerate = useCallback(() => {
    if (!lastQuery || isThinking) return;
    void executeSend(lastQuery.message, {
      selectedPersonId: lastQuery.selectedPersonId,
    });
  }, [lastQuery, isThinking, executeSend]);

  // FIX-02: 1-shot Disambiguation candidate selection
  const handleSelectCandidate = useCallback(
    async (candidate: CandidatePerson) => {
      if (isThinking || isResolvingRef.current) return;
      isResolvingRef.current = true;

      try {
        const confirmed = {
          id: candidate.person_id,
          full_name: candidate.display_name,
        };
        setResolvedPerson(confirmed);

        const lastUserMsg = [...messages]
          .reverse()
          .find((m) => m.role === "user")
          ?.content?.trim();
        const preservedQuestion =
          pendingQuestion?.trim() ||
          lastUserMsg ||
          `Tra cứu thông tin ${candidate.display_name}`;

        await executeSend(preservedQuestion, {
          selectedPersonId: candidate.person_id,
          isDisambiguationResolution: true,
        });
      } finally {
        isResolvingRef.current = false;
      }
    },
    [executeSend, isThinking, messages, pendingQuestion]
  );

  const handleSubmitReport = (e: React.FormEvent) => {
    e.preventDefault();
    if (!reportNote.trim()) return;
    try {
      const existing = JSON.parse(
        localStorage.getItem("ai_correction_reports") ?? "[]"
      ) as Array<Record<string, unknown>>;
      existing.push({
        note: reportNote.trim(),
        messageExcerpt: reportingMessage?.content.slice(0, 200),
        createdAt: new Date().toISOString(),
      });
      localStorage.setItem("ai_correction_reports", JSON.stringify(existing));
    } catch {
      // ignore storage errors
    }
    setReportSubmitted(true);
    setTimeout(() => {
      setReportingMessage(null);
      setReportNote("");
      setReportSubmitted(false);
    }, 1400);
  };

  const hasDemoBanner = messages.some((m) => m.is_demo_data === true);
  const canRenameActiveSession = Boolean(activeSessionId && messages.length > 0);

  return (
    <div
      className="flex w-full overflow-hidden bg-[#FAF8F3] text-[#292725]"
      style={{ height: viewportHeight ? `${viewportHeight}px` : "100dvh" }}
    >
      {/* Left Sidebar */}
      <Sidebar
        sessions={sessions}
        activeSessionId={activeSessionId}
        canRenameActiveSession={canRenameActiveSession}
        isDesktopOpen={isDesktopSidebarOpen}
        isMobileOpen={isMobileSidebarOpen}
        onCloseMobile={() => setIsMobileSidebarOpen(false)}
        onNewSession={handleNewSession}
        onSelectSession={handleSelectSession}
        onRenameSession={handleRenameSession}
        onDeleteSession={handleDeleteSession}
      />

      {/* Main Workspace */}
      <div className="flex-1 min-w-0 flex flex-col h-full overflow-hidden relative">
        {/* Minimal Workspace Header */}
        <header className="h-14 shrink-0 border-b border-[#E8E2D8] bg-[#FAF8F3] px-4 sm:px-6 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => {
                if (window.innerWidth < 1024) {
                  setIsMobileSidebarOpen(true);
                } else {
                  setIsDesktopSidebarOpen((prev) => !prev);
                }
              }}
              className="p-2 rounded-lg text-[#5C5750] hover:text-[#292725] hover:bg-[#F3EFE6] transition-colors"
              aria-label="Mở hoặc thu gọn thanh bên"
            >
              <PanelLeft className="w-5 h-5" />
            </button>
            <div className="min-w-0">
              <h1 className="font-serif font-bold text-base sm:text-lg text-[#292725] truncate">
                AI Tra cứu Gia phả Tộc Phạm Phú
              </h1>
            </div>
          </div>

          <Link
            href="/"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[13px] font-medium text-[#5C5750] hover:text-[#A91E22] hover:bg-[#F3EFE6] transition-colors shrink-0"
          >
            <Home className="w-4 h-4" />
            <span className="hidden sm:inline">Trang chủ</span>
          </Link>
        </header>

        {/* Demo data banner */}
        {hasDemoBanner && (
          <div className="shrink-0 bg-[#FBF6EA] border-b border-[#C99B35]/30 px-4 py-2 text-[13px] text-[#8F6A16] flex items-center justify-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>
              Một số kết quả đang sử dụng dữ liệu mẫu minh họa và chưa đối chiếu đầy đủ từ hồ sơ gốc.
            </span>
          </div>
        )}

        {/* Messages Scroll Container */}
        <div
          ref={messagesContainerRef}
          onScroll={handleContainerScroll}
          className="flex-1 min-h-0 overflow-y-auto px-4 sm:px-6 lg:px-8 py-6"
        >
          <div className="max-w-[900px] mx-auto w-full space-y-5">
            {messages.length === 0 && !isThinking ? (
              <WelcomeState onSelectQuery={(q) => void executeSend(q)} />
            ) : (
              messages.map((msg, idx) => {
                const isLastAssistant =
                  msg.role === "assistant" && idx === messages.length - 1;
                return (
                  <MessageBubble
                    key={`${msg.timestamp}-${idx}`}
                    message={msg}
                    isDisambiguating={isThinking}
                    onSelectCandidate={(c) => void handleSelectCandidate(c)}
                    onSelectSuggestion={(q) => void executeSend(q)}
                    onReportCorrection={(m) => setReportingMessage(m)}
                    onRegenerate={
                      isLastAssistant && lastQuery ? handleRegenerate : undefined
                    }
                  />
                );
              })
            )}

            {isThinking && streamingContent && (
              <MessageBubble
                message={{
                  role: "assistant",
                  content: streamingContent,
                  timestamp: "streaming",
                }}
                isStreaming
                isDisambiguating={isThinking}
                onSelectCandidate={(c) => void handleSelectCandidate(c)}
                onSelectSuggestion={(q) => void executeSend(q)}
                onReportCorrection={(m) => setReportingMessage(m)}
              />
            )}

            {isThinking && !streamingContent && (
              <div className="flex items-center gap-2.5 px-4 py-3 rounded-2xl bg-[#FFFFFF] border border-[#E8E2D8] text-[13px] sm:text-sm text-[#5C5750] w-fit">
                <Loader2 className="w-4 h-4 text-[#A91E22] animate-spin shrink-0" />
                <span>{thinkingLabel}</span>
              </div>
            )}
          </div>
        </div>

        {/* Floating Scroll-to-Bottom Button */}
        {!isNearBottom && messages.length > 0 && (
          <div className="absolute bottom-28 left-1/2 -translate-x-1/2 z-20">
            <button
              type="button"
              onClick={() => {
                shouldForceScrollRef.current = true;
                scrollToBottom("smooth");
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-[#292725] text-white text-[13px] font-medium shadow-md hover:bg-[#5C5750] transition-colors"
            >
              <ArrowDown className="w-3.5 h-3.5" />
              <span>Đến tin nhắn mới</span>
            </button>
          </div>
        )}

        {/* Composer */}
        <Composer
          isThinking={isThinking}
          hasError={hasError}
          resolvedPerson={resolvedPerson}
          onClearResolvedPerson={() => setResolvedPerson(null)}
          onSend={(q) => void executeSend(q)}
          onCancel={handleCancel}
          onRetry={handleRegenerate}
        />
      </div>

      {/* Report Correction Modal */}
      {reportingMessage && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#292725]/40">
          <div className="w-full max-w-md bg-[#FFFFFF] border border-[#E8E2D8] rounded-2xl shadow-xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-serif font-bold text-base text-[#292725]">
                Báo sửa thông tin gia phả
              </h3>
              <button
                type="button"
                onClick={() => setReportingMessage(null)}
                className="p-1 rounded-lg text-[#736C62] hover:text-[#292725] hover:bg-[#F3EFE6]"
                aria-label="Đóng"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {reportSubmitted ? (
              <div className="py-6 text-center space-y-2">
                <CheckCircle2 className="w-8 h-8 text-[#227C44] mx-auto" />
                <p className="text-sm font-medium text-[#292725]">
                  Đã ghi nhận góp ý sửa thông tin. Cảm ơn quý vị!
                </p>
              </div>
            ) : (
              <form onSubmit={handleSubmitReport} className="space-y-3">
                <p className="text-[13px] text-[#5C5750]">
                  Vui lòng mô tả nội dung cần đính chính (họ tên, năm sinh/mất, đời thứ hoặc quan hệ):
                </p>
                <textarea
                  rows={4}
                  required
                  value={reportNote}
                  onChange={(e) => setReportNote(e.target.value)}
                  placeholder="Ví dụ: Cụ Phạm Phú ... sinh năm ... thuộc đời thứ ..."
                  className="w-full rounded-xl bg-[#FAF8F3] border border-[#D6CEC0] p-3 text-sm text-[#292725] focus:outline-none focus:border-[#A91E22]"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setReportingMessage(null)}
                    className="px-3.5 py-2 rounded-lg text-[13px] font-medium text-[#5C5750] hover:bg-[#F3EFE6]"
                  >
                    Hủy
                  </button>
                  <button
                    type="submit"
                    className="px-4 py-2 rounded-lg text-[13px] font-semibold bg-[#A91E22] hover:bg-[#8C171B] text-white"
                  >
                    Gửi góp ý
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
