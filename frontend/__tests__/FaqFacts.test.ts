import { describe, it, expect } from "vitest";
import { FAQ_CHIPS } from "@/app/ai-advisor/data";

describe("FAQ_CHIPS — FIX-04 DB Facts & Copy Accuracy", () => {
  const allText = FAQ_CHIPS.map((c) => `${c.label}\n${c.question}\n${c.answer}`).join("\n---\n");

  it("uses accurate member count 4.031 and does not contain 'hơn 2.000'", () => {
    expect(allText).toContain("4.031");
    expect(allText.toLowerCase()).not.toContain("hơn 2.000");
  });

  it("records Phạm Phú Thứ birth/death years as 1820 and 1881 (not 1821 – 1882)", () => {
    const pptChip = FAQ_CHIPS.find((c) => c.label.includes("Phạm Phú Thứ"));
    expect(pptChip).toBeDefined();
    expect(pptChip!.answer).toContain("1820");
    expect(pptChip!.answer).toContain("1881");
    expect(allText).not.toMatch(/1821\s*[–-]\s*1882/);
  });

  it("does not claim 'Mỗi thành viên trong gia phả đều có ngày giỗ'", () => {
    expect(allText).not.toContain("Mỗi thành viên trong gia phả đều có ngày giỗ");
  });

  it("does not contain the typo 'quán trị viên'", () => {
    expect(allText.toLowerCase()).not.toContain("quán trị viên");
  });
});
