"use client";

import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  Archive,
  ArrowLeft,
  FlaskConical,
  Landmark,
  PanelLeftClose,
  Pin,
  Search,
  Smartphone,
  SquarePen,
  X,
} from "lucide-react";
import { shouldSubmitOnEnter } from "@/lib/ai/ime";
import { groupSessions } from "../lib/groupSessions";
import { supportsSessionActions, type SessionMeta } from "../types";
import SessionMenu from "./SessionMenu";

export interface AdvisorSidebarProps {
  sessions: SessionMeta[];
  activeId?: string;
  query: string;
  onQueryChange: (q: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
  showArchived: boolean;
  onToggleArchived: () => void;
  /** Backend supports pin/rename/archive (capability detection). */
  canArchive: boolean;
  loading?: boolean;
  onSelect: (s: SessionMeta) => void;
  onNew: () => void;
  onTogglePin: (s: SessionMeta) => void;
  onRename: (s: SessionMeta, title: string) => void;
  onToggleArchive: (s: SessionMeta) => void;
  onDelete: (s: SessionMeta) => void;
  /** Desktop: collapse the column. Drawer: close the drawer. */
  onCollapse: () => void;
  variant: "column" | "drawer";
  /** Row being renamed inline (lifted so the topbar menu can start a rename too). */
  renamingId: string | null;
  onRenamingChange: (id: string | null) => void;
}

function RenameInput({ initial, onDone }: { initial: string; onDone: (title: string | null) => void }) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const commit = () => {
    const t = value.trim();
    onDone(t && t !== initial ? t.slice(0, 120) : null);
  };
  return (
    <input
      ref={ref}
      value={value}
      maxLength={120}
      aria-label="Tên cuộc trò chuyện"
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (shouldSubmitOnEnter(e)) {
          e.preventDefault();
          commit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onDone(null);
        }
      }}
      className="w-full rounded-lg border border-heritage-red/40 bg-white px-3 py-[7px] text-[13.5px] text-stone-800 outline-none ring-2 ring-heritage-red/10"
    />
  );
}

/**
 * Left column of the advisor (pen 07 "Sidebar"): brand, new chat, Ctrl K search, sessions
 * grouped Đã ghim / Hôm nay / 7 ngày trước / Tháng M, archived toggle, beta notice.
 */
