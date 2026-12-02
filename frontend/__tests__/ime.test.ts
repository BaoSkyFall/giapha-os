import { describe, expect, it } from "vitest";
import { isImeComposing, shouldSubmitOnEnter } from "@/lib/ai/ime";

describe("IME-safe Enter", () => {
  it("submits on a plain Enter", () => {
    expect(shouldSubmitOnEnter({ key: "Enter", keyCode: 13 })).toBe(true);
  });

  it("does not submit on Shift+Enter", () => {
    expect(shouldSubmitOnEnter({ key: "Enter", shiftKey: true })).toBe(false);
  });

  it("does not submit while composing (React synthetic event)", () => {
    const e = { key: "Enter", nativeEvent: { isComposing: true } };
    expect(isImeComposing(e)).toBe(true);
    expect(shouldSubmitOnEnter(e)).toBe(false);
  });

  it("does not submit on keyCode 229 (Safari composition confirm)", () => {
    expect(shouldSubmitOnEnter({ key: "Enter", keyCode: 229 })).toBe(false);
    expect(shouldSubmitOnEnter({ key: "Enter", nativeEvent: { keyCode: 229 } })).toBe(false);
  });

  it("ignores other keys", () => {
    expect(shouldSubmitOnEnter({ key: "a" })).toBe(false);
  });
});
