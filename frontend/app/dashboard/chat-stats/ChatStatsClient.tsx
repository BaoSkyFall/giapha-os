"use client";

import {
  ddmmFromKey,
  formatDate,
  formatNumber,
  formatRecent,
  formatRelative,
  formatPhone,
} from "@/lib/admin-chat-format";
import { apiFetch } from "@/lib/api/client";
import { adminChatHistoryEndpoints } from "@/lib/api/endpoints/admin";
import { errorMessage } from "@/lib/api/errors";
import type { ChatStats, ChatStatsDays } from "@/types/admin-chat-history";
import {
  Activity,
  AlertCircle,
  CircleHelp,
  Clock,
  MessagesSquare,
  TrendingDown,
  TrendingUp,
  Users,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";

const PERIODS: ChatStatsDays[] = [7, 30, 90];

const card = "bg-white rounded-2xl border border-stone-200 shadow-sm";

function historyHref(userId: string, sessionId?: string) {
  const params = new URLSearchParams({ member: userId });
  if (sessionId) params.set("session", sessionId);
  return `/dashboard/chat-history?${params.toString()}`;
}

function displayName(fullName: string | null, phone?: string | null) {
  return fullName?.trim() || phone || "Không rõ tên";
}

// ── Delta pill ─────────────────────────────────────────────────
function DeltaPill({ up, text }: { up: boolean; text: string }) {
  const Icon = up ? TrendingUp : TrendingDown;
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] font-semibold ${
        up ? "bg-emerald-50 text-emerald-700" : "bg-red-50 text-red-600"
      }`}
    >
      <Icon className="size-3" />
      {text}
    </span>
  );
}

function PercentDelta({ value, previous, days }: { value: number; previous: number; days: number }) {
  if (previous === 0) {
    return (
      <span className="text-xs text-stone-500">
        {value > 0 ? <DeltaPill up text="mới" /> : "Không đổi"} so với {days} ngày trước
      </span>
    );
  }
  const pct = Math.round(((value - previous) / previous) * 100);
  return (
    <span className="flex flex-wrap items-center gap-1.5 text-xs text-stone-500">
      <DeltaPill up={pct >= 0} text={`${pct >= 0 ? "+" : ""}${pct}%`} />
      so với {days} ngày trước
    </span>
  );
}

function KpiCard({
  label,
  icon,
  value,
  footer,
}: {
  label: string;
  icon: ReactNode;
  value: number;
  footer: ReactNode;
}) {
  return (
    <div className={`${card} p-4 sm:p-5`}>
      <div className="flex items-start justify-between gap-2">
        <p className="text-[13px] text-stone-500">{label}</p>
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-heritage-red/10 text-heritage-red">
          {icon}
        </span>
      </div>
      <p className="mt-2 font-serif text-2xl font-bold text-stone-900 sm:text-3xl">
        {formatNumber(value)}
      </p>
      <div className="mt-2">{footer}</div>
    </div>
  );
}

// ── Charts ─────────────────────────────────────────────────────
function niceScale(max: number): { top: number; ticks: number[] } {
  if (max <= 0) return { top: 4, ticks: [4, 3, 2, 1, 0] };
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = Math.max(1, (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag);
  const top = step * 4;
  return { top, ticks: [4, 3, 2, 1, 0].map((k) => k * step) };
}

function DailyChart({ data, days }: { data: ChatStats["daily"]; days: number }) {
  const total = data.reduce((s, d) => s + d.questions, 0);
  const { top, ticks } = niceScale(Math.max(0, ...data.map((d) => d.questions)));
  const n = data.length;
  const labelIdx = n <= 1 ? [0] : Array.from(new Set([0, 1, 2, 3, 4].map((k) => Math.round((k * (n - 1)) / 4))));

  return (
    <div className={`${card} flex-1 min-w-0 p-4 sm:p-5`}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-[15px] font-semibold text-stone-900">Câu hỏi mỗi ngày</h3>
          <p className="mt-0.5 text-xs text-stone-500">
            {days} ngày gần nhất · tổng {formatNumber(total)} câu hỏi
          </p>
        </div>
        <span className="flex items-center gap-1.5 text-xs text-stone-500">
          <span className="size-2.5 rounded-sm bg-heritage-red" />
          Câu hỏi
        </span>
      </div>
      <div className="mt-5 flex gap-2">
        <div className="flex h-48 flex-col justify-between text-right text-[10px] leading-none text-stone-400 -mt-1">
          {ticks.map((t) => (
            <span key={t}>{formatNumber(t)}</span>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <div className="relative h-48">
            <div className="pointer-events-none absolute inset-0 flex flex-col justify-between">
              {ticks.map((t) => (
                <div key={t} className="border-t border-dashed border-stone-200" />
              ))}
            </div>
            <div className="relative flex h-full items-end gap-[2px]">
              {data.map((d, i) => {
                const h = top > 0 ? (d.questions / top) * 100 : 0;
                return (
                  <div
                    key={d.date}
                    title={`${ddmmFromKey(d.date)}: ${formatNumber(d.questions)} câu hỏi`}
                    className="flex h-full flex-1 items-end"
                  >
                    <div
                      className={`w-full rounded-t-[3px] ${
                        i === n - 1 ? "bg-heritage-red" : "bg-heritage-red/60"
                      } hover:bg-heritage-red`}
                      style={{ height: d.questions > 0 ? `max(2px, ${h}%)` : 0 }}
                    />
                  </div>
                );
              })}
            </div>
          </div>
          <div className="relative mt-2 h-4 text-[10px] text-stone-400">
            {labelIdx.map((idx) => (
              <span
                key={idx}
                className="absolute -translate-x-1/2 whitespace-nowrap first:translate-x-0 last:-translate-x-full"
                style={{ left: n <= 1 ? "0%" : `${((idx + 0.5) / n) * 100}%` }}
              >
                {data[idx] ? ddmmFromKey(data[idx].date) : ""}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function HourlyChart({ data }: { data: ChatStats["hourly"] }) {
  const byHour = Array.from({ length: 24 }, (_, h) => data.find((d) => d.hour === h)?.questions ?? 0);
  const total = byHour.reduce((s, v) => s + v, 0);
  const max = Math.max(0, ...byHour);
  let peakStart = 0;
  let peakSum = -1;
  for (let s = 0; s <= 21; s++) {
    const sum = byHour[s] + byHour[s + 1] + byHour[s + 2];
    // On ties prefer the window whose middle hour is busiest (centres a single-hour spike).
    if (sum > peakSum || (sum === peakSum && byHour[s + 1] > byHour[peakStart + 1])) {
      peakSum = sum;
      peakStart = s;
    }
  }
  const hasData = total > 0;

  return (
    <div className={`${card} w-full shrink-0 p-4 sm:p-5 xl:w-[340px]`}>
      <h3 className="text-[15px] font-semibold text-stone-900">Khung giờ hay hỏi</h3>
      <p className="mt-0.5 text-xs text-stone-500">Phân bố câu hỏi theo giờ trong ngày</p>
      <div className="mt-5 flex h-36 items-end gap-[3px]">
        {byHour.map((v, h) => {
          const peak = hasData && h >= peakStart && h < peakStart + 3;
          return (
            <div
              key={h}
              title={`${h}h: ${formatNumber(v)} câu hỏi`}
              className="flex h-full flex-1 items-end"
            >
              <div
                className={`w-full rounded-t-[2px] ${peak ? "bg-heritage-red" : "bg-heritage-gold/70"}`}
                style={{ height: v > 0 && max > 0 ? `max(2px, ${(v / max) * 100}%)` : 0 }}
              />
            </div>
          );
        })}
      </div>
      <div className="mt-2 flex justify-between text-[10px] text-stone-400">
        {["0h", "6h", "12h", "18h", "23h"].map((l) => (
          <span key={l}>{l}</span>
        ))}
      </div>
      <div className="mt-4 flex items-center gap-2 rounded-lg bg-heritage-gold/15 px-3 py-2 text-xs text-stone-700">
        <Clock className="size-3.5 shrink-0 text-[#A07A0C]" />
        {hasData ? (
          <span>
            Cao điểm{" "}
            <strong className="font-semibold">
              {peakStart}h–{peakStart + 3}h
            </strong>{" "}
            ({Math.round((peakSum / total) * 100)}% câu hỏi)
          </span>
        ) : (
          <span>Chưa có câu hỏi trong khoảng thời gian này</span>
        )}
      </div>
    </div>
  );
}

// ── Tables ─────────────────────────────────────────────────────
function TopMembers({ rows, days }: { rows: ChatStats["top"]; days: number }) {
  const router = useRouter();
  return (
    <div className={`${card} flex-1 min-w-0 overflow-hidden`}>
      <div className="p-4 pb-3 sm:p-5 sm:pb-3">
        <h3 className="text-[15px] font-semibold text-stone-900">
          Top 10 thành viên dùng nhiều nhất
        </h3>
        <p className="mt-0.5 text-xs text-stone-500">
          Theo số câu hỏi trong {days} ngày · bấm để xem hội thoại
        </p>
      </div>
      {rows.length === 0 ? (
        <p className="px-5 pb-6 pt-2 text-sm text-stone-500">Chưa có dữ liệu trong khoảng này.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] text-sm">
            <thead>
              <tr className="border-y border-stone-200 bg-stone-50 text-left text-[11px] font-semibold uppercase tracking-wide text-stone-500">
                <th className="w-12 px-4 py-2 sm:pl-5">#</th>
                <th className="px-3 py-2">Thành viên</th>
                <th className="px-3 py-2 text-right">Câu hỏi</th>
                <th className="px-3 py-2 text-right">Phiên</th>
                <th className="px-4 py-2 text-right sm:pr-5">Lần cuối</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const href = historyHref(r.userId);
                return (
                  <tr
                    key={r.userId}
                    role="link"
                    tabIndex={0}
                    onClick={() => router.push(href)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") router.push(href);
                    }}
                    className="cursor-pointer border-b border-stone-100 last:border-0 hover:bg-heritage-red/[0.04] focus:bg-heritage-red/[0.04] focus:outline-none"
                  >
                    <td className="px-4 py-2.5 sm:pl-5">
                      <span
                        className={`flex size-6 items-center justify-center rounded-full text-[11px] font-bold ${
                          i < 3 ? "bg-heritage-red text-white" : "bg-stone-100 text-stone-600"
                        }`}
                      >
                        {i + 1}
                      </span>
                    </td>
                    <td className="px-3 py-2.5">
                      <p className="font-medium text-stone-900">{displayName(r.fullName, r.phone)}</p>
                      <p className="text-xs text-stone-500">{formatPhone(r.phone)}</p>
                    </td>
                    <td className="px-3 py-2.5 text-right font-semibold text-stone-900">
                      {formatNumber(r.questions)}
                    </td>
                    <td className="px-3 py-2.5 text-right text-stone-600">
                      {formatNumber(r.sessions)}
                    </td>
                    <td className="px-4 py-2.5 text-right text-xs text-stone-500 sm:pr-5">
                      {formatRelative(r.lastChatAt)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function RecentQuestions({ rows }: { rows: ChatStats["recent"] }) {
  return (
    <div className={`${card} w-full shrink-0 xl:w-[400px]`}>
      <div className="flex items-start justify-between gap-3 p-4 pb-3 sm:p-5 sm:pb-3">
        <div>
          <h3 className="text-[15px] font-semibold text-stone-900">Câu hỏi gần đây</h3>
          <p className="mt-0.5 text-xs text-stone-500">Câu hỏi mới nhất của thành viên</p>
        </div>
        <Link
          href="/dashboard/chat-history"
          className="shrink-0 text-xs font-medium text-heritage-red hover:underline"
        >
          Xem tất cả →
        </Link>
      </div>
      {rows.length === 0 ? (
        <p className="px-5 pb-6 pt-2 text-sm text-stone-500">Chưa có câu hỏi nào.</p>
      ) : (
        <ul className="border-t border-stone-100">
          {rows.map((r) => (
            <li key={`${r.sessionId}-${r.at}`} className="border-b border-stone-100 last:border-0">
              <Link
                href={historyHref(r.userId, r.sessionId)}
                className="block px-4 py-3 hover:bg-stone-50 sm:px-5"
              >
                <p className="line-clamp-2 text-[13px] font-medium text-stone-800">
                  “{r.question}”
                </p>
                <p className="mt-1 text-xs text-stone-500">
                  <span className="font-medium text-heritage-red">{displayName(r.fullName)}</span>
                  {" · "}
                  {formatRecent(r.at)}
                </p>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Skeleton ───────────────────────────────────────────────────
function Skeleton() {
  const block = "animate-pulse rounded-2xl border border-stone-200 bg-white";
  return (
    <div className="space-y-4 sm:space-y-5" aria-busy="true">
      <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        {[0, 1, 2, 3].map((k) => (
          <div key={k} className={`${block} h-[132px]`}>
            <div className="m-5 h-3 w-24 rounded bg-stone-100" />
            <div className="mx-5 h-7 w-20 rounded bg-stone-100" />
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-4 sm:gap-5 xl:flex-row">
        <div className={`${block} h-[300px] flex-1`} />
        <div className={`${block} h-[300px] xl:w-[340px]`} />
      </div>
      <div className="flex flex-col gap-4 sm:gap-5 xl:flex-row">
        <div className={`${block} h-[420px] flex-1`} />
        <div className={`${block} h-[420px] xl:w-[400px]`} />
      </div>
    </div>
  );
}

// ── Page ───────────────────────────────────────────────────────
export default function ChatStatsClient() {
  const [days, setDays] = useState<ChatStatsDays>(30);
  const [stats, setStats] = useState<ChatStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    let active = true;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const data = await apiFetch<ChatStats>(adminChatHistoryEndpoints.stats, {
          query: { days },
          signal: ctrl.signal,
        });
        if (active) setStats(data);
      } catch (err) {
        if (active) setError(errorMessage(err, "Không tải được thống kê."));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [days, reloadKey]);

  return (
    <>
      <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="title">Thống kê chat AI</h1>
          <p className="text-stone-500 mt-2 text-sm sm:text-base">
            Mức độ sử dụng Trợ lý AI Tộc Phạm Phú của thành viên
          </p>
        </div>
        <div
          role="tablist"
          aria-label="Khoảng thời gian"
          className="inline-flex self-start rounded-lg border border-stone-200 bg-white p-1 sm:self-auto"
        >
          {PERIODS.map((p) => (
            <button
              key={p}
              type="button"
              role="tab"
              aria-selected={days === p}
              onClick={() => setDays(p)}
              className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                days === p ? "bg-heritage-red text-white shadow-sm" : "text-stone-600 hover:bg-stone-50"
              }`}
            >
              {p} ngày
            </button>
          ))}
        </div>
      </div>

      {loading && !stats ? (
        <Skeleton />
      ) : error && !stats ? (
        <div className={`${card} flex flex-col items-center px-6 py-14 text-center`}>
          <div className="mb-3 flex size-[52px] items-center justify-center rounded-full bg-red-50 text-heritage-red">
            <AlertCircle className="size-6" />
          </div>
          <p className="text-[15px] font-semibold text-stone-800">Không tải được thống kê</p>
          <p className="mt-1 text-[13px] text-stone-500">{error}</p>
          <button
            type="button"
            onClick={() => setReloadKey((k) => k + 1)}
            className="mt-4 rounded-lg bg-heritage-red px-4 py-2 text-sm font-medium text-white hover:bg-heritage-red-dark"
          >
            Thử lại
          </button>
        </div>
      ) : stats ? (
        <div
          className={`space-y-4 sm:space-y-5 transition-opacity ${loading ? "opacity-60" : ""}`}
          aria-busy={loading}
        >
          {error && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => setReloadKey((k) => k + 1)}
                className="font-medium hover:underline"
              >
                Thử lại
              </button>
            </div>
          )}
          <p className="text-xs text-stone-400">
            Từ {formatDate(stats.from)} đến {formatDate(stats.to)}
          </p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 xl:grid-cols-4">
            <KpiCard
              label="Tổng phiên chat"
              icon={<MessagesSquare className="size-4" />}
              value={stats.kpis.totalSessions.value}
              footer={
                <PercentDelta
                  value={stats.kpis.totalSessions.value}
                  previous={stats.kpis.totalSessions.previous}
                  days={stats.days}
                />
              }
            />
            <KpiCard
              label="Tổng câu hỏi"
              icon={<CircleHelp className="size-4" />}
              value={stats.kpis.totalQuestions.value}
              footer={
                <PercentDelta
                  value={stats.kpis.totalQuestions.value}
                  previous={stats.kpis.totalQuestions.previous}
                  days={stats.days}
                />
              }
            />
            <KpiCard
              label="Thành viên đã dùng AI"
              icon={<Users className="size-4" />}
              value={stats.kpis.membersUsedAi.value}
              footer={
                <span className="text-xs text-stone-500">
                  trên {formatNumber(stats.kpis.membersUsedAi.activeAccounts)} tài khoản hoạt động
                </span>
              }
            />
            <KpiCard
              label="Hoạt động 7 ngày qua"
              icon={<Activity className="size-4" />}
              value={stats.kpis.active7d.value}
              footer={(() => {
                const diff = stats.kpis.active7d.value - stats.kpis.active7d.previous;
                return (
                  <span className="flex flex-wrap items-center gap-1.5 text-xs text-stone-500">
                    <DeltaPill up={diff >= 0} text={`${diff >= 0 ? "+" : "−"}${Math.abs(diff)} người`} />
                    so với tuần trước
                  </span>
                );
              })()}
            />
          </div>

          <div className="flex flex-col gap-4 sm:gap-5 xl:flex-row">
            <DailyChart data={stats.daily} days={stats.days} />
            <HourlyChart data={stats.hourly} />
          </div>

          <div className="flex flex-col gap-4 sm:gap-5 xl:flex-row xl:items-start">
            <TopMembers rows={stats.top} days={stats.days} />
            <RecentQuestions rows={stats.recent} />
          </div>
        </div>
      ) : null}
    </>
  );
}