export default function AdvisorSidebar(props: AdvisorSidebarProps) {
  const {
    sessions,
    activeId,
    query,
    onQueryChange,
    searchRef,
    showArchived,
    onToggleArchived,
    canArchive,
    loading,
    onSelect,
    onNew,
    onTogglePin,
    onRename,
    onToggleArchive,
    onDelete,
    onCollapse,
    variant,
    renamingId,
    onRenamingChange: setRenamingId,
  } = props;
  const groups = useMemo(() => groupSessions(sessions), [sessions]);
  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 px-3 py-4">
      {/* Brand */}
      <div className="flex items-center justify-between px-1.5">
        <div className="flex items-center gap-2.5">
          <span className="flex size-[30px] items-center justify-center rounded-full border border-heritage-gold/30 bg-heritage-red text-white">
            <Landmark className="size-[15px]" aria-hidden />
          </span>
          <span className="font-serif text-[17px] font-bold text-stone-900">Trợ lý AI</span>
          <span className="rounded-[5px] bg-heritage-gold/20 px-1.5 py-0.5 text-[9.5px] font-bold tracking-wider text-[#973C00]">
            BETA
          </span>
        </div>
        <button
          type="button"
          onClick={onCollapse}
          aria-label={variant === "drawer" ? "Đóng danh sách" : "Thu gọn thanh bên"}
          className="flex size-8 items-center justify-center rounded-lg text-stone-500 transition-colors hover:bg-altar-wood/[0.06] hover:text-stone-800"
        >
          {variant === "drawer" ? <X className="size-[18px]" aria-hidden /> : <PanelLeftClose className="size-[18px]" aria-hidden />}
        </button>
      </div>

      {/* New chat */}
      <button
        type="button"
        onClick={onNew}
        className="flex items-center gap-2.5 rounded-xl border border-altar-wood/10 bg-white px-3 py-2.5 text-[13.5px] font-semibold text-stone-900 shadow-[0_1px_2px_rgba(62,39,35,0.05)] transition-colors hover:border-heritage-red/30"
      >
        <SquarePen className="size-4 text-heritage-red" aria-hidden />
        Cuộc trò chuyện mới
      </button>

      {/* Search (Ctrl/Cmd K) */}
      <label className="group/search flex items-center gap-2.5 rounded-xl px-3 py-2 text-stone-500 transition-colors focus-within:bg-white focus-within:ring-1 focus-within:ring-altar-wood/15 hover:bg-altar-wood/[0.04]">
        <Search className="size-[15px] shrink-0" aria-hidden />
        <input
          ref={searchRef}
          type="search"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && query) {
              e.stopPropagation();
              onQueryChange("");
            }
          }}
          placeholder="Tìm cuộc trò chuyện"
          aria-label="Tìm cuộc trò chuyện"
          className="min-w-0 flex-1 bg-transparent text-[13.5px] text-stone-800 outline-none placeholder:text-stone-500 [&::-webkit-search-cancel-button]:hidden"
        />
        <kbd className="hidden shrink-0 rounded-[5px] bg-altar-wood/[0.05] px-1.5 py-0.5 font-sans text-[10.5px] font-medium text-stone-500 md:inline">
          {isMac ? "⌘ K" : "Ctrl K"}
        </kbd>
      </label>

      {/* History */}
      <nav aria-label="Lịch sử trò chuyện" className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">
        {showArchived && (
          <button
            type="button"
            onClick={onToggleArchived}
            className="mb-2 flex items-center gap-1.5 px-3 text-[12px] font-semibold text-heritage-red hover:underline"
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            Đã lưu trữ
          </button>
        )}
        {groups.length === 0 && (
          <p className="px-3 py-2 text-[13px] text-stone-400">
            {loading
              ? "Đang tải…"
              : query
                ? "Không tìm thấy cuộc trò chuyện nào."
                : showArchived
                  ? "Chưa có cuộc trò chuyện nào được lưu trữ."
                  : "Chưa có cuộc trò chuyện nào."}
          </p>
        )}
        <div className="flex flex-col gap-3.5">
          {groups.map((g) => (
            <section key={g.key} aria-label={g.label} className="flex flex-col gap-px">
              <h3 className="flex items-center gap-1 px-3 py-1 text-[11.5px] font-semibold text-stone-400">
                {g.key === "pinned" && <Pin className="size-3" aria-hidden />}
                {g.label}
              </h3>
              <ul className="flex flex-col gap-px">
                {g.sessions.map((s) => {
                  const active = s.id === activeId;
                  if (renamingId === s.id) {
                    return (
                      <li key={s.id}>
                        <RenameInput
                          initial={s.title}
                          onDone={(title) => {
                            setRenamingId(null);
                            if (title) onRename(s, title);
                          }}
                        />
                      </li>
                    );
                  }
                  return (
                    <li
                      key={s.id}
                      data-session-id={s.id}
                      className={`group relative flex items-center rounded-lg transition-colors ${
                        active ? "bg-altar-wood/[0.06]" : "hover:bg-altar-wood/[0.04]"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => onSelect(s)}
                        aria-current={active ? "page" : undefined}
                        className={`min-w-0 flex-1 truncate py-2 pl-3 pr-9 text-left text-[13.5px] outline-none focus-visible:underline md:pr-3 md:group-focus-within:pr-9 md:group-hover:pr-9 ${
                          active ? "font-medium text-stone-900" : "text-stone-700"
                        } ${s.source === "local" ? "md:pr-8" : ""}`}
                        title={s.title}
                      >
                        {s.title}
                      </button>
                      {s.source === "local" && (
                        <Smartphone
                          className="pointer-events-none absolute right-3 size-[13px] text-stone-400 md:group-focus-within:opacity-0 md:group-hover:opacity-0 max-md:right-10"
                          aria-label="Lưu trên thiết bị này"
                        />
                      )}
                      <span className="absolute right-1.5 top-1/2 flex -translate-y-1/2">
                        <SessionMenu
                        session={s}
                        onTogglePin={() => onTogglePin(s)}
                        onRename={() => supportsSessionActions(s) && setRenamingId(s.id)}
                        onToggleArchive={() => onToggleArchive(s)}
                        onDelete={() => onDelete(s)}
                        />
                      </span>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
        {canArchive && !showArchived && (
          <button
            type="button"
            onClick={onToggleArchived}
            className="mt-4 flex items-center gap-2 px-3 py-1.5 text-[12.5px] font-medium text-stone-500 transition-colors hover:text-stone-800"
          >
            <Archive className="size-3.5" aria-hidden />
            Đã lưu trữ
          </button>
        )}
      </nav>

      {/* Beta notice */}
      <aside className="flex flex-col gap-1.5 rounded-xl border border-heritage-gold/30 bg-white/60 p-3">
        <p className="flex items-center gap-1.5 text-xs font-bold text-[#BB4D00]">
          <FlaskConical className="size-[13px]" aria-hidden />
          Phiên bản thử nghiệm
        </p>
        <p className="text-[11.5px] leading-[1.45] text-stone-600">
          AI có thể mắc lỗi. Hãy xác minh thông tin quan trọng với Trưởng tộc.
        </p>
      </aside>
    </div>
  );
}
