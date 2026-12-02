"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Archive, ArchiveRestore, Ellipsis, Pencil, Pin, PinOff, Trash2 } from "lucide-react";
import { supportsSessionActions, type SessionMeta } from "../types";

export interface SessionMenuProps {
  session: Pick<SessionMeta, "id" | "title" | "source" | "pinned" | "archived">;
  onTogglePin: () => void;
  onRename: () => void;
  onToggleArchive: () => void;
  onDelete: () => void;
  /** Trigger look: the hover "…" on a sidebar row, or the topbar button. */
  variant?: "row" | "topbar";
  /** Rendered open (tests / controlled). */
  defaultOpen?: boolean;
}

const MENU_WIDTH = 196;

/**
 * Session row menu (pen 07b "Context Menu"): Ghim lên đầu, Đổi tên, Lưu trữ, Xóa cuộc trò chuyện.
 * There is deliberately no "Chia sẻ" item (sharing is a non-goal). Pin, rename and archive are
 * only rendered when the backend supports them (`supportsSessionActions`); otherwise only Xóa.
 * The menu is `position: fixed` so the scrolling sidebar never clips it.
 */
export default function SessionMenu({
  session,
  onTogglePin,
  onRename,
  onToggleArchive,
  onDelete,
  variant = "row",
  defaultOpen = false,
}: SessionMenuProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const full = supportsSessionActions(session);

  const close = useCallback((focusTrigger = false) => {
    setOpen(false);
    setConfirmDelete(false);
    if (focusTrigger) triggerRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const r = triggerRef.current.getBoundingClientRect();
    const height = menuRef.current?.offsetHeight ?? 190;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    // Row menus open beside the row (as in the design); fall back to below when there is no room.
    let left = variant === "row" ? r.right - 32 : r.right - MENU_WIDTH;
    let top = variant === "row" ? r.top + 6 : r.bottom + 6;
    if (left + MENU_WIDTH > vw - 8) left = Math.max(8, r.right - MENU_WIDTH);
    if (variant === "row" && left < r.right - 32 && left + MENU_WIDTH > r.left) top = r.bottom + 4;
    if (top + height > vh - 8) top = Math.max(8, r.top - height - 4);
    setPos({ top, left: Math.max(8, left) });
  }, [open, variant, confirmDelete]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!menuRef.current?.contains(t) && !triggerRef.current?.contains(t)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close(true);
      }
    };
    const onResize = () => close();
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    menuRef.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open, close]);

  // The delete confirmation takes focus on its safe choice.
  useEffect(() => {
    if (open && confirmDelete) cancelRef.current?.focus();
  }, [open, confirmDelete]);

  const run = (fn: () => void) => () => {
    close();
    fn();
  };

  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Tab") {
      // A menu is not a tab stop: Tab leaves it (focus moves on naturally) and closes it.
      close(true);
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    // While the delete confirmation shows, arrows move only between its two buttons.
    const selector = confirmDelete ? "[data-confirm]" : "[role=menuitem]";
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>(selector) ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "ArrowDown" ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  const item =
    "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium text-stone-800 outline-none transition-colors hover:bg-altar-wood/[0.04] focus-visible:bg-altar-wood/[0.06]";

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={`Tùy chọn cho “${session.title}”`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={(e) => {
          e.stopPropagation();
          if (open) close();
          else setOpen(true);
        }}
        className={
          variant === "row"
            ? `flex size-6 shrink-0 items-center justify-center rounded-md text-stone-600 transition-opacity hover:bg-altar-wood/10 focus-visible:opacity-100 ${
                open ? "opacity-100" : "opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100"
              }`
            : "flex size-9 items-center justify-center rounded-lg text-stone-600 transition-colors hover:bg-altar-wood/[0.06]"
        }
      >
        <Ellipsis className={variant === "row" ? "size-4" : "size-[17px]"} aria-hidden />
      </button>
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label="Tùy chọn cuộc trò chuyện"
          onKeyDown={onMenuKeyDown}
          onClick={(e) => e.stopPropagation()}
          style={{ top: pos?.top ?? -9999, left: pos?.left ?? -9999, width: MENU_WIDTH }}
          className="fixed z-[70] flex flex-col gap-0.5 rounded-[14px] border border-altar-wood/10 bg-white p-1.5 shadow-[0_12px_32px_rgba(62,39,35,0.15),0_1px_2px_rgba(62,39,35,0.05)]"
        >
          {full && (
            <>
              <button type="button" role="menuitem" className={item} onClick={run(onTogglePin)}>
                {session.pinned ? (
                  <PinOff className="size-[15px] text-stone-700" aria-hidden />
                ) : (
                  <Pin className="size-[15px] text-stone-700" aria-hidden />
                )}
                {session.pinned ? "Bỏ ghim" : "Ghim lên đầu"}
              </button>
              <button type="button" role="menuitem" className={item} onClick={run(onRename)}>
                <Pencil className="size-[15px] text-stone-700" aria-hidden />
                Đổi tên
              </button>
              <button type="button" role="menuitem" className={item} onClick={run(onToggleArchive)}>
                {session.archived ? (
                  <ArchiveRestore className="size-[15px] text-stone-700" aria-hidden />
                ) : (
                  <Archive className="size-[15px] text-stone-700" aria-hidden />
                )}
                {session.archived ? "Bỏ lưu trữ" : "Lưu trữ"}
              </button>
              <div className="my-0.5 h-px bg-stone-100" role="separator" />
            </>
          )}
          {confirmDelete ? (
            <div className="flex flex-col gap-2 px-2.5 py-2">
              <p className="text-[12.5px] leading-snug text-stone-700">
                Xóa vĩnh viễn cuộc trò chuyện này?
              </p>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  role="menuitem"
                  data-confirm
                  onClick={run(onDelete)}
                  className="flex-1 rounded-lg bg-[#E7000B] px-2 py-1.5 text-[12.5px] font-semibold text-white outline-none hover:bg-[#c40009] focus-visible:ring-2 focus-visible:ring-[#E7000B]/40"
                >
                  Xóa
                </button>
                <button
                  ref={cancelRef}
                  type="button"
                  role="menuitem"
                  data-confirm
                  onClick={() => setConfirmDelete(false)}
                  className="flex-1 rounded-lg border border-altar-wood/15 px-2 py-1.5 text-[12.5px] font-medium text-stone-700 outline-none hover:bg-altar-wood/[0.04] focus-visible:ring-2 focus-visible:ring-altar-wood/20"
                >
                  Hủy
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              role="menuitem"
              className={`${item} text-[#E7000B]`}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 className="size-[15px]" aria-hidden />
              Xóa cuộc trò chuyện
            </button>
          )}
        </div>
      )}
    </>
  );
}
