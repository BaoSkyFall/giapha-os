"use client";

import { useState } from "react";
import Link from "next/link";
import {
  Plus,
  Search,
  MessageSquare,
  Cloud,
  HardDrive,
  Trash2,
  Pencil,
  Check,
  Users,
  GitFork,
  Calendar,
  BookOpen,
  X,
} from "lucide-react";
import { SERVER_SESSION_SOURCE } from "@/types/ai-advisor";

export type SessionSource = "local" | typeof SERVER_SESSION_SOURCE;

export interface SessionMeta {
  id: string;
  title: string;
  updatedAt: string;
  source: SessionSource;
}

interface SidebarProps {
  sessions: SessionMeta[];
  activeSessionId?: string;
  canRenameActiveSession: boolean;
  isDesktopOpen: boolean;
  isMobileOpen: boolean;
  onCloseMobile: () => void;
  onNewSession: () => void;
  onSelectSession: (session: SessionMeta) => void;
  onRenameSession: (session: SessionMeta, newTitle: string) => Promise<void> | void;
  onDeleteSession: (session: SessionMeta, e: React.MouseEvent) => void;
}

const EXPLORE_LINKS = [
  { href: "/dashboard/members", label: "Thành viên", icon: Users },
  { href: "/dashboard/tree", label: "Cây gia phả", icon: GitFork },
  { href: "/events", label: "Sự kiện", icon: Calendar },
  { href: "/blog", label: "Tư liệu", icon: BookOpen },
];

function formatSessionDate(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleDateString("vi-VN", {
      day: "2-digit",
      month: "2-digit",
    });
  } catch {
    return "";
  }
}

