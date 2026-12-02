"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AnswerMode, CandidatePerson, ChatMessage, StreamChunk, StructuredAnswerPayload } from "@/types/ai-advisor";
import { profileHref } from "@/lib/ai/structured";
import { candidateFollowUp, suggestionPersonId } from "@/components/chat/cards/format";
import AdvisorSidebar from "./components/AdvisorSidebar";
import Composer, { type ComposerHandle } from "./components/Composer";
import { AssistantMessage, ThinkingState, UserBubble, type ProgressStep } from "./components/MessageList";
import SessionHeader from "./components/SessionHeader";
import WelcomeState from "./components/WelcomeState";
import { normalizeForSearch } from "./lib/groupSessions";
import {
  supportsSessionActions,
  toSessionMeta,
  type ServerSessionRow,
  type SessionMeta,
  type SessionSource,
  type ThreadMessage,
} from "./types";

// ─────────────────────────────────────────────────────────────
// Device-only (legacy) sessions in localStorage: listed and deletable, never created anew.
// ─────────────────────────────────────────────────────────────

const LS_SESSION_INDEX = "ai_sessions";

function loadLocalSessionIndex(): SessionMeta[] {
  try {
    const raw = localStorage.getItem(LS_SESSION_INDEX);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Array<{ id: string; title: string; updatedAt: string; source?: string }>;
    return parsed
      .filter((s) => (s.source ?? "local") === "local" && typeof s.id === "string")
      .map((s) => ({ id: s.id, title: s.title || "Cuộc trò chuyện", updatedAt: s.updatedAt, source: "local" as const }));
  } catch {
    return [];
  }
}

function saveLocalSessionIndex(sessions: SessionMeta[]): void {
  try {
    const local = sessions
      .filter((s) => s.source === "local")
      .map(({ id, title, updatedAt }) => ({ id, title, updatedAt, source: "local" }));
    localStorage.setItem(LS_SESSION_INDEX, JSON.stringify(local));
  } catch (err) {
    console.error({ err }, "Failed to save local session index");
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
  } catch (err) {
    console.error({ err }, "Failed to save session messages");
  }
}

function deleteLocalSession(sessionId: string): void {
  try {
    localStorage.removeItem(`ai_session_${sessionId}`);
  } catch {
    // ignore
  }
}

// ─────────────────────────────────────────────────────────────

let keySeq = 0;
const nextKey = () => `m${Date.now().toString(36)}${(keySeq++).toString(36)}`;

function toThread(messages: ChatMessage[]): ThreadMessage[] {
  return messages
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map((m) => ({ ...m, key: nextKey() }));
}

/** Strip client-only flags before persisting device-only sessions. */
function toStored(messages: ThreadMessage[]): ChatMessage[] {
  return messages
    .filter((m) => !m.isError && !m.stopped)
    .map(({ role, content, timestamp, mode, structured }) => ({ role, content, timestamp, mode, structured }));
}

/** Optimistic rollback: put back only the affected row (re-inserted if it was removed). */
function restoreRow(list: SessionMeta[], row: SessionMeta): SessionMeta[] {
  return list.some((x) => x.id === row.id) ? list.map((x) => (x.id === row.id ? row : x)) : [...list, row];
}

/** Insert or replace `row` by id (never duplicates). */
function upsertRow(list: SessionMeta[], row: SessionMeta): SessionMeta[] {
  return [row, ...list.filter((x) => x.id !== row.id)];
}

/**
 * /api/chat persists the turn in `after()` (up to ~5s per call), so a refresh right after the
 * stream can miss it. Settle refreshes re-check; only the last one may drop the optimistic row.
 */
const SETTLE_REFRESH_MS = [1500, 7000] as const;

const DEFAULT_TITLE = "Trợ lý AI Tộc Phạm Phú";
const DESKTOP_QUERY = "(min-width: 768px)";
const NARROW_QUERY = "(max-width: 639px)";

function subscribeNarrow(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const mql = window.matchMedia(NARROW_QUERY);
  mql.addEventListener?.("change", onChange);
  return () => mql.removeEventListener?.("change", onChange);
}
const getNarrow = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(NARROW_QUERY).matches;

