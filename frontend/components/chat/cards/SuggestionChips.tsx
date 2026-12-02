import { CornerDownRight } from "lucide-react";

interface SuggestionChipsProps {
  suggestions: string[];
  /** Absent → static chips (admin view). */
  onPick?: (suggestion: string) => void;
  disabled?: boolean;
}

/** "Câu hỏi gợi ý" follow-ups (pen 07c "Follow-ups"); clicking one sends it. */
export default function SuggestionChips({ suggestions, onPick, disabled }: SuggestionChipsProps) {
  if (suggestions.length === 0) return null;
  return (
    <div className="flex flex-col gap-2" data-testid="suggestions">
      <span className="text-xs font-semibold text-stone-400">Câu hỏi gợi ý</span>
      <div className="flex flex-wrap gap-2">
        {suggestions.map((s) => (
          <button
            key={s}
            type="button"
            onClick={onPick ? () => onPick(s) : undefined}
            disabled={!onPick || disabled}
            className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-altar-wood/10 bg-white px-3 py-2 text-left text-[12.5px] font-medium text-stone-700 transition-colors enabled:hover:border-heritage-red/30 enabled:hover:text-heritage-red disabled:cursor-default focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heritage-red"
          >
            <CornerDownRight className="size-[13px] shrink-0 text-stone-500" aria-hidden />
            <span className="min-w-0">{s}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
