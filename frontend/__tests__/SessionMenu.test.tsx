import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import SessionMenu from "@/app/ai-advisor/components/SessionMenu";
import type { SessionMeta } from "@/app/ai-advisor/types";

const base: SessionMeta = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Ai là người đứng đầu tộc Phạm Phú?",
  updatedAt: "2026-12-02T03:00:00.000Z",
  source: "server",
  pinned: false,
  archived: false,
};

function setup(session: SessionMeta) {
  const handlers = {
    onTogglePin: vi.fn(),
    onRename: vi.fn(),
    onToggleArchive: vi.fn(),
    onDelete: vi.fn(),
  };
  render(<SessionMenu session={session} {...handlers} />);
  fireEvent.click(screen.getByRole("button", { name: /Tùy chọn cho/ }));
  return handlers;
}

describe("SessionMenu", () => {
  it("has Ghim lên đầu, Đổi tên, Lưu trữ, Xóa — and no Chia sẻ in the DOM", () => {
    setup(base);
    const items = screen.getAllByRole("menuitem").map((el) => el.textContent?.trim());
    expect(items).toEqual(["Ghim lên đầu", "Đổi tên", "Lưu trữ", "Xóa cuộc trò chuyện"]);
    expect(document.body.textContent).not.toMatch(/Chia sẻ/);
  });

  it("capability detection: rows without boolean `pinned` only offer Xóa", () => {
    setup({ ...base, pinned: undefined, archived: undefined });
    const items = screen.getAllByRole("menuitem").map((el) => el.textContent?.trim());
    expect(items).toEqual(["Xóa cuộc trò chuyện"]);
  });

  it("device-only sessions only offer Xóa", () => {
    setup({ ...base, source: "local", pinned: undefined });
    expect(screen.getAllByRole("menuitem")).toHaveLength(1);
  });

  it("pinned / archived sessions show the inverse labels", () => {
    setup({ ...base, pinned: true, archived: true });
    expect(screen.getByRole("menuitem", { name: "Bỏ ghim" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Bỏ lưu trữ" })).toBeInTheDocument();
  });

  it("each action calls its handler; delete needs a confirmation", () => {
    const h = setup(base);
    fireEvent.click(screen.getByRole("menuitem", { name: "Ghim lên đầu" }));
    expect(h.onTogglePin).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Tùy chọn cho/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Lưu trữ" }));
    expect(h.onToggleArchive).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Tùy chọn cho/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Đổi tên" }));
    expect(h.onRename).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Tùy chọn cho/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Xóa cuộc trò chuyện" }));
    expect(h.onDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("menuitem", { name: "Xóa" }));
    expect(h.onDelete).toHaveBeenCalledTimes(1);
  });

  it("Escape closes the menu", () => {
    setup(base);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
