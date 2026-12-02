import { Menu, PanelLeftOpen } from "lucide-react";
import type { SessionMeta } from "../types";
import SessionMenu from "./SessionMenu";

interface SessionHeaderProps {
  title: string;
  /** Active session (menu shown only for a saved session). */
  session?: SessionMeta;
  sidebarCollapsed: boolean;
  onOpenSidebar: () => void;
  onOpenDrawer: () => void;
  onTogglePin: () => void;
  onRename: () => void;
  onToggleArchive: () => void;
  onDelete: () => void;
}

/** Topbar of the main column (pen 07 "Topbar"): session title, "Đang hoạt động", session menu. */
export default function SessionHeader({
  title,
  session,
  sidebarCollapsed,
  onOpenSidebar,
  onOpenDrawer,
  onTogglePin,
  onRename,
  onToggleArchive,
  onDelete,
}: SessionHeaderProps) {
  return (
    <div className="flex h-14 shrink-0 items-center gap-2 px-3 sm:px-5">
      <button
        type="button"
        onClick={onOpenDrawer}
        aria-label="Mở lịch sử trò chuyện"
        className="flex size-9 shrink-0 items-center justify-center rounded-lg text-stone-600 hover:bg-altar-wood/[0.06] md:hidden"
      >
        <Menu className="size-5" aria-hidden />
      </button>
      {sidebarCollapsed && (
        <button
          type="button"
          onClick={onOpenSidebar}
          aria-label="Mở thanh bên"
          className="hidden size-9 shrink-0 items-center justify-center rounded-lg text-stone-600 hover:bg-altar-wood/[0.06] md:flex"
        >
          <PanelLeftOpen className="size-[18px]" aria-hidden />
        </button>
      )}
      <h2 className="min-w-0 flex-1 truncate px-1 text-[15px] font-semibold text-stone-900 md:px-2.5" data-testid="session-title">
        {title}
      </h2>
      <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[#ECFDF5] px-2.5 py-1.5 text-xs font-medium text-[#007A55]">
        <span className="size-1.5 rounded-full bg-[#00A63E]" aria-hidden />
        <span className="hidden sm:inline">Đang hoạt động</span>
        <span className="sr-only sm:hidden">Đang hoạt động</span>
      </span>
      {session && (
        <SessionMenu
          session={session}
          variant="topbar"
          onTogglePin={onTogglePin}
          onRename={onRename}
          onToggleArchive={onToggleArchive}
          onDelete={onDelete}
        />
      )}
    </div>
  );
}