/** Composer placeholder; phone widths get a short one so it never cuts mid-word. */
function placeholderFor(empty: boolean, mode: AnswerMode, narrow: boolean): string {
  if (!empty) return "Hỏi tiếp...";
  if (mode === "lunar") return narrow ? "Hỏi về ngày âm lịch, ngày giỗ…" : "Hỏi về ngày âm lịch, ngày giỗ hay lễ của dòng họ…";
  return narrow ? "Hỏi về thành viên, dòng họ…" : "Hỏi về bất kỳ thành viên, sự kiện hoặc lịch sử tộc Phạm Phú...";
}

interface Props {
  serverSessions: ServerSessionRow[];
  firstName: string | null;
  /** From `/ai-advisor/{id}`: the conversation to open on load. */
  initialSessionId?: string;
}

const ADVISOR_PATH = "/ai-advisor";

/** Conversation id in `/ai-advisor/{id}`, or undefined on `/ai-advisor`. */
export function sessionIdFromPath(pathname: string): string | undefined {
  const m = /^\/ai-advisor\/([^/]+)\/?$/.exec(pathname);
  if (!m) return undefined;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return undefined;
  }
}

export function advisorPath(id: string | undefined): string {
  return id ? `${ADVISOR_PATH}/${encodeURIComponent(id)}` : ADVISOR_PATH;
}

/**
 * Keeps the address bar on the open conversation. Native history calls are synced into the
 * Next router without a server round trip; both URLs render the same page, so nothing remounts.
 */
function syncUrl(id: string | undefined, how: "push" | "replace") {
  const target = advisorPath(id);
  if (window.location.pathname === target) return;
  if (how === "push") window.history.pushState(null, "", target);
  else window.history.replaceState(null, "", target);
}

const loginHref = () => `/login?next=${encodeURIComponent(window.location.pathname)}`;

