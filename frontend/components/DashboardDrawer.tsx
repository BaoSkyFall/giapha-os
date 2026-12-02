"use client";

import config from "@/app/config";
import { AdminNavGroups } from "@/components/DashboardSidebar";
import { useUser } from "@/components/UserProvider";
import { apiFetch } from "@/lib/api/client";
import { authEndpoints } from "@/lib/api/endpoints/auth";
import {
  DASHBOARD_DRAWER_OPEN_EVENT,
  PUBLIC_NAV_LINKS,
  activeHref,
  activeNavHref,
  navGroupsFor,
} from "@/lib/dashboardNav";
import { House, LogOut, X } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

const ROLE_LABELS: Record<string, string> = {
  admin: "Quản trị viên",
  editor: "Biên tập viên",
};

function initialOf(name: string): string {
  const last = name.trim().split(/\s+/).pop() ?? "";
  return (last.charAt(0) || "U").toUpperCase();
}

/**
 * Off-canvas navigation below `lg` (mobile and tablet): public pages plus, for editors/admins,
 * the grouped admin menu. Opened via `openDashboardDrawer()`.
 */
export default function DashboardDrawer({ displayName }: { displayName: string }) {
  const { profile, isAdmin, isEditor } = useUser();
  const pathname = usePathname();
  const router = useRouter();
  const [openedAt, setOpenedAt] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  // Navigating closes the drawer: it is open only on the path it was opened on.
  const open = openedAt === pathname;
  const close = () => setOpenedAt(null);

  useEffect(() => {
    const onOpen = () => setOpenedAt(window.location.pathname);
    window.addEventListener(DASHBOARD_DRAWER_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(DASHBOARD_DRAWER_OPEN_EVENT, onOpen);
  }, []);

  useEffect(() => {
    if (!open) return;
    const trigger = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenedAt(null);
        return;
      }
      // Keep Tab focus inside the dialog.
      const dialog = dialogRef.current;
      if (e.key !== "Tab" || !dialog) return;
      const focusables = dialog.querySelectorAll<HTMLElement>("a[href], button:not([disabled])");
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    };
    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", onKey);
    closeRef.current?.focus();
    return () => {
      document.body.style.overflow = overflow;
      document.removeEventListener("keydown", onKey);
      if (trigger?.isConnected) trigger.focus();
    };
  }, [open]);

  if (!open) return null;

  const groups = navGroupsFor({ isAdmin, isEditor });
  const adminActive = activeNavHref(pathname, groups);
  const publicActive = activeHref(
    pathname,
    PUBLIC_NAV_LINKS.map((l) => l.href),
  );
  const roleLabel = ROLE_LABELS[profile?.role ?? ""] ?? "Thành viên";

  const logout = async () => {
    setLoggingOut(true);
    try {
      await apiFetch(authEndpoints.logout, { method: "POST", noRefresh: true });
      router.push("/login");
      router.refresh();
    } catch (error) {
      console.error("Lỗi đăng xuất:", error);
      setLoggingOut(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] lg:hidden">
      <div className="absolute inset-0 bg-black/45" onClick={close} aria-hidden data-testid="drawer-scrim" />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Menu điều hướng"
        className="absolute inset-y-0 left-0 flex w-[316px] max-w-[85vw] flex-col bg-heritage-red text-white shadow-[8px_0_32px_rgba(0,0,0,0.25)]"
      >
        <div className="flex h-14 shrink-0 items-center justify-between border-b border-white/10 pl-4 pr-2">
          <Link href="/dashboard" onClick={close} className="flex items-center gap-2">
            <Image src="/icon.png" alt="" width={28} height={28} className="rounded-md object-contain" />
            <span className="font-serif text-lg font-bold">{config.siteName}</span>
          </Link>
          <button
            ref={closeRef}
            type="button"
            onClick={close}
            aria-label="Đóng menu"
            className="flex size-11 items-center justify-center rounded-full hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-heritage-gold"
          >
            <X className="size-[22px]" aria-hidden />
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-3 bg-black/10 px-4 py-3.5">
          <div className="flex size-10 items-center justify-center rounded-full bg-linear-to-br from-amber-200 to-amber-100 font-bold text-amber-800">
            {initialOf(displayName)}
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold">{displayName}</p>
            <p className="text-xs text-white/70">{roleLabel}</p>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto">
          <nav aria-label="Trang" className="border-b border-white/10 px-4 pb-2.5 pt-3">
            <p className="mb-1.5 text-[10px] font-bold uppercase tracking-[0.15em] text-white/50">Trang</p>
            <ul className="grid grid-cols-2 gap-1.5">
              {PUBLIC_NAV_LINKS.map(({ href, label, icon: Icon }) => {
                const active = href === publicActive;
                return (
                  <li key={href}>
                    <Link
                      href={href}
                      onClick={close}
                      aria-current={active ? "page" : undefined}
                      className={`flex h-9 items-center gap-2 rounded-lg px-2.5 text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-heritage-gold ${
                        active ? "bg-white/15 text-white" : "bg-white/5 text-white/85 hover:bg-white/10"
                      }`}
                    >
                      <Icon className={`size-4 ${active ? "text-heritage-gold" : "text-white/70"}`} aria-hidden />
                      {label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>

          {groups.length > 0 && (
            <div className="px-3 py-3">
              <p className="mb-1.5 px-3 text-[10px] font-bold uppercase tracking-widest text-white/50">Quản trị</p>
              <AdminNavGroups groups={groups} activeHref={adminActive} accordion onNavigate={close} />
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-col gap-0.5 border-t border-white/10 px-3 pb-5 pt-2">
          <Link
            href="/"
            onClick={close}
            className="flex h-11 items-center gap-3 rounded-lg px-3 text-sm font-medium text-white/85 hover:bg-white/10"
          >
            <House className="size-[18px] text-white/70" aria-hidden />
            Về trang chủ
          </Link>
          <button
            type="button"
            onClick={logout}
            disabled={loggingOut}
            className="flex h-11 items-center gap-3 rounded-lg px-3 text-left text-sm font-medium text-white/85 hover:bg-white/10 disabled:opacity-60"
          >
            <LogOut className="size-[18px] text-white/70" aria-hidden />
            {loggingOut ? "Đang xử lý..." : "Đăng xuất"}
          </button>
        </div>
      </div>
    </div>
  );
}
