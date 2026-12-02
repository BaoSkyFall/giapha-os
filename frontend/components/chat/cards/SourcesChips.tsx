import { BookOpen, UserRound } from "lucide-react";
import type { ProvenanceSource } from "@/types/ai-advisor";

/** "Nguồn: …" chips from `provenance` (pen 07b/07c "Sources"). Plain labels, never links. */
export default function SourcesChips({ sources }: { sources: ProvenanceSource[] }) {
  if (sources.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="sources">
      <span className="text-xs text-stone-400">Nguồn:</span>
      {sources.map((s) => {
        const Icon = s.source_type === "person" ? UserRound : BookOpen;
        return (
          <span
            key={`${s.source_type}:${s.source_id}`}
            className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-altar-wood/10 bg-white px-2.5 py-1 text-xs font-medium text-stone-600"
            title={s.verified ? "Đã đối chiếu với gia phả" : undefined}
          >
            <Icon className="size-3 shrink-0 text-heritage-red" aria-hidden />
            <span className="truncate">{s.title}</span>
          </span>
        );
      })}
    </div>
  );
}
