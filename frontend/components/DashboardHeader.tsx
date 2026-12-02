"use client";

import config from "@/app/config";
import HeaderMenu from "@/components/HeaderMenu";
import { useUser } from "@/components/UserProvider";
import DashboardDrawer from "@/components/DashboardDrawer";
import { PUBLIC_NAV_LINKS as navLinks, activeHref, openDashboardDrawer } from "@/lib/dashboardNav";
import { Menu } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";

export default function DashboardHeader() {
  const pathname = usePathname();
  const { user, profile } = useUser();
  const displayName =
    profile?.full_name?.trim() ||
    (typeof user?.user_metadata?.full_name === "string"
      ? user.user_metadata.full_name.trim()
      : "") ||
    "Người dùng";

  const current = activeHref(
    pathname,
    navLinks.map((l) => l.href),
  );
  const isActive = (href: string) => href === current;

  return (
    <header className="sticky top-0 z-50 w-full bg-heritage-red shadow-lg">
      <div className="max-w-[1200px] mx-auto px-4 py-3 flex items-center justify-between">
        <Link href="/dashboard" className="flex items-center gap-2">
          <Image
            src="/icon.png"
            alt="Logo"
            width={32}
            height={32}
            className="object-contain rounded-md"
          />
          <span className="text-white text-2xl font-serif font-bold tracking-tight">
            {config.siteName}
          </span>
        </Link>
        <nav className="hidden lg:flex items-center gap-6">
          {navLinks.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              className={`text-sm font-medium transition-colors ${isActive(link.href)
                ? "text-heritage-gold"
                : "text-white/90 hover:text-heritage-gold"
                }`}
            >
              {link.label}
            </Link>
          ))}
        </nav>
        <div className="flex items-center gap-3">
          <HeaderMenu displayName={displayName} />
          <button
            type="button"
            className="lg:hidden text-white p-1"
            onClick={openDashboardDrawer}
            aria-label="Mở menu điều hướng"
            aria-haspopup="dialog"
          >
            <Menu className="size-6" />
          </button>
        </div>
      </div>

      <DashboardDrawer displayName={displayName} />
    </header>
  );
}
