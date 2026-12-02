import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import MiniFamilyTree, {
  type MiniFamilyTreeChild,
  type MiniFamilyTreeRoot,
} from "@/components/chat/cards/MiniFamilyTree";

const ROOT_PERSON: MiniFamilyTreeRoot = {
  id: "0911c310-31cd-43c2-a705-67770bd074df",
  full_name: "ÔNG THỦY TỔ Phạm Phú Điều",
  gender: "male",
  generation: 1,
  is_deceased: true,
};

const INITIAL_CHILDREN: MiniFamilyTreeChild[] = [
  { id: "fc22c7b0-5e7a-4c13-977e-0cdcc29cd5fa", full_name: "Phạm Phú Sĩ", gender: "male", is_deceased: true },
  { id: "2a15f9c1-47a8-4106-85e8-1f223725e124", full_name: "Phạm Phú Tài", gender: "male", is_deceased: true },
  { id: "fb01635d-6cb4-489a-acde-a0afd1b517ba", full_name: "Phạm Xuân Lược", gender: "male", is_deceased: true },
];

describe("MiniFamilyTree — FIX-03 Regression Suite", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("renders root and exactly 1 generation down (3 children, no grandchildren) with /dashboard/members/<id> links", () => {
    render(<MiniFamilyTree root={ROOT_PERSON} initialChildren={INITIAL_CHILDREN} />);

    expect(screen.getByText("Phả hệ trực hệ (1 đời kế tiếp)")).toBeInTheDocument();
    expect(screen.getByText("Đời 1")).toBeInTheDocument();

    const links = screen.getAllByRole("link");
    // Root + 3 direct children = 4 links (no grandchildren)
    expect(links).toHaveLength(4);

    const rootLink = screen.getByRole("link", { name: /ÔNG THỦY TỔ Phạm Phú Điều/i });
    expect(rootLink).toHaveAttribute(
      "href",
      "/dashboard/members/0911c310-31cd-43c2-a705-67770bd074df",
    );

    for (const child of INITIAL_CHILDREN) {
      const childLink = screen.getByRole("link", { name: new RegExp(child.full_name, "i") });
      expect(childLink).toHaveAttribute("href", `/dashboard/members/${child.id}`);
    }
  });

  it("renders empty-children message when initialChildren is []", () => {
    render(<MiniFamilyTree root={ROOT_PERSON} initialChildren={[]} />);

    expect(
      screen.getByText("Chưa có thông tin con cái trong gia phả"),
    ).toBeInTheDocument();
    // Only the root link should be rendered
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  it("filters fetched relationships to only direct children (1 generation down)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        relationships: [
          {
            direction: "child",
            targetPerson: { id: "fc22c7b0-5e7a-4c13-977e-0cdcc29cd5fa", full_name: "Phạm Phú Sĩ", gender: "male" },
          },
          {
            direction: "grandchild",
            targetPerson: { id: "grandchild-001", full_name: "Cháu Nội Giả Định", gender: "male" },
          },
          {
            direction: "parent",
            targetPerson: { id: "parent-001", full_name: "Cha Giả Định", gender: "male" },
          },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<MiniFamilyTree root={ROOT_PERSON} />);

    await waitFor(() => {
      expect(screen.getByRole("link", { name: /Phạm Phú Sĩ/i })).toBeInTheDocument();
    });

    expect(screen.queryByText("Cháu Nội Giả Định")).not.toBeInTheDocument();
    expect(screen.queryByText("Cha Giả Định")).not.toBeInTheDocument();
    expect(screen.getAllByRole("link")).toHaveLength(2);
    expect(screen.getByText("Con trai")).toBeInTheDocument();
  });

  it("shows error state with retry button on HTTP failure", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<MiniFamilyTree root={ROOT_PERSON} />);

    await waitFor(() => {
      expect(screen.getByText(/Không thể tải thông tin con cái lúc này/i)).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: /Thử lại/i })).toBeInTheDocument();
  });
});
