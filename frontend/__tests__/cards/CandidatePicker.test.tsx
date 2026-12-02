import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import CandidatePicker, { byGeneration } from "@/components/chat/cards/CandidatePicker";
import type { CandidatePerson } from "@/types/ai-advisor";

const c = (id: string, generation: number | null, extra: Partial<CandidatePerson> = {}): CandidatePerson => ({
  person_id: `${id}aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`.slice(0, 36),
  display_name: "Phạm Phú Thứ",
  honorific: "Ông",
  generation,
  ...extra,
});

describe("CandidatePicker (same-name list)", () => {
  it("orders eldest generation first, unknown đời last, keeps ties stable", () => {
    const list = [c("9", 9), c("x", null), c("6", 6, { birth_year: 1820 }), c("12", 12), c("9b", 9)];
    expect(byGeneration(list).map((x) => x.generation)).toEqual([6, 9, 9, 12, null]);
    expect(byGeneration(list)[1].person_id).toBe(list[0].person_id);
  });

  it("renders options in that order with the allowlisted avatar, initial otherwise", () => {
    render(
      <CandidatePicker
        candidates={[
          c("9", 9, { avatar_url: "https://res.cloudinary.com/demo/a9.jpg" }),
          c("6", 6, { avatar_url: "https://evil.example/x.jpg" }),
        ]}
      />,
    );
    const options = within(screen.getByRole("list", { name: "Chọn người cần tra cứu" })).getAllByRole("button");
    expect(options[0]).toHaveTextContent("Đời 6");
    expect(options[1]).toHaveTextContent("Đời 9");
    expect(within(options[0]).queryByTestId("candidate-avatar")).toBeNull();
    expect(within(options[0]).getByText("T")).toBeInTheDocument();
    expect(within(options[1]).getByTestId("candidate-avatar")).toHaveAttribute(
      "src",
      "https://res.cloudinary.com/demo/a9.jpg",
    );
  });
});
