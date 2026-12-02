"use client";

import {
  formatDate,
  formatDateTime,
  formatDayDivider,
  formatRelative,
  formatTime,
  dayKey,
  lastWordInitial,
  formatPhone,
} from "@/lib/admin-chat-format";
import { apiFetch } from "@/lib/api/client";
import { adminChatHistoryEndpoints } from "@/lib/api/endpoints/admin";
import { errorMessage } from "@/lib/api/errors";
import type {
  ChatHistoryMember,
  ChatHistoryMemberSessions,
  ChatHistoryMembersPage,
  ChatHistorySessionDetail,
} from "@/types/admin-chat-history";
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  MessageCircle,
  MessagesSquare,
  MousePointerClick,
  Search,
  SearchX,
  Trash2,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import ChatMessageRenderer from "@/components/chat/ChatMessageRenderer";
import StructuredAnswer from "@/components/chat/cards/StructuredAnswer";

const PAGE_SIZE = 50;

interface Props {
  initialMemberId: string | null;
  initialSessionId: string | null;
}

/** Keep ?member=&session= in the URL without a server round trip (Next syncs useSearchParams). */
function syncUrl(member: string | null, session: string | null) {
  const params = new URLSearchParams(window.location.search);
  if (member) params.set("member", member);
  else params.delete("member");
  if (member && session) params.set("session", session);
  else params.delete("session");
  const qs = params.toString();
  window.history.replaceState(null, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
}

function memberName(m: { fullName: string | null; phone: string | null } | null | undefined) {
  return m?.fullName?.trim() || m?.phone || "Không rõ tên";
}

function EmptyState({
  icon,
  title,
  body,
}: {
  icon: ReactNode;
  title: string;
  body: ReactNode;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center">
      <div className="mb-3 flex size-[52px] items-center justify-center rounded-full bg-stone-100 text-stone-400">
        {icon}
      </div>
      <p className="text-[15px] font-semibold text-stone-800">{title}</p>
      <p className="mt-1 max-w-xs text-[13px] leading-relaxed text-stone-500">{body}</p>
    </div>
  );
}

function Spinner({ label }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-4 text-[13px] text-stone-500">
      <Loader2 className="size-4 animate-spin text-heritage-red" />
      {label}
    </div>
  );
}

