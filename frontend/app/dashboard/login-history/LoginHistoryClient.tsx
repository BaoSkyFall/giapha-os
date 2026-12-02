"use client";

import { useUser } from "@/components/UserProvider";
import { formatDateTime } from "@/lib/admin-chat-format";
import { apiFetch } from "@/lib/api/client";
import { adminLoginHistoryEndpoints } from "@/lib/api/endpoints/admin";
import { errorMessage } from "@/lib/api/errors";
import { adminActionText, failureReasonLabel, methodLabel } from "@/lib/login-history-format";
import { describeUserAgent } from "@/lib/user-agent";
import type { LoginEventRow, LoginEventsPage } from "@/types/admin-login-history";
import { Loader2, MousePointerClick, Search, SearchX } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import AccountDetailPanel from "./AccountDetailPanel";

const PAGE_SIZE = 50;

interface Props {
  initialUserId: string | null;
}

/** Keep ?user= in the URL without a server round trip. */
function syncUrl(userId: string | null) {
  const params = new URLSearchParams(window.location.search);
  if (userId) params.set("user", userId);
  else params.delete("user");
  const qs = params.toString();
  window.history.replaceState(null, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
}

function Result({ ev }: { ev: LoginEventRow }) {
  if (ev.eventType === "login_success") {
    return <span className="font-medium text-emerald-700">Thành công</span>;
  }
  return (
    <span className="font-medium text-heritage-red">{failureReasonLabel(ev.failureReason)}</span>
  );
}

function Account({ ev }: { ev: LoginEventRow }) {
  if (ev.user) {
    return (
      <>
        <span className="font-medium text-stone-800">
          {ev.user.fullName?.trim() || "Không rõ tên"}
        </span>
        <span className="block text-xs text-stone-500">
          {ev.user.phone ?? ev.phoneNumber ?? ""}
        </span>
      </>
    );
  }
  return (
    <>
      <span className="text-stone-500">Chưa có tài khoản</span>
      <span className="block text-xs text-stone-500">{ev.phoneNumber ?? "—"}</span>
    </>
  );
}

function EmptyState({ icon, title, body }: { icon: ReactNode; title: string; body: ReactNode }) {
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

export default function LoginHistoryClient({ initialUserId }: Props) {
  const { user: sessionUser } = useUser();
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [result, setResult] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [items, setItems] = useState<LoginEventRow[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const loadingMoreRef = useRef(false);
  const filterKeyRef = useRef("");
  const [reloadKey, setReloadKey] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(initialUserId);

  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  const filterKey = `${query}|${result}|${from}|${to}`;

  useEffect(() => {
    const ctrl = new AbortController();
    let active = true;
    filterKeyRef.current = filterKey;
    (async () => {
      setLoading(true);
      setError(null);
      setLoadMoreError(null);
      try {
        const page = await apiFetch<LoginEventsPage>(adminLoginHistoryEndpoints.events, {
          query: { search: query, result, from, to, offset: 0, limit: PAGE_SIZE },
          signal: ctrl.signal,
        });
        if (!active) return;
        setItems(page.items);
        setNextOffset(page.nextOffset);
        setTruncated(page.truncated);
      } catch (err) {
        if (!active) return;
        setError(errorMessage(err, "Không tải được lịch sử đăng nhập."));
        setItems([]);
        setNextOffset(null);
        setTruncated(false);
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
      ctrl.abort();
    };
    // filterKey encodes query/result/from/to
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, reloadKey]);

  const loadMore = useCallback(async () => {
    if (nextOffset === null || loadingMoreRef.current) return;
    const key = filterKey;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await apiFetch<LoginEventsPage>(adminLoginHistoryEndpoints.events, {
        query: { search: query, result, from, to, offset: nextOffset, limit: PAGE_SIZE },
      });
      if (filterKeyRef.current !== key) return;
      setItems((prev) => {
        const seen = new Set(prev.map((e) => e.id));
        return [...prev, ...page.items.filter((e) => !seen.has(e.id))];
      });
      setNextOffset(page.nextOffset);
      setTruncated(page.truncated);
    } catch (err) {
      if (filterKeyRef.current === key) {
        setLoadMoreError(errorMessage(err, "Không tải thêm được."));
      }
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [nextOffset, filterKey, query, result, from, to]);

  const select = (id: string | null) => {
    setSelectedId(id);
    syncUrl(id);
  };

  const hasFilters = query !== "" || result !== "" || from !== "" || to !== "";

  const inputClass =
    "rounded-lg border border-stone-200 bg-stone-50 px-3 py-2 text-sm text-stone-800 focus:border-heritage-red/50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-heritage-red/10";

  /** Account id when the row can open the detail panel (account-less rows cannot). */
  const openId = (ev: LoginEventRow) =>
    ev.eventType !== "audit_dropped" && ev.user ? ev.user.id : null;

  return (
    <div className="flex-1 min-h-[520px] flex overflow-hidden rounded-2xl border border-stone-200 bg-white/60 shadow-sm backdrop-blur-xl">
      {/* ── Feed ──────────────────────────────────────────── */}
      <section
        className={`${selectedId ? "hidden lg:flex" : "flex"} min-h-0 min-w-0 flex-1 flex-col`}
      >
        <div className="flex flex-wrap items-end gap-3 border-b border-stone-200 px-4 py-3">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-stone-400" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Tìm theo tên hoặc số điện thoại..."
              className={`${inputClass} w-full pl-9`}
            />
          </div>
          <select
            value={result}
            onChange={(e) => setResult(e.target.value)}
            aria-label="Kết quả"
            className={inputClass}
          >
            <option value="">Tất cả kết quả</option>
            <option value="success">Thành công</option>
            <option value="failed">Thất bại</option>
            <option value="admin">Thao tác quản trị</option>
          </select>
          <label className="flex items-center gap-1.5 text-xs text-stone-500">
            Từ
            <input
              type="date"
              value={from}
              max={to || undefined}
              onChange={(e) => setFrom(e.target.value)}
              className={inputClass}
            />
          </label>
          <label className="flex items-center gap-1.5 text-xs text-stone-500">
            Đến
            <input
              type="date"
              value={to}
              min={from || undefined}
              onChange={(e) => setTo(e.target.value)}
              className={inputClass}
            />
          </label>
        </div>

        {truncated && (
          <p className="border-b border-stone-200 bg-amber-50 px-4 py-2 text-xs text-amber-800">
            Kết quả tên bị giới hạn. Hãy nhập từ khóa cụ thể hơn để thu hẹp.
          </p>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-[13px] text-stone-500">
              <Loader2 className="size-4 animate-spin text-heritage-red" />
              Đang tải…
            </div>
          ) : error ? (
            <div className="p-6 text-center text-sm text-stone-500">
              <p>{error}</p>
              <button
                type="button"
                onClick={() => setReloadKey((k) => k + 1)}
                className="mt-2 font-medium text-heritage-red hover:underline"
              >
                Thử lại
              </button>
            </div>
          ) : items.length === 0 ? (
            <EmptyState
              icon={
                hasFilters ? (
                  <SearchX className="size-6" />
                ) : (
                  <MousePointerClick className="size-6" />
                )
              }
              title={hasFilters ? "Không có kết quả" : "Chưa có lịch sử đăng nhập"}
              body={
                hasFilters
                  ? "Không có sự kiện nào khớp bộ lọc. Thử thay đổi từ khóa hoặc khoảng ngày."
                  : "Các lần đăng nhập sẽ xuất hiện tại đây."
              }
            />
          ) : (
            <>
              {/* Desktop table */}
              <table className="hidden w-full text-left text-sm md:table">
                <thead className="sticky top-0 bg-stone-50 text-xs uppercase tracking-wide text-stone-500">
                  <tr>
                    <th className="px-4 py-2.5 font-semibold">Thời gian</th>
                    <th className="px-4 py-2.5 font-semibold">Tài khoản</th>
                    <th className="px-4 py-2.5 font-semibold">Kết quả</th>
                    <th className="px-4 py-2.5 font-semibold">Phương thức</th>
                    <th className="px-4 py-2.5 font-semibold">IP</th>
                    <th className="px-4 py-2.5 font-semibold">Thiết bị</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {items.map((ev) => {
                    const action = adminActionText(ev);
                    const id = openId(ev);
                    return (
                      <tr
                        key={ev.id}
                        className={id && id === selectedId ? "bg-heritage-red/[0.06]" : ""}
                      >
                        <td className="whitespace-nowrap px-4 py-3 text-stone-500">
                          {formatDateTime(ev.createdAt)}
                        </td>
                        {action ? (
                          <td colSpan={5} className="px-4 py-3 text-stone-700">
                            {action}
                            {id && (
                              <button
                                type="button"
                                onClick={() => select(id)}
                                className="ml-2 text-xs font-medium text-heritage-red hover:underline"
                              >
                                Xem tài khoản
                              </button>
                            )}
                          </td>
                        ) : (
                          <>
                            <td className="px-4 py-3">
                              {id ? (
                                <button
                                  type="button"
                                  onClick={() => select(id)}
                                  className="text-left hover:underline"
                                >
                                  <Account ev={ev} />
                                </button>
                              ) : (
                                <Account ev={ev} />
                              )}
                            </td>
                            <td className="px-4 py-3">
                              <Result ev={ev} />
                            </td>
                            <td className="px-4 py-3 text-stone-600">{methodLabel(ev.method)}</td>
                            <td className="px-4 py-3 text-stone-600">{ev.ip ?? "—"}</td>
                            <td className="px-4 py-3 text-stone-600">
                              {describeUserAgent(ev.userAgent)}
                            </td>
                          </>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>

              {/* Mobile cards */}
              <ul className="divide-y divide-stone-100 md:hidden">
                {items.map((ev) => {
                  const action = adminActionText(ev);
                  const id = openId(ev);
                  const body = (
                    <>
                      <p className="text-xs text-stone-500">{formatDateTime(ev.createdAt)}</p>
                      {action ? (
                        <p className="mt-1 text-sm text-stone-700">{action}</p>
                      ) : (
                        <>
                          <p className="mt-1 text-sm">
                            <Account ev={ev} />
                          </p>
                          <p className="mt-1 text-sm">
                            <Result ev={ev} />
                            <span className="text-stone-500"> · {methodLabel(ev.method)}</span>
                          </p>
                          <p className="mt-0.5 text-xs text-stone-500">
                            {describeUserAgent(ev.userAgent)}
                            {ev.ip ? ` · ${ev.ip}` : ""}
                          </p>
                        </>
                      )}
                    </>
                  );
                  return (
                    <li key={ev.id}>
                      {id ? (
                        <button
                          type="button"
                          onClick={() => select(id)}
                          className="block w-full px-4 py-3 text-left hover:bg-stone-50"
                        >
                          {body}
                        </button>
                      ) : (
                        <div className="px-4 py-3">{body}</div>
                      )}
                    </li>
                  );
                })}
              </ul>

              {nextOffset !== null && (
                <div className="p-4 text-center">
                  {loadMoreError && (
                    <p className="mb-2 text-sm text-heritage-red">{loadMoreError}</p>
                  )}
                  <button
                    type="button"
                    onClick={() => void loadMore()}
                    disabled={loadingMore}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-stone-200 px-4 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-60"
                  >
                    {loadingMore && <Loader2 className="size-4 animate-spin" />}
                    Tải thêm
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </section>

      {/* ── Detail panel ──────────────────────────────────── */}
      {selectedId ? (
        <aside className="fixed inset-0 z-40 flex flex-col bg-white lg:static lg:z-auto lg:w-[420px] lg:shrink-0 lg:border-l lg:border-stone-200">
          <AccountDetailPanel
            key={selectedId}
            userId={selectedId}
            currentUserId={sessionUser?.id ?? null}
            onClose={() => select(null)}
            onChanged={() => setReloadKey((k) => k + 1)}
          />
        </aside>
      ) : (
        <aside className="hidden w-[420px] shrink-0 border-l border-stone-200 lg:flex">
          <EmptyState
            icon={<MousePointerClick className="size-6" />}
            title="Chọn một tài khoản"
            body="Bấm vào tên trong danh sách để xem phiên đăng nhập và quản lý tài khoản."
          />
        </aside>
      )}
    </div>
  );
}
