import { describe, expect, it } from "vitest";
import { groupSessions, normalizeForSearch } from "@/app/ai-advisor/lib/groupSessions";
import { firstName } from "@/app/ai-advisor/lib/firstName";

// ICT = UTC+7. "now" is 2026-12-02 09:00 ICT (02:00 UTC).
const NOW = new Date("2026-12-02T02:00:00.000Z");
const s = (id: string, updatedAt: string, pinned = false) => ({ id, updatedAt, pinned });

describe("groupSessions (ICT boundaries)", () => {
  it("00:00 ICT today is Hôm nay, 23:59 ICT yesterday is 7 ngày trước", () => {
    const groups = groupSessions(
      [
        s("midnight", "2026-12-01T17:00:00.000Z"), // 2026-12-02 00:00 ICT
        s("lastMinute", "2026-12-01T16:59:59.000Z"), // 2026-12-01 23:59:59 ICT
      ],
      NOW,
    );
    expect(groups.map((g) => [g.label, g.sessions.map((x) => x.id)])).toEqual([
      ["Hôm nay", ["midnight"]],
      ["7 ngày trước", ["lastMinute"]],
    ]);
  });

  it("an evening UTC timestamp that is already tomorrow in ICT counts as today", () => {
    const now = new Date("2026-12-01T17:30:00.000Z"); // 2026-12-02 00:30 ICT
    const groups = groupSessions([s("a", "2026-12-01T17:10:00.000Z")], now);
    expect(groups[0].label).toBe("Hôm nay");
  });

  it("pinned first, then 7 days, then months newest first (year shown when not current)", () => {
    const groups = groupSessions(
      [
        s("week", "2026-11-26T03:00:00.000Z"),
        s("nov", "2026-11-10T03:00:00.000Z"),
        s("pin", "2025-01-01T03:00:00.000Z", true),
        s("oct", "2026-10-03T03:00:00.000Z"),
        s("old", "2025-11-03T03:00:00.000Z"),
      ],
      NOW,
    );
    expect(groups.map((g) => g.label)).toEqual(["Đã ghim", "7 ngày trước", "Tháng 11", "Tháng 10", "Tháng 11/2025"]);
  });

  it("8 days ago falls into its month group", () => {
    const groups = groupSessions([s("eight", "2026-11-24T03:00:00.000Z")], NOW);
    expect(groups[0].label).toBe("Tháng 11");
  });
});

describe("normalizeForSearch", () => {
  it("is accent- and case-insensitive, đ → d", () => {
    expect(normalizeForSearch("Đời Thứ Sáu")).toBe("doi thu sau");
    expect(normalizeForSearch("  Cách XƯNG hô ")).toBe("cach xung ho");
  });
});

describe("firstName", () => {
  it("drops the Phạm Phú clan surname", () => {
    expect(firstName("Phạm Phú Quốc Bảo")).toBe("Quốc Bảo");
  });
  it("falls back to the last token for other names", () => {
    expect(firstName("Nguyễn Văn An")).toBe("An");
    expect(firstName("Bảo")).toBe("Bảo");
  });
  it("returns null for empty names", () => {
    expect(firstName("  ")).toBeNull();
    expect(firstName(null)).toBeNull();
  });
});
