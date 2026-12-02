import { describe, expect, it } from "vitest";
import { initialOf } from "@/components/chat/cards/format";

describe("initialOf", () => {
  it("keeps Đ for Phạm Phú Điều (not D)", () => {
    expect(initialOf("Phạm Phú Điều")).toBe("Đ");
  });

  it("keeps diacritics on the first letter and uppercases it", () => {
    expect(initialOf("Phạm Thị Ảnh")).toBe("Ả");
    expect(initialOf("phạm phú ước")).toBe("Ư");
    expect(initialOf("Phạm Phú Thứ")).toBe("T");
  });

  it("handles decomposed (NFD) input as one grapheme", () => {
    expect(initialOf("Phạm Thị Ảnh")).toBe("Ả");
    expect(initialOf("Phạm Thị Ảnh")).toHaveLength(1);
  });

  it("ignores a trailing qualifier and empty names", () => {
    expect(initialOf("Ông Phạm Phú Lâm (đời 9, Phái Nhất)")).toBe("L");
    expect(initialOf("")).toBe("?");
    expect(initialOf(null)).toBe("?");
  });
});
