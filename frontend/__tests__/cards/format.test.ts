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

import { suggestionPersonId } from "@/components/chat/cards/format";

describe("suggestionPersonId (PR #3 review: pick a same-name person only once)", () => {
  const chi = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", full_name: "Phạm Phú Chi" };
  const boi = { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", full_name: "Phạm Phú Bối" };
  const chien = { id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", full_name: "Phạm Phú Chiến" };

  it("returns the resolved person for a chip that names them", () => {
    const data = { primary_person: chi };
    expect(suggestionPersonId(data, "Cha của Phạm Phú Chi là ai?")).toBe(chi.id);
    expect(suggestionPersonId(data, "Các con của Phạm Phú Chi")).toBe(chi.id);
    expect(suggestionPersonId(data, "Vợ của phạm phú chi là ai?")).toBe(chi.id);
  });

  it("matches whole names only and prefers the longest", () => {
    expect(suggestionPersonId({ primary_person: chi }, "Phạm Phú Chiến là ai?")).toBeUndefined();
    expect(suggestionPersonId({ primary_person: chi, related_persons: [chien] }, "Con của Phạm Phú Chiến")).toBe(chien.id);
  });

  it("picks the person the chip is about among primary / secondary", () => {
    expect(suggestionPersonId({ primary_person: chi, secondary_person: boi }, "Phạm Phú Bối sinh năm nào?")).toBe(boi.id);
  });

  it("does not guess: no name, no data, or two ids with the same name", () => {
    expect(suggestionPersonId({ primary_person: chi }, "Thủy tổ dòng họ là ai?")).toBeUndefined();
    expect(suggestionPersonId(null, "Cha của Phạm Phú Chi là ai?")).toBeUndefined();
    const other = { ...chi, id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" };
    expect(suggestionPersonId({ primary_person: chi, related_persons: [other] }, "Cha của Phạm Phú Chi")).toBeUndefined();
  });
});