export default function AiAdvisorClient({ serverSessions, firstName, initialSessionId }: Props) {
  const [serverList, setServerList] = useState<SessionMeta[]>(() => serverSessions.map(toSessionMeta));
  const [localList, setLocalList] = useState<SessionMeta[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [activeId, setActiveId] = useState<string | undefined>();
  const [activeSource, setActiveSource] = useState<SessionSource>("server");
  const [draftTitle, setDraftTitle] = useState<string | null>(null);
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [mode, setMode] = useState<AnswerMode>("genealogy");
  const [thinking, setThinking] = useState(false);
  const [steps, setSteps] = useState<ProgressStep[]>([]);
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  /** Incremented per send and per conversation switch; a turn whose id is no longer current is stale. */
  const turnRef = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const listRequest = useRef(0);
  /** Optimistic rows for server sessions whose last turn may not be saved yet (id → row). */
  const pendingRows = useRef(new Map<string, SessionMeta>());
  const settleTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  /** Optimistic rows the user deleted before the server listed them; re-DELETEd when they appear. */
  const deletedPending = useRef(new Set<string>());
  const listParams = useRef({ query: "", archived: false });

  const narrow = useSyncExternalStore(subscribeNarrow, getNarrow, () => false);
  const revealing = messages.some((m) => m.revealing);
  const busy = thinking || revealing;
  // Capability is sticky: once any list response proves the backend supports pin/archive, an empty
  // or filtered list (last session archived, search with no hits) must not hide the archive view.
  const [canArchive, setCanArchive] = useState(() => serverSessions.some((s) => typeof s.pinned === "boolean"));

  // Device-only sessions are read once on mount (localStorage is client-only).
  // Read after hydration (a lazy initial state would mismatch the server render).
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      const local = loadLocalSessionIndex();
      if (!cancelled && local.length) setLocalList(local);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // ── Session list ────────────────────────────────────────────

  const refreshSessions = useCallback(async (q: string, archived: boolean, dropPendingId?: string) => {
    const id = ++listRequest.current;
    setListLoading(true);
    try {
      const params = new URLSearchParams();
      if (q.trim()) params.set("q", q.trim().slice(0, 100));
      if (archived) params.set("archived", "true");
      const qs = params.toString();
      const res = await fetch(`/api/chat/sessions${qs ? `?${qs}` : ""}`);
      if (res.status === 401) {
        window.location.href = loginHref();
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { sessions } = (await res.json()) as { sessions?: ServerSessionRow[] };
      const rows = sessions ?? [];
      if (rows.some((r) => typeof r.pinned === "boolean")) setCanArchive(true);
      const fetched = rows.map(toSessionMeta).filter((r) => {
        if (!deletedPending.current.has(r.id)) return true;
        // Saved late by after(), although the user already deleted it: delete it again.
        deletedPending.current.delete(r.id);
        void fetch(`/api/chat/sessions/${encodeURIComponent(r.id)}`, { method: "DELETE" }).catch(() => undefined);
        return false;
      });
      for (const r of rows) pendingRows.current.delete(r.id);
      // Last settle refresh still without the row: the save never happened, drop it.
      if (dropPendingId) pendingRows.current.delete(dropPendingId);
      if (id === listRequest.current) {
        const needle = normalizeForSearch(q);
        const keep = archived
          ? []
          : [...pendingRows.current.values()].filter((r) => !needle || normalizeForSearch(r.title).includes(needle));
        setServerList([...keep, ...fetched]);
      }
    } catch (err) {
      console.error({ err }, "Failed to refresh chat sessions");
    } finally {
      if (id === listRequest.current) setListLoading(false);
    }
  }, []);

  useEffect(() => {
    listParams.current = { query, archived: showArchived };
  }, [query, showArchived]);

  useEffect(() => {
    const timers = settleTimers.current;
    return () => timers.forEach(clearTimeout);
  }, []);

  // H1 on reload: with every session archived the SSR list is empty and proves nothing. Ask the
  // archived list once; any capable row there brings back "Đã lưu trữ".
  const initialEmpty = useRef(serverSessions.length === 0 && !canArchive);
  useEffect(() => {
    if (!initialEmpty.current) return;
    initialEmpty.current = false;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/chat/sessions?archived=true");
        if (!res.ok) return;
        const { sessions } = (await res.json()) as { sessions?: ServerSessionRow[] };
        if (!cancelled && (sessions ?? []).some((r) => typeof r.pinned === "boolean")) setCanArchive(true);
      } catch {
        // Old backend or offline: the archive view simply stays hidden.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Debounced server-side search (`?q=`) and archived view.
  const firstListRun = useRef(true);
  useEffect(() => {
    if (firstListRun.current) {
      firstListRun.current = false;
      return;
    }
    const t = setTimeout(() => void refreshSessions(query, showArchived), query ? 250 : 0);
    return () => clearTimeout(t);
  }, [query, showArchived, refreshSessions]);

  const visibleSessions = useMemo(() => {
    const needle = normalizeForSearch(query);
    const match = (s: SessionMeta) => !needle || normalizeForSearch(s.title).includes(needle);
    // Old backends ignore `q`, so filter server rows client-side only when they lack capabilities.
    const server = canArchive ? serverList : serverList.filter(match);
    const local = showArchived ? [] : localList.filter(match);
    return [...server, ...local].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }, [serverList, localList, query, showArchived, canArchive]);

  const activeSession = useMemo(
    () => [...serverList, ...localList].find((s) => s.id === activeId),
    [serverList, localList, activeId],
  );

  // ── Layout: Ctrl/Cmd K, drawer focus trap, autoscroll ───────

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (window.matchMedia(DESKTOP_QUERY).matches) {
          setSidebarCollapsed(false);
        } else {
          setDrawerOpen(true);
        }
        requestAnimationFrame(() => {
          // The drawer copy of the search box is the one on screen below 768px.
          const inputs = document.querySelectorAll<HTMLInputElement>('input[aria-label="Tìm cuộc trò chuyện"]');
          const visible = [...inputs].find((el) => el.offsetParent !== null) ?? searchRef.current;
          visible?.focus();
          visible?.select();
        });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!drawerOpen) return;
    const el = drawerRef.current;
    const previous = document.activeElement as HTMLElement | null;
    const focusables = () =>
      [
        ...(el?.querySelectorAll<HTMLElement>(
          "button, input, textarea, select, a[href], [tabindex]:not([tabindex='-1'])",
        ) ?? []),
      ].filter((n) => !n.hasAttribute("disabled") && n.getClientRects().length > 0);
    focusables()[0]?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setDrawerOpen(false);
      } else if (e.key === "Tab") {
        const items = focusables();
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    const mql = window.matchMedia(DESKTOP_QUERY);
    const onChange = () => mql.matches && setDrawerOpen(false);
    mql.addEventListener("change", onChange);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      mql.removeEventListener("change", onChange);
      document.body.style.overflow = prevOverflow;
      previous?.focus?.();
    };
  }, [drawerOpen]);

  const lastKey = messages[messages.length - 1]?.key;
  useEffect(() => {
    const el = scrollRef.current;
    el?.scrollTo?.({ top: el.scrollHeight, behavior: "smooth" });
  }, [lastKey, thinking, steps.length, revealing]);

  // ── Conversation ─────────────────────────────────────────────

  /**
   * Stop before any text arrived aborts the request (the turn is marked "Đã dừng", nothing is
   * persisted). Stop during the reveal finishes it at once: the server already saved the full turn,
   * so the full answer and its card are shown.
   */
  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setMessages((prev) => (prev.some((m) => m.revealing) ? prev.map((m) => (m.revealing ? { ...m, revealing: false } : m)) : prev));
  }, []);

  const onRevealDone = useCallback((key: string) => {
    setMessages((prev) => prev.map((m) => (m.key === key ? { ...m, revealing: false } : m)));
  }, []);

  const resetConversation = useCallback(() => {
    turnRef.current += 1; // any in-flight turn is now stale and must not touch the new thread
    abortRef.current?.abort();
    abortRef.current = null;
    setThinking(false);
    setSteps([]);
    setPicks({});
    setDraftTitle(null);
  }, []);

  const handleNew = useCallback((opts: { history?: "push" | "replace" | "none" } = {}) => {
    const how = opts.history ?? "push";
    if (how !== "none") syncUrl(undefined, how);
    resetConversation();
    setActiveId(undefined);
    setActiveSource("server");
    setMessages([]);
    setDrawerOpen(false);
    requestAnimationFrame(() => composerRef.current?.focus());
  }, [resetConversation]);

  const handleSelect = useCallback(
    async (s: SessionMeta, opts: { history?: "push" | "replace" | "none" } = {}) => {
      const how = opts.history ?? "push";
      if (how !== "none") syncUrl(s.id, how);
      resetConversation();
      setActiveId(s.id);
      setActiveSource(s.source);
      setDrawerOpen(false);
      if (s.source === "local") {
        setMessages(toThread(loadLocalMessages(s.id)));
        return;
      }
      setMessages([]);
      // resetConversation() bumped turnRef: a later select/new/send makes this load stale.
      const token = turnRef.current;
      const stale = () => turnRef.current !== token;
      try {
        const res = await fetch(`/api/chat/sessions/${encodeURIComponent(s.id)}`);
        if (stale()) return;
        if (res.status === 401) {
          window.location.href = loginHref();
          return;
        }
        if (res.status === 404 || res.status === 403) {
          // Deleted, or not this member's: back to a new conversation on /ai-advisor.
          syncUrl(undefined, "replace");
          setActiveId(undefined);
          setActiveSource("server");
          setNotice("Không tìm thấy cuộc trò chuyện này.");
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const { session } = (await res.json()) as { session: { messages?: ChatMessage[] } };
        if (stale()) return;
        const thread = toThread(Array.isArray(session?.messages) ? session.messages : []);
        setMessages(thread);
        const lastMode = [...thread].reverse().find((m) => m.role === "user" && m.mode)?.mode;
        if (lastMode) setMode(lastMode);
      } catch (err) {
        if (stale()) return;
        console.error({ err }, "Failed to load server session");
        setNotice("Không tải được cuộc trò chuyện. Vui lòng thử lại.");
      }
    },
    [resetConversation],
  );

  const send = useCallback(
    async (text: string, opts: { selectedPersonId?: string; regenerate?: boolean; mode?: AnswerMode } = {}) => {
      const message = text.trim();
      if (!message || busy) return;
      const answerMode = opts.mode ?? mode;
      const source: SessionSource = activeId ? activeSource : "server";
      const sessionId = activeId ?? crypto.randomUUID();

      // History sent upstream: everything before this turn (errors and stopped stubs excluded).
      let base = messages;
      if (opts.regenerate) {
        const lastUser = base.map((m) => m.role).lastIndexOf("user");
        base = lastUser >= 0 ? base.slice(0, lastUser + 1) : base;
      }
      const priorTurns = opts.regenerate ? base.slice(0, -1) : base;
      const history = priorTurns
        .filter((m) => !m.isError && !m.stopped)
        .map((m) => ({ role: m.role, content: m.content }));

      const userMsg: ThreadMessage = {
        key: nextKey(),
        role: "user",
        content: message,
        timestamp: new Date().toISOString(),
        mode: answerMode,
      };
      const withUser = opts.regenerate ? base : [...base, userMsg];
      setMessages(withUser);
      setThinking(true);
      setSteps([]);
      setNotice(null);
      if (!activeId) {
        // The new conversation gets its own URL; replace so Back leaves the advisor as before.
        syncUrl(sessionId, "replace");
        setActiveId(sessionId);
        setActiveSource(source);
        setDraftTitle(message.slice(0, 60));
      }

      const turn = ++turnRef.current;
      const stale = () => turnRef.current !== turn;
      const controller = new AbortController();
      abortRef.current = controller;
      let text_ = "";
      let structured: StructuredAnswerPayload | undefined;
      let errorMessage: string | null = null;

      try {
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            message,
            session_id: sessionId,
            session_source: source,
            messages: history,
            mode: answerMode,
            ...(opts.selectedPersonId ? { selected_person_id: opts.selectedPersonId } : {}),
            ...(opts.regenerate ? { regenerate: true } : {}),
          }),
        });
        if (res.status === 401) {
          window.location.href = loginHref();
          return;
        }
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        const handle = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed || stale()) return;
          let chunk: StreamChunk;
          try {
            chunk = JSON.parse(trimmed) as StreamChunk;
          } catch {
            return;
          }
          if (chunk.type === "agent_step") {
            setSteps((prev) => [...prev, { step: chunk.step, label: chunk.label || chunk.step }]);
          } else if (chunk.type === "text") {
            text_ += chunk.delta;
          } else if (chunk.type === "structured") {
            structured = chunk.payload;
          } else if (chunk.type === "error") {
            errorMessage = chunk.message;
          }
        };
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          lines.forEach(handle);
        }
        handle(buffer + decoder.decode());

        const now = new Date().toISOString();
        const reply: ThreadMessage = text_
          ? { key: nextKey(), role: "assistant", content: text_, timestamp: now, mode: answerMode, structured, revealing: true }
          : {
              key: nextKey(),
              role: "assistant",
              content: errorMessage ?? "Không nhận được câu trả lời. Vui lòng thử lại.",
              timestamp: now,
              isError: true,
            };
        if (stale()) return;
        const final = [...withUser, reply];
        setMessages(final);

        if (source === "local") {
          saveLocalMessages(sessionId, toStored(final));
          setLocalList((prev) => {
            const title = prev.find((s) => s.id === sessionId)?.title ?? message.slice(0, 60);
            const next = [{ id: sessionId, title, updatedAt: now, source: "local" as const }, ...prev.filter((s) => s.id !== sessionId)];
            saveLocalSessionIndex(next);
            return next;
          });
        } else {
          if (text_) {
            // Show the session now; the server saves it after the response finishes.
            const firstQuestion = final.find((m) => m.role === "user")?.content ?? message;
            // Registered before the refresh below can resolve (not inside a deferred state updater).
            const existing = serverList.find((s) => s.id === sessionId);
            const row: SessionMeta = existing
              ? { ...existing, updatedAt: now }
              : {
                  id: sessionId,
                  title: firstQuestion.slice(0, 60),
                  updatedAt: now,
                  source: "server",
                  // Only claim pin/archive support when the backend has proven it.
                  ...(canArchive ? { pinned: false, archived: false } : {}),
                };
            pendingRows.current.set(sessionId, row);
            if (!showArchived) {
              setServerList((prev) => upsertRow(prev, { ...(prev.find((s) => s.id === sessionId) ?? row), updatedAt: now }));
            }
            SETTLE_REFRESH_MS.forEach((delay, i) => {
              const last = i === SETTLE_REFRESH_MS.length - 1;
              const timer = setTimeout(() => {
                settleTimers.current.delete(timer);
                const { query: q, archived } = listParams.current;
                void refreshSessions(q, archived, last ? sessionId : undefined);
              }, delay);
              settleTimers.current.add(timer);
            });
          }
          void refreshSessions(query, showArchived);
        }
      } catch (err) {
        if (stale()) return; // user switched conversation: this turn's result belongs nowhere
        if (controller.signal.aborted) {
          // Stop before any text arrived: mark the turn, nothing is persisted (plan A7).
          setMessages((prev) => [
            ...prev,
            { key: nextKey(), role: "assistant", content: "", timestamp: new Date().toISOString(), stopped: true },
          ]);
        } else {
          console.error({ err }, "send failed");
          setMessages((prev) => [
            ...prev,
            {
              key: nextKey(),
              role: "assistant",
              content: "Có lỗi kết nối. Vui lòng thử lại.",
              timestamp: new Date().toISOString(),
              isError: true,
            },
          ]);
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        if (!stale()) {
          setThinking(false);
          setSteps([]);
        }
      }
    },
    [busy, mode, activeId, activeSource, messages, refreshSessions, query, showArchived, canArchive, serverList],
  );

  const regenerate = useCallback(() => {
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    if (lastUser) void send(lastUser.content, { regenerate: true, mode: lastUser.mode ?? mode });
  }, [messages, send, mode]);

  const pickCandidate = useCallback(
    (messageKey: string, c: CandidatePerson) => {
      setPicks((prev) => ({ ...prev, [messageKey]: c.person_id }));
      void send(candidateFollowUp(c), {
        selectedPersonId: profileHref(c.person_id) ? c.person_id : undefined,
      });
    },
    [send],
  );

  /** A follow-up chip about a person already resolved in that answer carries their id (no re-pick). */
  const pickSuggestion = useCallback(
    (m: ThreadMessage, suggestion: string) => {
      const id = suggestionPersonId((m.structured as StructuredAnswerPayload | undefined)?.data, suggestion);
      void send(suggestion, { selectedPersonId: id && profileHref(id) ? id : undefined });
    },
    [send],
  );

  /** Selected candidate per assistant message: a click in this view, or the follow-up that came next. */
  const selectedFor = useCallback(
    (index: number): string | null => {
      const m = messages[index];
      if (picks[m.key]) return picks[m.key];
      const next = messages[index + 1];
      const candidates = (m.structured as StructuredAnswerPayload | undefined)?.candidates;
      if (!next || next.role !== "user" || !Array.isArray(candidates)) return null;
      return candidates.find((c) => candidateFollowUp(c) === next.content)?.person_id ?? null;
    },
    [messages, picks],
  );

  // ── URL ↔ conversation ─────────────────────────────────────

  /** Session row for an id: listed (server or device), else a server row to fetch by id. */
  const metaFor = useCallback(
    (id: string): SessionMeta =>
      [...serverList, ...localList, ...loadLocalSessionIndex()].find((x) => x.id === id) ?? {
        id,
        title: "",
        updatedAt: new Date().toISOString(),
        source: "server",
      },
    [serverList, localList],
  );
  const metaForRef = useRef(metaFor);
  const selectRef = useRef(handleSelect);
  const newRef = useRef(handleNew);
  useEffect(() => {
    metaForRef.current = metaFor;
    selectRef.current = handleSelect;
    newRef.current = handleNew;
  });

  // Deep link: open `/ai-advisor/{id}` once on load (the URL is already right).
  const openedInitial = useRef(false);
  useEffect(() => {
    if (openedInitial.current || !initialSessionId) return;
    openedInitial.current = true;
    void selectRef.current(metaForRef.current(initialSessionId), { history: "none" });
  }, [initialSessionId]);

  // Back / Forward: show the conversation of the URL the browser returned to.
  useEffect(() => {
    const onPop = () => {
      const id = sessionIdFromPath(window.location.pathname);
      if (id) void selectRef.current(metaForRef.current(id), { history: "none" });
      else newRef.current({ history: "none" });
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // ── Session actions (optimistic, rolled back on failure) ─────

  const patchSession = useCallback(
    async (s: SessionMeta, patch: { title?: string; pinned?: boolean; archived?: boolean }, failMsg: string) => {
      const pending = pendingRows.current.get(s.id);
      if (pending) {
        if (patch.archived) pendingRows.current.delete(s.id);
        else pendingRows.current.set(s.id, { ...pending, ...patch });
      }
      setServerList((prev) => {
        const next = prev.map((x) => (x.id === s.id ? { ...x, ...patch } : x));
        // Archiving moves the row out of the current view.
        return patch.archived === undefined ? next : next.filter((x) => x.id !== s.id);
      });
      try {
        const res = await fetch(`/api/chat/sessions/${encodeURIComponent(s.id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (patch.pinned !== undefined) void refreshSessions(query, showArchived);
      } catch (err) {
        console.error({ err }, "PATCH chat session failed");
        setServerList((prev) => restoreRow(prev, s));
        setNotice(failMsg);
      }
    },
    [refreshSessions, query, showArchived],
  );

  const togglePin = useCallback(
    (s: SessionMeta) => {
      if (supportsSessionActions(s)) void patchSession(s, { pinned: !s.pinned }, "Không ghim được cuộc trò chuyện.");
    },
    [patchSession],
  );
  const rename = useCallback(
    (s: SessionMeta, title: string) => {
      if (supportsSessionActions(s)) void patchSession(s, { title }, "Không đổi tên được cuộc trò chuyện.");
    },
    [patchSession],
  );
  const toggleArchive = useCallback(
    (s: SessionMeta) => {
      if (supportsSessionActions(s)) {
        void patchSession(s, { archived: !s.archived }, "Không lưu trữ được cuộc trò chuyện.");
      }
    },
    [patchSession],
  );

  const remove = useCallback(
    async (s: SessionMeta) => {
      if (s.id === activeId) handleNew({ history: "replace" });
      if (s.source === "local") {
        deleteLocalSession(s.id);
        setLocalList((prev) => {
          const next = prev.filter((x) => x.id !== s.id);
          saveLocalSessionIndex(next);
          return next;
        });
        return;
      }
      // Not listed by the server yet: after() may still save it, so delete it again when it shows up.
      if (pendingRows.current.delete(s.id)) deletedPending.current.add(s.id);
      setServerList((prev) => prev.filter((x) => x.id !== s.id));
      try {
        const res = await fetch(`/api/chat/sessions/${encodeURIComponent(s.id)}`, { method: "DELETE" });
        if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        console.error({ err }, "DELETE chat session failed");
        setServerList((prev) => restoreRow(prev, s));
        setNotice("Không xóa được cuộc trò chuyện.");
      }
    },
    [activeId, handleNew],
  );

  const startRenameActive = useCallback(() => {
    if (!activeSession || !supportsSessionActions(activeSession)) return;
    if (!window.matchMedia(DESKTOP_QUERY).matches) setDrawerOpen(true);
    else setSidebarCollapsed(false);
    if (activeSession.archived !== showArchived) setShowArchived(!!activeSession.archived);
    setRenamingId(activeSession.id);
  }, [activeSession, showArchived]);

  // ── Render ───────────────────────────────────────────────────

  const sidebarProps = {
    sessions: visibleSessions,
    activeId,
    query,
    onQueryChange: setQuery,
    searchRef,
    showArchived,
    onToggleArchived: () => setShowArchived((v) => !v),
    canArchive,
    loading: listLoading,
    onSelect: handleSelect,
    onNew: () => handleNew(),
    onTogglePin: togglePin,
    onRename: rename,
    onToggleArchive: toggleArchive,
    onDelete: (s: SessionMeta) => void remove(s),
    renamingId,
    onRenamingChange: setRenamingId,
  };

  const lastAssistantIndex = messages.map((m) => m.role).lastIndexOf("assistant");
  const empty = messages.length === 0 && !thinking;
  const title = activeSession?.title ?? draftTitle ?? DEFAULT_TITLE;
  const composer = (
    <Composer
      ref={composerRef}
      mode={mode}
      onModeChange={setMode}
      onSend={(t) => void send(t)}
      onStop={stop}
      busy={busy}
      placeholder={placeholderFor(empty, mode, narrow)}
    />
  );

  return (
    <div className="flex min-h-0 flex-1 bg-rice-paper">
      {/* Desktop column */}
      {!sidebarCollapsed && (
        <aside className="hidden w-[280px] shrink-0 border-r border-altar-wood/10 bg-[#F1EBDF] md:block" aria-label="Thanh bên Trợ lý AI">
          <AdvisorSidebar {...sidebarProps} variant="column" onCollapse={() => setSidebarCollapsed(true)} />
        </aside>
      )}

      {/* Mobile drawer */}
      {drawerOpen && (
        <div className="fixed inset-0 z-[60] md:hidden" role="dialog" aria-modal="true" aria-label="Lịch sử trò chuyện">
          <button
            type="button"
            aria-label="Đóng"
            tabIndex={-1}
            className="absolute inset-0 bg-stone-900/40"
            onClick={() => setDrawerOpen(false)}
          />
          <div
            ref={drawerRef}
            className="absolute inset-y-0 left-0 w-[300px] max-w-[85vw] bg-[#F1EBDF] shadow-[8px_0_32px_rgba(28,25,23,0.18)]"
          >
            <AdvisorSidebar {...sidebarProps} variant="drawer" onCollapse={() => setDrawerOpen(false)} />
          </div>
        </div>
      )}

      <section className="flex min-w-0 flex-1 flex-col" aria-label="Trò chuyện">
        <SessionHeader
          title={title}
          session={activeSession}
          sidebarCollapsed={sidebarCollapsed}
          onOpenSidebar={() => setSidebarCollapsed(false)}
          onOpenDrawer={() => setDrawerOpen(true)}
          onTogglePin={() => activeSession && togglePin(activeSession)}
          onRename={startRenameActive}
          onToggleArchive={() => activeSession && toggleArchive(activeSession)}
          onDelete={() => activeSession && void remove(activeSession)}
        />

        {notice && (
          <div
            role="alert"
            className="mx-auto mb-2 flex w-[calc(100%-2rem)] max-w-[760px] items-center justify-between gap-3 rounded-xl border border-heritage-red/20 bg-heritage-red/[0.04] px-3.5 py-2 text-[13px] text-heritage-red"
          >
            {notice}
            <button type="button" onClick={() => setNotice(null)} className="font-semibold hover:underline">
              Đóng
            </button>
          </div>
        )}

        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
          {empty ? (
            <div className="flex min-h-full flex-col justify-center">
              <WelcomeState firstName={firstName} composer={composer} onSuggestion={(q) => void send(q)} />
            </div>
          ) : (
            <div className="mx-auto flex w-full max-w-[792px] flex-col gap-7 px-4 pb-6 pt-5" aria-live="polite">
              {messages.map((m, i) =>
                m.role === "user" ? (
                  <UserBubble key={m.key} content={m.content} />
                ) : (
                  <AssistantMessage
                    key={m.key}
                    message={m}
                    isLast={i === lastAssistantIndex && i === messages.length - 1}
                    busy={busy}
                    selectedCandidateId={selectedFor(i)}
                    onRevealDone={onRevealDone}
                    onRegenerate={regenerate}
                    onPickCandidate={(c) => pickCandidate(m.key, c)}
                    onPickSuggestion={(s) => pickSuggestion(m, s)}
                  />
                ),
              )}
              {thinking && <ThinkingState steps={steps} />}
            </div>
          )}
        </div>

        {!empty && (
          <div className="shrink-0 px-3 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:px-10">
            <div className="mx-auto flex w-full max-w-[760px] flex-col items-center gap-2">
              {composer}
              <p className="text-center text-[11.5px] text-stone-400">
                Trợ lý AI có thể mắc lỗi. Hãy xác minh thông tin quan trọng với Trưởng tộc.
              </p>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
