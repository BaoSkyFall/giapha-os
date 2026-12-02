"use client";

import { useUser } from "@/components/UserProvider";
import {
  activeNavHref,
  navGroupsFor,
  openDashboardDrawer,
  type DashboardNavGroup,
} from "@/lib/dashboardNav";
import { ChevronDown, Menu } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Fragment, useState } from "react";

/**
 * Grouped admin navigation (desktop sidebar and mobile drawer).
 * `accordion`: only the group holding the active page starts open (drawer);
 * otherwise every group starts open (desktop).
 */
export function AdminNavGroups({
  groups,
  activeHref,
  accordion = false,
  onNavigate,
}: {
  groups: DashboardNavGroup[];
  activeHref: string | null;
  accordion?: boolean;
  onNavigate?: () => void;
}) {
  const [open, setOpen] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(
      groups.map((g) => [
        g.key,
        !accordion || g.items.some((i) => i.href === activeHref),
      ]),
    ),
  );

  return (
    <nav aria-label="Quản trị" className="flex flex-col gap-1">
      {groups.map((group) => {
        const expanded = open[group.key] ?? true;
        const hasActive = group.items.some((i) => i.href === activeHref);
        const GroupIcon = group.icon;
        const listId = `admin-nav-${group.key}`;
        return (
          <div key={group.key}>
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={listId}
              onClick={() => setOpen((s) => ({ ...s, [group.key]: !expanded }))}
              className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm font-semibold transition-colors hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-heritage-gold ${
                hasActive ? "text-white" : "text-white/85"
              }`}
            >
              <GroupIcon
                className={`size-[18px] shrink-0 ${hasActive ? "text-heritage-gold" : "text-white/70"}`}
                aria-hidden
              />
              <span className="flex-1">{group.label}</span>
              <ChevronDown
                className={`size-4 shrink-0 text-white/50 transition-transform ${expanded ? "" : "-rotate-90"}`}
                aria-hidden
              />
            </button>
            {expanded && (
              <ul id={listId} className="mb-1.5 ml-[21px] flex flex-col gap-0.5 border-l border-white/15 pl-2.5">
                {group.items.map((item) => {
                  const active = item.href === activeHref;
                  return (
                    <li key={item.key}>
                      <Link
                        href={item.href}
                        onClick={onNavigate}
                        aria-current={active ? "page" : undefined}
                        className={`block rounded-lg px-3 py-2 text-[13.5px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-heritage-gold ${
                          active
                            ? "bg-white/15 font-semibold text-white"
                            : "text-white/70 hover:bg-white/10 hover:text-white"
                        }`}
                      >
                        {item.label}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}
    </nav>
  );
}

/** Icon-only rail for tablets (md..lg); each item carries its label as tooltip and accessible name. */
function AdminRail({ groups, activeHref }: { groups: DashboardNavGroup[]; activeHref: string | null }) {
  return (
    <aside
      aria-label="Quản trị"
      className="hidden w-[76px] shrink-0 flex-col items-center gap-1 overflow-y-auto bg-heritage-red py-3 md:flex lg:hidden"
    >
      {groups.map((group, gi) => (
        <Fragment key={group.key}>
          {gi > 0 && <div className="my-1.5 h-px w-8 bg-white/15" aria-hidden />}
          {group.items.map((item) => {
            const active = item.href === activeHref;
            const Icon = item.icon;
            return (
              <Link
                key={item.key}
                href={item.href}
                title={item.label}
                aria-label={item.label}
                aria-current={active ? "page" : undefined}
                className={`flex h-11 w-12 shrink-0 items-center justify-center rounded-[10px] transition-colors focus-visible:outline-2 focus-visible:outline-heritage-gold ${
                  active ? "bg-white/15 text-heritage-gold" : "text-white/70 hover:bg-white/10 hover:text-white"
                }`}
              >
                <Icon className="size-5" aria-hidden />
              </Link>
            );
          })}
        </Fragment>
      ))}
      <div className="flex-1" />
      <button
        type="button"
        onClick={openDashboardDrawer}
        title="Mở menu"
        aria-label="Mở menu"
        className="flex h-11 w-12 shrink-0 items-center justify-center rounded-[10px] text-white/70 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-2 focus-visible:outline-heritage-gold"
      >
        <Menu className="size-5" aria-hidden />
      </button>
    </aside>
  );
}

export default function DashboardSidebar() {
  const { isAdmin, isEditor } = useUser();
  const pathname = usePathname();
  const groups = navGroupsFor({ isAdmin, isEditor });
  if (groups.length === 0) return null;
  const active = activeNavHref(pathname, groups);

  return (
    <>
      <AdminRail groups={groups} activeHref={active} />
      <aside className="hidden w-60 shrink-0 flex-col bg-heritage-red lg:flex">
        <div className="flex-1 overflow-y-auto px-3 py-4">
          <p className="mb-2 px-3 text-[10px] font-bold uppercase tracking-widest text-white/50">
            Quản trị
          </p>
          <AdminNavGroups groups={groups} activeHref={active} />
        </div>
        <div className="bg-black/10 p-4">
          <div className="rounded-lg bg-white/10 p-3 text-center">
            <p className="text-[10px] italic leading-relaxed text-white/60">
              &ldquo;Cây có cội mới nảy cành xanh lá, nước có nguồn mới bể rộng sông sâu.&rdquo;
            </p>
          </div>
        </div>
      </aside>
    </>
  );
}
