"use client";

import { useEffect, useState, useSyncExternalStore } from "react";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function subscribeReducedMotion(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const mql = window.matchMedia(REDUCED_MOTION_QUERY);
  mql.addEventListener?.("change", onChange);
  return () => mql.removeEventListener?.("change", onChange);
}

function getReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

export interface RafRevealOptions {
  /** Animate the reveal. When false the full text is returned immediately. Default true. */
  active?: boolean;
  /** Total reveal duration in ms. Default 600. */
  durationMs?: number;
}

export interface RafRevealResult {
  /** The prefix of `fullText` to render now. */
  visible: string;
  /** True once the whole text is visible (or the reveal is skipped). */
  done: boolean;
}

/**
 * requestAnimationFrame-paced reveal of a single text delta (the AI service returns one
 * JSON body, so this is a presentation effect, not token streaming). Skipped entirely
 * under `prefers-reduced-motion: reduce` or when `active` is false.
 */
export function useRafReveal(fullText: string, options: RafRevealOptions = {}): RafRevealResult {
  const { active = true, durationMs = 600 } = options;
  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, getReducedMotion, () => false);
  // Count is keyed to the text it belongs to, so a new text starts from 0 without a reset effect.
  const [progress, setProgress] = useState<{ source: string; count: number }>({
    source: "",
    count: 0,
  });

  const animate = active && !reducedMotion && fullText.length > 0;
  const count = progress.source === fullText ? progress.count : 0;

  useEffect(() => {
    if (!animate || count >= fullText.length) return;
    const total = fullText.length;
    const startCount = count;
    const remainingMs = Math.max(1, durationMs * ((total - startCount) / total));
    let start: number | null = null;
    let raf = 0;

    const tick = (now: number) => {
      if (start === null) start = now;
      const t = Math.min(1, (now - start) / remainingMs);
      const next = Math.min(total, startCount + Math.ceil((total - startCount) * t));
      setProgress({ source: fullText, count: next });
      if (next < total) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // `count` is intentionally read only when (re)starting the loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [animate, fullText, durationMs]);

  if (!animate) return { visible: fullText, done: true };
  return { visible: fullText.slice(0, count), done: count >= fullText.length };
}
