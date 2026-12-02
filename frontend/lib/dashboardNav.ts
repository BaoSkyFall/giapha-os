import {
  BarChart3,
  Bot,
  CalendarDays,
  ChartColumnBig,
  Database,
  FileText,
  GitFork,
  House,
  Info,
  MessageSquareMore,
  MessagesSquare,
  Newspaper,
  Search,
  Settings,
  ShieldCheck,
  Users,
  type LucideIcon,
} from "lucide-react";

export interface DashboardNavItem {
  key: string;
  href: string;
  label: string;
  icon: LucideIcon;
  /** Editors may open it too; every other admin item is admin-only (authz matrix). */
  editor?: boolean;
}

export interface DashboardNavGroup {
  key: string;
  label: string;
  icon: LucideIcon;
  items: DashboardNavItem[];
}

/** Admin navigation, grouped as in the "Admin Sidebar" component of tocphamphu.pen. */
export const DASHBOARD_NAV_GROUPS: DashboardNavGroup[] = [
  {
    key: "content",
    label: "Nội dung",
    icon: FileText,
    items: [
      { key: "blog", href: "/dashboard/blog", label: "Bài viết", icon: FileText },
      {
        key: "events-manage",
        href: "/dashboard/events/manage",
        label: "Quản lý sự kiện",
        icon: CalendarDays,
      },
    ],
  },
  {
    key: "data",
    label: "Gia phả & Dữ liệu",
    icon: Database,
    items: [
      {
        key: "additional-data-requests",
        href: "/dashboard/additional-data-requests",
        label: "Yêu cầu bổ sung",
        icon: MessageSquareMore,
        editor: true,
      },
      { key: "data-center", href: "/dashboard/data", label: "Trung tâm dữ liệu", icon: Database },
      { key: "stats", href: "/dashboard/stats", label: "Thống kê dữ liệu", icon: BarChart3 },
    ],
  },
  {
    key: "ai",
    label: "Trợ lý AI",
    icon: Bot,
    items: [
      {
        key: "chat-history",
        href: "/dashboard/chat-history",
        label: "Lịch sử chat AI",
        icon: MessagesSquare,
      },
      {
        key: "chat-stats",
        href: "/dashboard/chat-stats",
        label: "Thống kê chat AI",
        icon: ChartColumnBig,
      },
    ],
  },
  {
    key: "system",
    label: "Hệ thống",
    icon: Settings,
    items: [
      { key: "users", href: "/dashboard/users", label: "Quản lý người dùng", icon: Users },
      {
        key: "login-history",
        href: "/dashboard/login-history",
        label: "Lịch sử đăng nhập",
        icon: ShieldCheck,
      },
    ],
  },
];

/** Public pages, shown in the header on desktop and in the drawer below `lg`. */
export const PUBLIC_NAV_LINKS: { label: string; href: string; icon: LucideIcon }[] = [
  { label: "Trang chủ", href: "/", icon: House },
  { label: "Giới thiệu", href: "/about", icon: Info },
  { label: "Gia phả", href: "/dashboard/members", icon: GitFork },
  { label: "Tin tức", href: "/blog", icon: Newspaper },
  { label: "Sự kiện", href: "/dashboard/events", icon: CalendarDays },
  { label: "Tra cứu", href: "/dashboard/kinship", icon: Search },
];

/** Groups visible to a role; empty groups are dropped. Non-editors get nothing. */
export function navGroupsFor(role: { isAdmin: boolean; isEditor: boolean }): DashboardNavGroup[] {
  if (!role.isEditor) return [];
  return DASHBOARD_NAV_GROUPS.map((g) => ({
    ...g,
    items: role.isAdmin ? g.items : g.items.filter((i) => i.editor),
  })).filter((g) => g.items.length > 0);
}

function matches(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** The one href that is active for `pathname`: the longest matching one. */
export function activeHref(pathname: string, hrefs: string[]): string | null {
  let best: string | null = null;
  for (const href of hrefs) {
    if (matches(pathname, href) && (!best || href.length > best.length)) best = href;
  }
  return best;
}

/** Window event that asks the dashboard drawer to open (header hamburger, tablet rail). */
export const DASHBOARD_DRAWER_OPEN_EVENT = "dashboard-drawer:open";

export function openDashboardDrawer(): void {
  window.dispatchEvent(new Event(DASHBOARD_DRAWER_OPEN_EVENT));
}

/** Active admin item href for `pathname`, or null. */
export function activeNavHref(pathname: string, groups: DashboardNavGroup[]): string | null {
  return activeHref(
    pathname,
    groups.flatMap((g) => g.items.map((i) => i.href)),
  );
}
