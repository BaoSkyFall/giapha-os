"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight, CircleCheck } from "lucide-react";
import type { CandidatePerson } from "@/types/ai-advisor";
import { candidateMeta, displayName, initialOf, stripQualifier } from "./format";

interface CandidatePickerProps {
  candidates: CandidatePerson[];
  /** person_id of the chosen candidate (marked with a red ring). */
  selectedId?: string | null;
  /** Absent or `disabled` → options are not clickable (admin view, answer in flight). */
  onPick?: (candidate: CandidatePerson) => void;
  disabled?: boolean;
}

/** Two or fewer options stack in one narrow column; more go in a 2-column grid (pen 07c). */
const VISIBLE_IN_GRID = 4;

/**
 * Disambiguation options (pen 07c "Options" / "Option Grid"): avatar initial, name and
 * "Đời · Phái – Chi · sinh" meta. Extra options collapse behind "Xem thêm N người".
 */
export default function CandidatePicker({ candidates, selectedId, onPick, disabled }: CandidatePickerProps) {
  const [expanded, setExpanded] = useState(false);
  const grid = candidates.length > 2;
  const limit = grid ? VISIBLE_IN_GRID : candidates.length;
  // Never hide the selected option behind the collapse.
  const selectedIndex = candidates.findIndex((c) => c.person_id === selectedId);
  const visibleCount = expanded ? candidates.length : Math.max(limit, selectedIndex + 1);
  const visible = candidates.slice(0, visibleCount);
  const hidden = candidates.length - visible.length;
  const interactive = !!onPick && !disabled;

  return (
    <div className="@container flex flex-col items-start gap-2" data-testid="candidate-picker">
      <ul
        className={
          grid
            ? "grid w-full grid-cols-1 gap-2 @md:grid-cols-2"
            : "flex w-full max-w-[520px] flex-col gap-2"
        }
        aria-label="Chọn người cần tra cứu"
      >
        {visible.map((c) => {
          const selected = c.person_id === selectedId;
          const meta = candidateMeta(c);
          return (
            <li key={c.person_id} className="min-w-0">
              <button
                type="button"
                onClick={interactive ? () => onPick?.(c) : undefined}
                disabled={!interactive}
                aria-pressed={selected}
                data-selected={selected || undefined}
                className={`group flex w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors disabled:cursor-default ${
                  selected
                    ? "border-heritage-red/40 bg-heritage-red/[0.04]"
                    : "border-altar-wood/10 bg-white enabled:hover:border-heritage-red/30 enabled:hover:bg-heritage-red/[0.02]"
                } focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heritage-red`}
              >
                <span
                  className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[#DFF2FE] text-[13px] font-bold text-[#0084D1]"
                  aria-hidden
                >
                  {initialOf(c.display_name)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13.5px] font-semibold text-stone-900">
                    {displayName({ full_name: stripQualifier(c.display_name), honorific: c.honorific })}
                  </span>
                  {meta && <span className="mt-px block truncate text-xs text-stone-500">{meta}</span>}
                </span>
                {selected ? (
                  <CircleCheck className="size-4 shrink-0 text-heritage-red" aria-label="Đã chọn" />
                ) : (
                  <ChevronRight
                    className="size-4 shrink-0 text-stone-400 transition-transform group-enabled:group-hover:translate-x-0.5"
                    aria-hidden
                  />
                )}
              </button>
            </li>
          );
        })}
      </ul>
      {hidden > 0 && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] font-semibold text-heritage-red transition-colors hover:bg-heritage-red/5"
        >
          Xem thêm {hidden} người
          <ChevronDown className="size-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
}