export default function Sidebar({
  sessions,
  activeSessionId,
  canRenameActiveSession,
  isDesktopOpen,
  isMobileOpen,
  onCloseMobile,
  onNewSession,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
}: SidebarProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");

  const filteredSessions = sessions.filter((s) =>
    s.title.toLowerCase().includes(searchQuery.trim().toLowerCase())
  );

  const startRename = (session: SessionMeta, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingId(session.id);
    setEditingTitle(session.title);
  };

  const commitRename = async (session: SessionMeta, e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = editingTitle.trim();
    setEditingId(null);
    if (!trimmed || trimmed === session.title) return;
    await onRenameSession(session, trimmed);
  };

  const sidebarContent = (
    <div className="flex flex-col h-full bg-[#FFFFFF] text-[#292725] border-r border-[#E8E2D8]">
      {/* Top action: Tra cứu mới */}
      <div className="p-3.5 border-b border-[#E8E2D8] flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={() => {
            onNewSession();
            onCloseMobile();
          }}
          className="flex-1 flex items-center justify-center gap-2 h-10 px-3.5 rounded-xl bg-[#A91E22] hover:bg-[#8C171B] text-white text-sm font-semibold transition-colors shadow-xs"
        >
          <Plus className="w-4 h-4" />
          <span>Tra cứu mới</span>
        </button>
        <button
          type="button"
          onClick={onCloseMobile}
          className="lg:hidden p-2 rounded-lg text-[#5C5750] hover:bg-[#F3EFE6] transition-colors"
          aria-label="Đóng thanh bên"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      {/* Search history */}
      <div className="px-3.5 pt-3 pb-2 shrink-0">
        <div className="relative">
          <Search className="w-4 h-4 text-[#736C62] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Tìm lịch sử tra cứu..."
            className="w-full h-10 pl-9 pr-3 rounded-lg bg-[#FAF8F3] border border-[#E8E2D8] text-sm text-[#292725] placeholder:text-[#736C62] focus:outline-none focus:border-[#A91E22] transition-colors"
          />
        </div>
      </div>

      {/* Session list */}
      <div className="flex-1 min-h-0 overflow-y-auto px-2.5 py-2 space-y-1">
        <p className="px-2 py-1 text-[13px] font-semibold uppercase tracking-wider text-[#5C5750]">
          Lịch sử tra cứu
        </p>

        {filteredSessions.length === 0 ? (
          <div className="px-3 py-6 text-center text-[13px] text-[#5C5750]">
            <MessageSquare className="w-5 h-5 mx-auto mb-1.5 text-[#D6CEC0]" />
            {searchQuery.trim()
              ? "Không tìm thấy phiên phù hợp"
              : "Chưa có phiên tra cứu nào"}
          </div>
        ) : (
          filteredSessions.map((session) => {
            const isActive = session.id === activeSessionId;
            const isEditing = editingId === session.id;
            const canRename = isActive && canRenameActiveSession;
            const dateStr = formatSessionDate(session.updatedAt);

            return (
              <div
                key={session.id}
                onClick={() => {
                  if (isEditing) return;
                  onSelectSession(session);
                  onCloseMobile();
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (isEditing) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectSession(session);
                    onCloseMobile();
                  }
                }}
                className={`group flex items-center gap-2 px-2.5 py-2 rounded-lg cursor-pointer transition-colors ${
                  isActive
                    ? "bg-[#FDF2F2] text-[#A91E22] font-semibold border border-[#A91E22]/20"
                    : "text-[#5C5750] hover:bg-[#F3EFE6] hover:text-[#292725]"
                }`}
              >
                {session.source === SERVER_SESSION_SOURCE ? (
                  <Cloud
                    className="w-4 h-4 shrink-0 text-[#736C62]"
                    aria-label="Lưu trên máy chủ"
                  />
                ) : (
                  <HardDrive
                    className="w-4 h-4 shrink-0 text-[#736C62]"
                    aria-label="Lưu cục bộ"
                  />
                )}

                {isEditing ? (
                  <form
                    onSubmit={(e) => void commitRename(session, e)}
                    onClick={(e) => e.stopPropagation()}
                    className="flex-1 min-w-0 flex items-center gap-1"
                  >
                    <input
                      type="text"
                      value={editingTitle}
                      onChange={(e) => setEditingTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.stopPropagation();
                          setEditingId(null);
                        }
                      }}
                      autoFocus
                      maxLength={80}
                      className="w-full h-7 px-2 rounded bg-[#FFFFFF] border border-[#A91E22] text-[13px] font-medium text-[#292725] focus:outline-none"
                    />
                    <button
                      type="submit"
                      className="p-1 rounded text-[#227C44] hover:bg-[#FFFFFF]"
                      aria-label="Lưu tên mới"
                      title="Lưu tên mới"
                    >
                      <Check className="w-3.5 h-3.5" />
                    </button>
                  </form>
                ) : (
                  <>
                    <div className="flex-1 min-w-0">
                      <p className="text-[13px] truncate">{session.title}</p>
                      {dateStr && (
                        <p className="text-[13px] text-[#736C62] font-normal leading-tight">
                          {dateStr}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-0.5 shrink-0">
                      <button
                        type="button"
                        disabled={!canRename}
                        onClick={(e) => {
                          if (!canRename) {
                            e.stopPropagation();
                            return;
                          }
                          startRename(session, e);
                        }}
                        className={`p-1 rounded transition-all ${
                          canRename
                            ? "opacity-0 group-hover:opacity-100 focus:opacity-100 text-[#736C62] hover:text-[#292725] hover:bg-[#FFFFFF]"
                            : "opacity-0 group-hover:opacity-40 text-[#736C62] cursor-not-allowed"
                        }`}
                        aria-label={
                          canRename
                            ? "Đổi tên phiên"
                            : "Mở phiên để tải lịch sử trước khi đổi tên"
                        }
                        title={
                          canRename
                            ? "Đổi tên phiên"
                            : "Mở phiên để tải lịch sử trước khi đổi tên"
                        }
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => onDeleteSession(session, e)}
                        className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 rounded text-[#736C62] hover:text-[#A91E22] hover:bg-[#FFFFFF] transition-all"
                        aria-label="Xóa phiên"
                        title="Xóa phiên"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Explore section */}
      <div className="p-3 border-t border-[#E8E2D8] bg-[#FAF8F3] shrink-0 space-y-1.5">
        <p className="px-2 py-0.5 text-[13px] font-semibold uppercase tracking-wider text-[#5C5750]">
          Khám phá
        </p>
        <nav className="grid grid-cols-2 gap-1.5">
          {EXPLORE_LINKS.map((item) => {
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                className="flex items-center gap-2 px-2.5 py-2 rounded-lg text-[13px] font-medium text-[#5C5750] bg-[#FFFFFF] border border-[#E8E2D8] hover:border-[#A91E22] hover:text-[#A91E22] transition-colors"
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </Link>
            );
          })}
        </nav>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop sidebar */}
      {isDesktopOpen && (
        <aside className="hidden lg:flex w-[280px] shrink-0 h-full">
          <div className="w-full h-full">{sidebarContent}</div>
        </aside>
      )}

      {/* Mobile slide-over drawer */}
      {isMobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-[#292725]/40"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-[290px] max-w-[85vw] h-full bg-[#FFFFFF] shadow-xl">
            {sidebarContent}
          </aside>
        </div>
      )}
    </>
  );
}
