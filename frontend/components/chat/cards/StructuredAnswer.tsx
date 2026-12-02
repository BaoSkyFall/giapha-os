"use client";

import { useMemo, type ReactNode } from "react";
import type { CandidatePerson, StructuredAnswerPayload } from "@/types/ai-advisor";
import { isKnownStructuredType, parseStructured } from "@/lib/ai/structured";
import ChatMessageRenderer from "@/components/chat/ChatMessageRenderer";
import CandidatePicker from "./CandidatePicker";
import LunarCard from "./LunarCard";
import PersonCard from "./PersonCard";
import AnswerFamilyTree, { treeRootFor } from "./AnswerFamilyTree";
import RelationshipPath from "./RelationshipPath";
import SourcesChips from "./SourcesChips";
import SuggestionChips from "./SuggestionChips";

export interface StructuredAnswerProps {
  /** Raw `structured` value from the stream or a stored message; validated here before use. */
  payload: unknown;
  /** The message's markdown text (rendered by the caller). When empty, `payload.message` is shown. */
  content?: string;
  /** Admin / history view: no clicks on candidates or suggestions. */
  readOnly?: boolean;
  /** Candidate already chosen for this message. */
  selectedCandidateId?: string | null;
  onPickCandidate?: (candidate: CandidatePerson) => void;
  onPickSuggestion?: (suggestion: string) => void;
  /** Show the "Câu hỏi gợi ý" chips (the advisor shows them only under the latest answer). */
  showSuggestions?: boolean;
  /** Disable clicks while an answer is in flight. */
  busy?: boolean;
  /** Answer actions (copy / regenerate), placed between sources and suggestions as in pen 07c. */
  actions?: ReactNode;
}

/** Card part only (no sources or suggestions), by payload type. */
function Cards({
  payload,
  readOnly,
  selectedCandidateId,
  onPickCandidate,
  busy,
}: Pick<StructuredAnswerProps, "readOnly" | "selectedCandidateId" | "onPickCandidate" | "busy"> & {
  payload: StructuredAnswerPayload;
}) {
  const data = payload.data ?? {};
  switch (payload.type) {
    case "person":
      return data.primary_person ? (
        <PersonCard
          person={data.primary_person}
          tree={treeRootFor(payload.meta?.intent, data.primary_person, data.related_persons)}
        />
      ) : null;
    case "relationship":
      return data.relationship ? (
        <RelationshipPath
          relationship={data.relationship}
          primaryPerson={data.primary_person}
          secondaryPerson={data.secondary_person}
        />
      ) : null;
    case "disambiguation":
    case "clarification":
      return payload.candidates && payload.candidates.length > 0 ? (
        <CandidatePicker
          candidates={payload.candidates}
          selectedId={selectedCandidateId}
          onPick={readOnly ? undefined : onPickCandidate}
          disabled={busy}
        />
      ) : null;
    case "person_list": {
      const people = data.related_persons ?? [];
      const tree = treeRootFor(payload.meta?.intent, data.primary_person, data.related_persons);
      return people.length > 0 || tree ? (
        <div className="flex flex-col gap-2">
          {people.map((p) => (
            <PersonCard key={p.id} person={p} compact />
          ))}
          {tree && <AnswerFamilyTree spec={tree} />}
        </div>
      ) : null;
    }
    case "lunar":
      return data.lunar ? <LunarCard lunar={data.lunar} /> : null;
    default:
      return null;
  }
}

/**
 * Dispatches a structured answer to its card. Anything that fails `parseStructured` renders
 * nothing (the caller already shows `content` as markdown); a valid payload of an unknown `type`
 * falls back to its `message` as markdown plus sources and suggestions.
 */
export default function StructuredAnswer({
  payload: raw,
  content = "",
  readOnly = false,
  selectedCandidateId,
  onPickCandidate,
  onPickSuggestion,
  showSuggestions = true,
  busy = false,
  actions,
}: StructuredAnswerProps) {
  const payload = useMemo(() => parseStructured(raw), [raw]);
  if (!payload) return actions ? <>{actions}</> : null;

  const showMessage = !content.trim() && payload.message.trim().length > 0;
  const known = isKnownStructuredType(payload.type);
  const sources = payload.provenance ?? [];
  const suggestions = showSuggestions ? (payload.suggestions ?? []) : [];

  return (
    <div className="flex flex-col gap-3.5" data-testid="structured-answer" data-type={payload.type}>
      {showMessage && <ChatMessageRenderer content={payload.message} />}
      {known && (
        <Cards
          payload={payload}
          readOnly={readOnly}
          selectedCandidateId={selectedCandidateId}
          onPickCandidate={onPickCandidate}
          busy={busy}
        />
      )}
      {sources.length > 0 && <SourcesChips sources={sources} />}
      {actions}
      {suggestions.length > 0 && (
        <SuggestionChips
          suggestions={suggestions}
          onPick={readOnly ? undefined : onPickSuggestion}
          disabled={busy}
        />
      )}
    </div>
  );
}
