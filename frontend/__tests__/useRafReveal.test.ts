import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRafReveal } from "@/lib/ai/useRafReveal";

let now = 0;
let queue: Array<{ id: number; cb: FrameRequestCallback }> = [];
let nextId = 1;

function setReducedMotion(matches: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

/** Advance the fake clock by `ms` and flush one frame. */
function frame(ms: number) {
  now += ms;
  const pending = queue;
  queue = [];
  act(() => {
    for (const { cb } of pending) cb(now);
  });
}

beforeEach(() => {
  now = 0;
  queue = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextId++;
    queue.push({ id, cb });
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    queue = queue.filter((f) => f.id !== id);
  });
  setReducedMotion(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useRafReveal", () => {
  const text = "Cụ Phạm Phú Thứ (1821–1882) là danh thần triều Nguyễn.";

  it("reveals progressively over ~600ms and finishes with the full text", () => {
    const { result } = renderHook(() => useRafReveal(text));
    expect(result.current.visible).toBe("");
    expect(result.current.done).toBe(false);

    frame(0); // first frame pins the start time
    frame(300);
    const mid = result.current.visible;
    expect(mid.length).toBeGreaterThan(0);
    expect(mid.length).toBeLessThan(text.length);
    expect(text.startsWith(mid)).toBe(true);

    frame(300);
    expect(result.current.visible).toBe(text);
    expect(result.current.done).toBe(true);
    expect(queue).toHaveLength(0);
  });

  it("skips the animation under prefers-reduced-motion", () => {
    setReducedMotion(true);
    const { result } = renderHook(() => useRafReveal(text));
    expect(result.current.visible).toBe(text);
    expect(result.current.done).toBe(true);
    expect(queue).toHaveLength(0);
  });

  it("returns the full text immediately when inactive", () => {
    const { result } = renderHook(() => useRafReveal(text, { active: false }));
    expect(result.current).toEqual({ visible: text, done: true });
  });

  it("restarts from empty when the text changes", () => {
    const { result, rerender } = renderHook(({ t }: { t: string }) => useRafReveal(t), {
      initialProps: { t: "abc" },
    });
    frame(0);
    frame(600);
    expect(result.current.visible).toBe("abc");

    rerender({ t: "xyz123" });
    expect(result.current.visible).toBe("");
    frame(0);
    frame(600);
    expect(result.current.visible).toBe("xyz123");
  });
});
