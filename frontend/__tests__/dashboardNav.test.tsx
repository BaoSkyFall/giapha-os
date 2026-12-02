import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DASHBOARD_NAV_GROUPS,
  activeHref,
  activeNavHref,
  navGroupsFor,
  openDashboardDrawer,
} from "@/lib/dashboardNav";

let mockPath = "/dashboard/chat-history";
let mockRole: { isAdmin: boolean; isEditor: boolean; role: string } = {
  isAdmin: true,
  isEditor: true,
  role: "admin",
};

vi.mock("next/navigation", () => ({
  usePathname: () => mockPath,
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/components/UserProvider", () => ({
  useUser: () => ({
    user: null,
    profile: { role: mockRole.role },
    isAdmin: mockRole.isAdmin,
    isEditor: mockRole.isEditor,
  }),
}));

import DashboardSidebar from "@/components/DashboardSidebar";
import DashboardDrawer from "@/components/DashboardDrawer";

describe("dashboard nav config", () => {
  it("has no duplicate hrefs, so one item is active per route", () => {
    const hrefs = DASHBOARD_NAV_GROUPS.flatMap((g) => g.items.map((i) => i.href));
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  it("groups admin items as in the Pencil sidebar", () => {
    expect(DASHBOARD_NAV_GROUPS.map((g) => g.label)).toEqual([
      "Nội dung",
      "Gia phả & Dữ liệu",
      "Trợ lý AI",
      "Hệ thống",
    ]);
    const system = DASHBOARD_NAV_GROUPS.find((g) => g.key === "system");
    expect(system?.items.map((i) => i.label)).toEqual(["Quản lý người dùng", "Lịch sử đăng nhập"]);
  });

  it("gives editors only the additional-data-requests item and members nothing", () => {
    const editor = navGroupsFor({ isAdmin: false, isEditor: true });
    expect(editor.flatMap((g) => g.items.map((i) => i.key))).toEqual(["additional-data-requests"]);
    expect(navGroupsFor({ isAdmin: false, isEditor: false })).toEqual([]);
  });

  it("picks the longest matching href and respects path segments", () => {
    const hrefs = ["/", "/dashboard/events", "/dashboard/events/manage", "/blog"];
    expect(activeHref("/dashboard/events/manage/new", hrefs)).toBe("/dashboard/events/manage");
    expect(activeHref("/dashboard/events", hrefs)).toBe("/dashboard/events");
    expect(activeHref("/blogger", hrefs)).toBeNull();
    expect(activeHref("/", hrefs)).toBe("/");
    expect(activeNavHref("/dashboard/members", DASHBOARD_NAV_GROUPS)).toBeNull();
  });
});

describe("DashboardSidebar", () => {
  beforeEach(() => {
    mockPath = "/dashboard/chat-history";
    mockRole = { isAdmin: true, isEditor: true, role: "admin" };
  });

  it("marks exactly one link as the current page in the sidebar and in the rail", () => {
    render(<DashboardSidebar />);
    const current = screen.getAllByRole("link", { current: "page" });
    // one in the tablet rail, one in the desktop sidebar
    expect(current).toHaveLength(2);
    current.forEach((a) => expect(a.getAttribute("href")).toBe("/dashboard/chat-history"));
  });

  it("collapses and expands a group", () => {
    render(<DashboardSidebar />);
    const toggle = screen.getByRole("button", { name: /Hệ thống/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Lịch sử đăng nhập", { selector: "a" })).toBeNull();
  });

  it("renders nothing for members", () => {
    mockRole = { isAdmin: false, isEditor: false, role: "member" };
    const { container } = render(<DashboardSidebar />);
    expect(container.innerHTML).toBe("");
  });
});

describe("DashboardDrawer", () => {
  beforeEach(() => {
    mockPath = "/dashboard/chat-history";
    mockRole = { isAdmin: true, isEditor: true, role: "admin" };
    window.history.replaceState(null, "", mockPath);
  });

  it("opens on request with only the active admin group expanded, and closes on Escape", () => {
    render(<DashboardDrawer displayName="Phạm Phú Quốc Bảo" />);
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => openDashboardDrawer());
    const dialog = screen.getByRole("dialog", { name: "Menu điều hướng" });
    expect(within(dialog).getByText("Quản trị viên")).toBeTruthy();
    expect(within(dialog).getByRole("link", { name: /Gia phả/ })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: /Trợ lý AI/ }).getAttribute("aria-expanded")).toBe("true");
    expect(within(dialog).getByRole("button", { name: /Hệ thống/ }).getAttribute("aria-expanded")).toBe("false");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows only public links to members and closes on scrim click", () => {
    mockRole = { isAdmin: false, isEditor: false, role: "member" };
    render(<DashboardDrawer displayName="Phạm Thị Lan" />);
    act(() => openDashboardDrawer());
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).queryByText("Quản trị")).toBeNull();
    expect(within(dialog).getByText("Thành viên")).toBeTruthy();
    fireEvent.click(screen.getByTestId("drawer-scrim"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
