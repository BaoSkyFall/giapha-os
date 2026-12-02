import { readFileSync } from "node:fs";
import path from "node:path";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import StructuredAnswer from "@/components/chat/cards/StructuredAnswer";

const DIR = path.resolve(__dirname, "../fixtures/structured");
// Fresh copy per call: fixtures are shared read-only data.
const load = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(path.join(DIR, `${name}.json`), "utf8"));

describe("StructuredAnswer (shared fixtures)", () => {
  it("person: header, profile link via profileHref, Thần chủ and fact grid", () => {
    render(<StructuredAnswer payload={load("person")} content="x" />);
    const card = screen.getByTestId("person-card");
    expect(within(within(card).getByTestId("person-card-header")).getByText("Cụ Phạm Phú Thần Chủ Mẫu")).toBeInTheDocument();
    expect(within(card).getByText(/Đời 9 · tự là Văn Mẫu · Phái Nhất/)).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: /Xem hồ sơ/ })).toHaveAttribute(
      "href",
      "/dashboard/members/11111111-1111-4111-8111-111111111111",
    );
    expect(card.querySelector('[data-fact="than_chu"]')).toHaveTextContent("Đệ cửu thế tổ khảo");
    expect(card.querySelector('[data-fact="mo_phan"]')).toHaveTextContent("Mộ tại xứ Gò Mả");
    expect(card.querySelector('[data-fact="gio"]')).toHaveTextContent("24/11 Âm lịch");
    expect(card.querySelector('[data-fact="hau_due"]')).toHaveTextContent("37 người");
    expect(screen.getByTestId("sources")).toHaveTextContent("Gia phả họ Phạm Phú");
    expect(screen.getAllByRole("button", { name: /Con cái của cụ là ai\?/ })).toHaveLength(1);
  });

  it("person_public_living: only present fields, no fact grid", () => {
    render(<StructuredAnswer payload={load("person_public_living")} content="x" />);
    const card = screen.getByTestId("person-card");
    expect(within(within(card).getByTestId("person-card-header")).getByText("Phạm Phú Kiểm B")).toBeInTheDocument();
    for (const fact of ["than_chu", "mo_phan", "gio", "hau_due"]) {
      expect(card.querySelector(`[data-fact="${fact}"]`)).toBeNull();
    }
  });

  it("Hậu duệ is hidden when descendant_count is 0 or missing (AC8)", () => {
    for (const count of [0, undefined]) {
      const p = load("person");
      const person = (p.data as { primary_person: Record<string, unknown> }).primary_person;
      if (count === undefined) delete person.descendant_count;
      else person.descendant_count = count;
      const { unmount } = render(<StructuredAnswer payload={p} content="x" />);
      const card = screen.getByTestId("person-card");
      expect(card.querySelector('[data-fact="hau_due"]')).toBeNull();
      expect(card.querySelector('[data-fact="gio"]')).not.toBeNull();
      unmount();
    }
  });

  it("assumed lunar death date is flagged", () => {
    const p = load("person");
    const person = (p.data as { primary_person: Record<string, unknown> }).primary_person;
    person.death_anniversary_lunar = { day: 3, month: 2, source: "assumed_lunar", text: "ngày 3 tháng 2" };
    render(<StructuredAnswer payload={p} content="x" />);
    expect(screen.getByTestId("person-card").querySelector('[data-fact="gio"]')).toHaveTextContent(
      "3/2 Âm lịch(theo ghi chép)",
    );
  });

  it("hostile payload: non-UUID id gets no link, payload URLs are ignored", () => {
    const p = load("person");
    const person = (p.data as { primary_person: Record<string, unknown> }).primary_person;
    person.id = "not-a-uuid";
    person.profile_url = "javascript:alert(1)";
    person.avatar_url = "javascript:alert(1)";
    const { container } = render(<StructuredAnswer payload={p} content="x" />);
    expect(screen.getByTestId("person-card")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Xem hồ sơ/ })).toBeNull();
    expect(container.innerHTML).not.toContain("javascript:");
    expect(container.querySelector("img")).toBeNull();
  });

  it("relationship: path A → ... → B and a 2-row xưng hô table", () => {
    render(<StructuredAnswer payload={load("relationship")} content="x" />);
    const card = screen.getByTestId("relationship-card");
    expect(within(card).getAllByTestId("path-node")).toHaveLength(2);
    expect(within(card).getByTestId("path-label")).toHaveTextContent("Phạm Phú Kiểm Cha");
    const rows = within(screen.getByTestId("xung-ho-table")).getAllByRole("row");
    expect(rows).toHaveLength(3); // header + 2
    expect(rows[1]).toHaveTextContent("Phạm Phú Kiểm A gọi Phạm Phú Kiểm B");
    expect(rows[1]).toHaveTextContent("“Em”");
    expect(rows[2]).toHaveTextContent("Phạm Phú Kiểm B gọi Phạm Phú Kiểm A");
    expect(card).toHaveTextContent("tục lệ từng địa phương");
  });

  it("disambiguation: picking a candidate calls back; selection is marked", () => {
    const onPick = vi.fn();
    const p = load("disambiguation");
    const { rerender } = render(<StructuredAnswer payload={p} content="x" onPickCandidate={onPick} />);
    const options = within(screen.getByTestId("candidate-picker")).getAllByRole("button");
    expect(options).toHaveLength(2);
    expect(options[0]).toHaveTextContent("Phạm Phú Thử");
    expect(options[0]).not.toHaveTextContent("(đời 9");
    fireEvent.click(options[1]);
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ person_id: "55555555-5555-4555-8555-555555555555" }));
    rerender(
      <StructuredAnswer
        payload={p}
        content="x"
        onPickCandidate={onPick}
        selectedCandidateId="55555555-5555-4555-8555-555555555555"
      />,
    );
    expect(within(screen.getByTestId("candidate-picker")).getAllByRole("button")[1]).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("disambiguation with many candidates collapses behind “Xem thêm N người”", () => {
    const p = load("disambiguation");
    const base = (p.candidates as Array<Record<string, unknown>>)[0];
    p.candidates = Array.from({ length: 7 }, (_, i) => ({
      ...base,
      person_id: `${i}4444444-4444-4444-8444-444444444444`,
      generation: i + 1,
    }));
    render(<StructuredAnswer payload={p} content="x" onPickCandidate={() => undefined} />);
    const picker = screen.getByTestId("candidate-picker");
    expect(within(picker).getAllByRole("button", { pressed: false })).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: /Xem thêm 3 người/ }));
    expect(within(picker).getAllByRole("button", { pressed: false })).toHaveLength(7);
  });

  it("readOnly (admin): candidates and suggestions are not clickable", () => {
    const onPick = vi.fn();
    render(<StructuredAnswer payload={load("disambiguation")} content="x" readOnly onPickCandidate={onPick} />);
    const option = within(screen.getByTestId("candidate-picker")).getAllByRole("button")[0];
    expect(option).toBeDisabled();
    fireEvent.click(option);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("suggestion chips send their text", () => {
    const onSuggestion = vi.fn();
    render(<StructuredAnswer payload={load("person")} content="x" onPickSuggestion={onSuggestion} />);
    fireEvent.click(screen.getByRole("button", { name: /Ngày giỗ năm nay là ngày nào\?/ }));
    expect(onSuggestion).toHaveBeenCalledWith("Ngày giỗ năm nay là ngày nào?");
  });

  it("lunar conversion and anniversaries render the lunar card", () => {
    const { unmount } = render(<StructuredAnswer payload={load("lunar_conversion")} content="x" />);
    expect(screen.getByTestId("lunar-card")).toHaveTextContent("21/1/1985");
    expect(screen.getByTestId("lunar-card")).toHaveTextContent("1/1/1985");
    expect(screen.getByTestId("lunar-card")).toHaveTextContent("Ất Sửu");
    unmount();
    render(<StructuredAnswer payload={load("lunar_anniversaries")} content="x" />);
    const card = screen.getByTestId("lunar-card");
    expect(within(card).getByRole("link", { name: "Phạm Phú Thần Chủ Mẫu" })).toHaveAttribute(
      "href",
      "/dashboard/members/11111111-1111-4111-8111-111111111111",
    );
    expect(card).toHaveTextContent("Còn 11 ngày");
  });

  it("unknown type: message as markdown when content is empty, plus chips; no card", () => {
    render(<StructuredAnswer payload={load("unknown_type")} content="" />);
    const root = screen.getByTestId("structured-answer");
    expect(root).toHaveTextContent("Nội dung từ một loại thẻ mới");
    expect(screen.getByTestId("sources")).toBeInTheDocument();
    expect(screen.getByTestId("suggestions")).toBeInTheDocument();
    expect(screen.queryByTestId("person-card")).toBeNull();
  });

  it("bad_version and garbage render nothing (caller shows content only)", () => {
    const { container, rerender } = render(<StructuredAnswer payload={load("bad_version")} content="x" />);
    expect(container).toBeEmptyDOMElement();
    rerender(<StructuredAnswer payload={{ type: "person" }} content="x" />);
    expect(container).toBeEmptyDOMElement();
    rerender(<StructuredAnswer payload={null} content="x" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("not_found and answer fallback parse without cards", () => {
    for (const name of ["not_found", "answer_llm_fallback"]) {
      const { unmount } = render(<StructuredAnswer payload={load(name)} content="x" />);
      expect(screen.getByTestId("structured-answer")).toBeInTheDocument();
      expect(screen.queryByTestId("person-card")).toBeNull();
      unmount();
    }
  });
});

describe("PersonCard mini family tree (PR #3 review)", () => {
  it("shows the person as root with one generation of children and links the full tree", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          relationships: [
            { direction: "child", targetPerson: { id: "22222222-2222-4222-8222-222222222222", full_name: "Phạm Phú Con Một", gender: "male" } },
            { direction: "parent", targetPerson: { id: "33333333-3333-4333-8333-333333333333", full_name: "Phạm Phú Cha", gender: "male" } },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      render(<StructuredAnswer payload={load("person")} content="x" />);
      const tree = screen.getByTestId("person-mini-tree");
      expect(await within(tree).findByText("Phạm Phú Con Một")).toBeInTheDocument();
      expect(within(tree).queryByText("Phạm Phú Cha")).toBeNull();
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/persons/11111111-1111-4111-8111-111111111111/relationships",
        expect.anything(),
      );
      await waitFor(() =>
        expect(within(tree).getByRole("link", { name: /Xem cây gia phả/ })).toHaveAttribute(
          "href",
          "/dashboard/members?view=tree&rootId=11111111-1111-4111-8111-111111111111",
        ),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