export default function ChatHistoryClient({ initialMemberId, initialSessionId }: Props) {
  // ── Members list ───────────────────────────────────────────
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [members, setMembers] = useState<ChatHistoryMember[]>([]);
  const [total, setTotal] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [membersLoading, setMembersLoading] = useState(true);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const loadingMoreRef = useRef(false);
  /** Current search; a load-more response for an older query is dropped. */
  const queryRef = useRef("");
  const listRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const [reloadKey, setReloadKey] = useState(0);

  // ── Selection ──────────────────────────────────────────────
  const [memberId, setMemberId] = useState<string | null>(initialMemberId);
  const [sessionId, setSessionId] = useState<string | null>(initialSessionId);
  const [memberData, setMemberData] = useState<ChatHistoryMemberSessions | null>(null);
  const [memberLoading, setMemberLoading] = useState(false);
  const [memberError, setMemberError] = useState<string | null>(null);
  const [session, setSession] = useState<ChatHistorySessionDetail | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);

  // ── Delete ─────────────────────────────────────────────────
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Escape closes the delete dialog (unless a delete is in flight).
  useEffect(() => {
    if (!confirmOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !deleting) setConfirmOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmOpen, deleting]);

  // Debounce search → query (server-side search).
  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  // First page whenever the query changes.
  useEffect(() => {
    const ctrl = new AbortController();
    let active = true;
    queryRef.current = query;
    (async () => {
      setMembersLoading(true);
      setMembersError(null);
      setLoadMoreFailed(false);
      try {
        const page = await apiFetch<ChatHistoryMembersPage>(adminChatHistoryEndpoints.members, {
          query: { search: query, offset: 0, limit: PAGE_SIZE },
          signal: ctrl.signal,
        });
        if (!active) return;
        setMembers(page.items);
        setTotal(page.total);
        setNextOffset(page.nextOffset);
        listRef.current?.scrollTo({ top: 0 });
      } catch (err) {
        if (!active) return;
        setMembersError(errorMessage(err, "Không tải được danh sách thành viên."));
        setMembers([]);
        setTotal(0);
        setNextOffset(null);
      } finally {
        if (active) setMembersLoading(false);
      }
    })();
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [query, reloadKey]);

  const loadMore = useCallback(async () => {
    if (nextOffset === null || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreFailed(false);
    try {
      const page = await apiFetch<ChatHistoryMembersPage>(adminChatHistoryEndpoints.members, {
        query: { search: query, offset: nextOffset, limit: PAGE_SIZE },
      });
      if (queryRef.current !== query) return;
      setMembers((prev) => {
        const seen = new Set(prev.map((m) => m.userId));
        return [...prev, ...page.items.filter((m) => !seen.has(m.userId))];
      });
      setTotal(page.total);
      setNextOffset(page.nextOffset);
    } catch {
      if (queryRef.current === query) setLoadMoreFailed(true);
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [nextOffset, query]);

  // Infinite scroll: load the next page when the sentinel enters the list viewport.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || nextOffset === null || membersLoading) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadMore();
      },
      { root: listRef.current, rootMargin: "120px" },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [loadMore, nextOffset, membersLoading, loadingMore, loadMoreFailed]);

  // Sessions of the selected member (works even if that member is not in the loaded page).
  useEffect(() => {
    if (!memberId) return;
    let active = true;
    (async () => {
      setMemberLoading(true);
      setMemberError(null);
      setMemberData(null);
      try {
        const data = await apiFetch<ChatHistoryMemberSessions>(
          adminChatHistoryEndpoints.memberSessions(memberId),
        );
        if (active) setMemberData(data);
      } catch (err) {
        if (active) setMemberError(errorMessage(err, "Không tải được danh sách phiên chat."));
      } finally {
        if (active) setMemberLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [memberId]);

  // Selected session with messages.
  useEffect(() => {
    if (!sessionId) return;
    let active = true;
    (async () => {
      setSessionLoading(true);
      setSessionError(null);
      setSession(null);
      try {
        const data = await apiFetch<ChatHistorySessionDetail>(
          adminChatHistoryEndpoints.session(sessionId),
        );
        if (active) setSession(data);
      } catch (err) {
        if (active) setSessionError(errorMessage(err, "Không tải được phiên chat."));
      } finally {
        if (active) setSessionLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [sessionId]);

  const selectMember = (id: string | null) => {
    if (id === memberId) {
      setSessionId(null);
      setSession(null);
      syncUrl(id, null);
      return;
    }
    setMemberId(id);
    setMemberData(null);
    setSessionId(null);
    setSession(null);
    syncUrl(id, null);
  };

  const selectSession = (id: string | null) => {
    setSessionId(id);
    if (!id) setSession(null);
    syncUrl(memberId, id);
  };

  const handleDelete = async () => {
    if (!session) return;
    const deletedId = session.id;
    const ownerId = session.owner.userId;
    setDeleting(true);
    setDeleteError(null);
    try {
      await apiFetch(adminChatHistoryEndpoints.session(deletedId), { method: "DELETE" });
      const listed = members.find((m) => m.userId === ownerId);
      const remaining = Math.max(
        0,
        (memberData?.member.sessionCount ?? listed?.sessionCount ?? 1) - 1,
      );
      if (memberData) {
        setMemberData({
          member: { ...memberData.member, sessionCount: remaining },
          sessions: memberData.sessions.filter((s) => s.id !== deletedId),
        });
      }
      if (listed) {
        if (remaining === 0) {
          setMembers((prev) => prev.filter((m) => m.userId !== ownerId));
          setTotal((t) => Math.max(0, t - 1));
        } else {
          setMembers((prev) =>
            prev.map((m) => (m.userId === ownerId ? { ...m, sessionCount: remaining } : m)),
          );
        }
      }
      setConfirmOpen(false);
      setSession(null);
      setSessionId(null);
      if (remaining === 0) {
        setMemberId(null);
        setMemberData(null);
        syncUrl(null, null);
      } else {
        syncUrl(memberId, null);
      }
    } catch (err) {
      setDeleteError(errorMessage(err, "Không xóa được phiên chat."));
    } finally {
      setDeleting(false);
    }
  };

  // ── Rendering ──────────────────────────────────────────────
  const noMembersAtAll = !membersLoading && !membersError && total === 0 && query === "";
  const selectedMember = memberData?.member ?? members.find((m) => m.userId === memberId) ?? null;

  const panelClass =
    "flex-1 min-h-[520px] flex overflow-hidden bg-white rounded-2xl border border-stone-200 shadow-sm";

  if (noMembersAtAll && !memberId) {
    return (
      <div className={panelClass}>
        <EmptyState
          icon={<MessagesSquare className="size-6" />}
          title="Chưa có ai trò chuyện với AI"
          body="Khi thành viên đăng nhập và hỏi Trợ lý AI, lịch sử sẽ xuất hiện tại đây."
        />
      </div>
    );
  }

  return (
    <div className={panelClass}>
      {/* ── Column 1: members ─────────────────────────────── */}
      <section
        className={`${memberId ? "hidden lg:flex" : "flex"} w-full lg:w-72 xl:w-80 shrink-0 flex-col border-stone-200 lg:border-r min-h-0`}
      >
        <div className="px-4 pt-4 pb-3 border-b border-stone-200">
          <div className="flex items-center justify-between">
            <h2 className="text-[15px] font-semibold text-stone-900">Thành viên đã chat</h2>
            <span className="rounded-full bg-stone-100 px-2 py-0.5 text-xs font-medium text-stone-600">
              {total.toLocaleString("vi-VN")}
            </span>
          </div>
          <div className="relative mt-3">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-stone-400" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Tìm theo tên hoặc số điện thoại..."
              className="w-full rounded-lg border border-stone-200 bg-stone-50 py-2 pl-9 pr-3 text-sm text-stone-800 placeholder:text-stone-400 focus:border-heritage-red/50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-heritage-red/10"
            />
          </div>
        </div>

        <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto">
          {membersLoading ? (
            <Spinner label="Đang tải…" />
          ) : membersError ? (
            <div className="p-4 text-center text-sm text-stone-500">
              <p>{membersError}</p>
              <button
                type="button"
                onClick={() => setReloadKey((k) => k + 1)}
                className="mt-2 font-medium text-heritage-red hover:underline"
              >
                Thử lại
              </button>
            </div>
          ) : members.length === 0 && query === "" ? (
            <EmptyState
              icon={<MessagesSquare className="size-6" />}
              title="Chưa có ai trò chuyện với AI"
              body="Khi thành viên đăng nhập và hỏi Trợ lý AI, lịch sử sẽ xuất hiện tại đây."
            />
          ) : members.length === 0 ? (
            <EmptyState
              icon={<SearchX className="size-6" />}
              title="Không tìm thấy thành viên"
              body={
                <>
                  Không có thành viên nào đã chat khớp với “{query}”. Thử tên hoặc số điện thoại
                  khác.
                </>
              }
            />
          ) : (
            <ul>
              {members.map((m) => {
                const selected = m.userId === memberId;
                return (
                  <li key={m.userId}>
                    <button
                      type="button"
                      onClick={() => selectMember(m.userId)}
                      className={`flex w-full items-center gap-3 border-l-[3px] px-4 py-3 text-left transition-colors ${
                        selected
                          ? "border-heritage-red bg-heritage-red/[0.06]"
                          : "border-transparent hover:bg-stone-50"
                      }`}
                    >
                      <span
                        className={`flex size-9 shrink-0 items-center justify-center rounded-full text-sm font-semibold ${
                          selected ? "bg-heritage-red text-white" : "bg-[#F3E8E8] text-heritage-red"
                        }`}
                      >
                        {lastWordInitial(m.fullName)}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-stone-900">
                          {memberName(m)}
                        </span>
                        <span className="block truncate text-xs text-stone-500">
                          {formatPhone(m.phone)}
                        </span>
                      </span>
                      <span className="flex shrink-0 flex-col items-end gap-1">
                        <span className="text-[11px] text-stone-400">
                          {formatRelative(m.lastChatAt)}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                            selected ? "bg-heritage-red text-white" : "bg-stone-100 text-stone-600"
                          }`}
                        >
                          {m.sessionCount} phiên
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {!membersLoading && nextOffset !== null && (
            <div ref={loadMoreFailed ? undefined : sentinelRef}>
              {loadingMore && <Spinner label="Đang tải thêm…" />}
              {loadMoreFailed && !loadingMore && (
                <div className="flex items-center justify-center gap-2 px-4 py-3 text-xs text-stone-500">
                  Không tải thêm được.
                  <button
                    type="button"
                    onClick={loadMore}
                    className="font-medium text-heritage-red hover:underline"
                  >
                    Thử lại
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* ── Column 2: sessions ────────────────────────────── */}
      <section
        className={`${memberId && !sessionId ? "flex" : "hidden lg:flex"} w-full lg:w-64 xl:w-[300px] shrink-0 flex-col bg-[#FCFBFA] border-stone-200 lg:border-r min-h-0`}
      >
        {!memberId ? (
          <EmptyState
            icon={<MousePointerClick className="size-6" />}
            title="Chọn một phiên để xem"
            body="Chọn thành viên ở cột bên trái, sau đó chọn một phiên chat để đọc hội thoại."
          />
        ) : (
          <>
            <div className="px-4 pt-4 pb-3 border-b border-stone-200">
              <button
                type="button"
                onClick={() => selectMember(null)}
                className="mb-2 flex items-center gap-0.5 text-sm font-medium text-heritage-red lg:hidden"
              >
                <ChevronLeft className="size-4" />
                Thành viên
              </button>
              <h2 className="truncate text-[15px] font-semibold text-stone-900">
                {selectedMember ? memberName(selectedMember) : "…"}
              </h2>
              <p className="mt-0.5 truncate text-xs text-stone-500">
                {selectedMember
                  ? `${formatPhone(selectedMember.phone)} · ${selectedMember.sessionCount} phiên chat`
                  : " "}
              </p>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2">
              {memberLoading ? (
                <Spinner label="Đang tải…" />
              ) : memberError ? (
                <p className="p-3 text-center text-sm text-stone-500">{memberError}</p>
              ) : memberData && memberData.sessions.length === 0 ? (
                <p className="p-3 text-center text-sm text-stone-500">Chưa có phiên chat nào.</p>
              ) : (
                memberData?.sessions.map((s) => {
                  const selected = s.id === sessionId;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => selectSession(s.id)}
                      className={`flex w-full items-center gap-2 rounded-xl border p-3 text-left transition-all ${
                        selected
                          ? "border-heritage-red bg-white shadow-sm"
                          : "border-stone-200 bg-white/60 hover:bg-white hover:border-stone-300"
                      }`}
                    >
                      <span className="min-w-0 flex-1">
                        <span
                          className={`line-clamp-2 text-[13px] leading-snug ${
                            selected ? "font-semibold text-heritage-red" : "font-medium text-stone-800"
                          }`}
                        >
                          {s.title?.trim() || "Phiên chưa có tiêu đề"}
                        </span>
                        <span className="mt-1.5 flex items-center gap-1 text-[11px] text-stone-500">
                          <MessageCircle className="size-3 shrink-0" />
                          <span className="truncate">
                            {s.messageCount} tin nhắn · {formatDate(s.updatedAt)} ·{" "}
                            {formatTime(s.updatedAt)}
                          </span>
                        </span>
                      </span>
                      <ChevronRight className="size-4 shrink-0 text-stone-300 lg:hidden" />
                    </button>
                  );
                })
              )}
            </div>
          </>
        )}
      </section>

      {/* ── Column 3: conversation ────────────────────────── */}
      <section
        className={`${sessionId ? "flex" : "hidden lg:flex"} min-w-0 flex-1 flex-col min-h-0`}
      >
        {!sessionId ? (
          <EmptyState
            icon={<MessagesSquare className="size-6" />}
            title="Chọn một phiên để xem"
            body="Chọn thành viên ở cột bên trái, sau đó chọn một phiên chat để đọc hội thoại."
          />
        ) : sessionLoading ? (
          <Spinner label="Đang tải hội thoại…" />
        ) : sessionError || !session ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-sm text-stone-500">
            <p>{sessionError ?? "Không tìm thấy phiên chat."}</p>
            <button
              type="button"
              onClick={() => selectSession(null)}
              className="font-medium text-heritage-red hover:underline"
            >
              Quay lại
            </button>
          </div>
        ) : (
          <>
            <div className="flex items-start gap-3 border-b border-stone-200 px-4 py-3 sm:px-5">
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => selectSession(null)}
                  className="mb-1.5 flex items-center gap-0.5 text-sm font-medium text-heritage-red lg:hidden"
                >
                  <ChevronLeft className="size-4" />
                  Phiên chat
                </button>
                <h2 className="line-clamp-2 font-serif text-base font-semibold text-stone-900">
                  {session.title?.trim() || "Phiên chưa có tiêu đề"}
                </h2>
                <p className="mt-0.5 text-xs text-stone-500">
                  Tạo {formatDateTime(session.createdAt)} · Cập nhật{" "}
                  {dayKey(session.updatedAt) === dayKey(session.createdAt)
                    ? formatTime(session.updatedAt)
                    : formatDateTime(session.updatedAt)}{" "}
                  · {session.messages.length} tin nhắn
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setDeleteError(null);
                  setConfirmOpen(true);
                }}
                aria-label="Xóa phiên"
                className="flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-heritage-red/40 text-sm font-medium text-heritage-red transition-colors hover:bg-heritage-red/5 size-[38px] lg:size-auto lg:px-3 lg:py-1.5"
              >
                <Trash2 className="size-4" />
                <span className="hidden lg:inline">Xóa phiên</span>
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto bg-[#FAFAF9] px-4 py-5 sm:px-6">
              {session.messages.length === 0 ? (
                <p className="py-10 text-center text-sm text-stone-500">Phiên chat trống.</p>
              ) : (
                <div className="space-y-4">
                  {session.messages.map((msg, i) => {
                    const prev = session.messages[i - 1];
                    const showDivider =
                      !!msg.timestamp &&
                      (!prev?.timestamp || dayKey(prev.timestamp) !== dayKey(msg.timestamp));
                    return (
                      <Fragment key={i}>
                        {showDivider && msg.timestamp && (
                          <div className="flex justify-center">
                            <span className="rounded-full border border-stone-200 bg-white px-3 py-1 text-[11px] font-medium text-stone-500">
                              {formatDayDivider(msg.timestamp)}
                            </span>
                          </div>
                        )}
                        {msg.role === "user" ? (
                          <div className="flex flex-col items-end">
                            <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-[14px] rounded-br-[4px] bg-heritage-red px-3.5 py-2.5 text-sm leading-relaxed text-white sm:max-w-[70%]">
                              {msg.content}
                            </div>
                            {msg.timestamp && (
                              <span className="mt-1 text-[11px] text-stone-400">
                                {formatTime(msg.timestamp)}
                              </span>
                            )}
                          </div>
                        ) : (
                          <div className="flex items-start gap-2.5">
                            <span className="flex size-[30px] shrink-0 items-center justify-center rounded-full bg-heritage-red text-[11px] font-bold text-white">
                              AI
                            </span>
                            <div className="flex min-w-0 max-w-[85%] flex-col items-start sm:max-w-[75%]">
                              <div className="flex w-full flex-col gap-3 rounded-[14px] rounded-tl-[4px] border border-stone-200 bg-white px-3.5 py-2.5 text-sm leading-relaxed text-stone-800">
                                {msg.content && <ChatMessageRenderer content={msg.content} />}
                                {msg.structured !== undefined && (
                                  <StructuredAnswer payload={msg.structured} content={msg.content} readOnly />
                                )}
                              </div>
                              {msg.timestamp && (
                                <span className="mt-1 text-[11px] text-stone-400">
                                  {formatTime(msg.timestamp)}
                                </span>
                              )}
                            </div>
                          </div>
                        )}
                      </Fragment>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </section>

      {/* ── Delete confirm dialog ─────────────────────────── */}
      {confirmOpen && session && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-stone-900/40 p-4"
          onClick={() => !deleting && setConfirmOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-session-title"
            className="w-full max-w-[440px] rounded-2xl bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex size-12 items-center justify-center rounded-full bg-heritage-red/10 text-heritage-red">
              <Trash2 className="size-5" />
            </div>
            <h3 id="delete-session-title" className="font-serif text-xl font-bold text-stone-900">
              Xóa phiên chat này?
            </h3>
            <p className="mt-2 text-sm leading-relaxed text-stone-600">
              Phiên “{session.title?.trim() || "Phiên chưa có tiêu đề"}” của{" "}
              {memberName(session.owner)} ({session.messages.length} tin nhắn) sẽ bị xóa vĩnh
              viễn, kể cả ở phía thành viên. Không thể hoàn tác.
            </p>
            {deleteError && <p className="mt-3 text-sm text-heritage-red">{deleteError}</p>}
            <div className="mt-6 flex justify-end gap-2">
              <button
                type="button"
                autoFocus
                disabled={deleting}
                onClick={() => setConfirmOpen(false)}
                className="rounded-lg border border-stone-200 px-4 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-50"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={handleDelete}
                className="flex items-center gap-1.5 rounded-lg bg-heritage-red px-4 py-2 text-sm font-medium text-white hover:bg-heritage-red-dark disabled:opacity-70"
              >
                {deleting ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Trash2 className="size-4" />
                )}
                Xóa vĩnh viễn
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
