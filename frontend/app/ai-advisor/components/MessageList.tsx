"use client";

import { useEffect, useRef, useState } from "react";
import { Check, CircleCheck, Copy, Landmark, RefreshCw } from "lucide-react";
import type { CandidatePerson } from "@/types/ai-advisor";
import ChatMessageRenderer from "@/components/chat/ChatMessageRenderer";
import StructuredAnswer from "@/components/chat/cards/StructuredAnswer";
import { useRafReveal } from "@/lib/ai/useRafReveal";
import type { ThreadMessage } from "../types";

export interface ProgressStep {
  step: string;
  label: string;
}

function AiAvatar({ pulse }: { pulse?: boolean }) {
  return (
    <span
      className={`flex size-6 shrink-0 items-center justify-center rounded-full border border-heritage-gold/30 bg-heritage-red text-white sm:size-[30px] ${
        pulse ? "animate-pulse" : ""
      }`}
      aria-hidden
    >
      <Landmark className="size-3 sm:size-[15px]" />
    </span>
  );
}

export function UserBubble({ content }: { content: string }) {
  return (
    <div className="flex justify-end" data-role="user">
      <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-[20px] bg-[#EBE2D3] px-[18px] py-3 text-[15px] leading-[1.6] text-stone-900 sm:max-w-[70%]">
        {content}
      </div>
    </div>
  );
}

/** Progress while the AI service works (labels come from `agent_step` chunks). */
export function ThinkingState({ steps }: { steps: ProgressStep[] }) {
  return (
    <div className="flex gap-2.5 sm:gap-4" data-role="thinking" role="status" aria-live="polite">
      <AiAvatar pulse />
      <div className="flex min-w-0 flex-col gap-2 pt-1">
        <p className="flex items-center gap-2 text-sm text-stone-500">
          <span className="flex gap-1" aria-hidden>
            <span className="size-1.5 animate-bounce rounded-full bg-heritage-red [animation-delay:-0.3s]" />
            <span className="size-1.5 animate-bounce rounded-full bg-heritage-red [animation-delay:-0.15s]" />
            <span className="size-1.5 animate-bounce rounded-full bg-heritage-red" />
          </span>
          Đang tìm kiếm trong gia phả...
        </p>
        {steps.length > 0 && (
          <ol className="flex flex-col gap-1.5 border-l border-heritage-red/20 pl-3">
            {steps.map((s, i) => {
              const done = i < steps.length - 1;
              return (
                <li key={`${s.step}-${i}`} className="flex items-center gap-2 text-[12.5px]">
                  {done ? (
                    <CircleCheck className="size-3.5 text-[#00A63E]" aria-hidden />
                  ) : (
                    <span className="size-3 animate-spin rounded-full border-2 border-heritage-red border-t-transparent" aria-hidden />
                  )}
                  <span className={done ? "text-stone-400" : "font-medium text-heritage-red"}>{s.label}</span>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </div>
  );
}

function ActionButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="flex size-[30px] items-center justify-center rounded-lg text-stone-500 transition-colors hover:bg-altar-wood/[0.06] hover:text-stone-800 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-heritage-red"
    >
      {children}
    </button>
  );
}

function AnswerActions({ content, onRegenerate }: { content: string; onRegenerate?: () => void }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <div className="-ml-1.5 flex items-center gap-0.5" data-testid="answer-actions">
      <ActionButton
        label={copied ? "Đã sao chép" : "Sao chép"}
        onClick={() => {
          void navigator.clipboard
            ?.writeText(content)
            .then(() => setCopied(true))
            .catch(() => undefined);
        }}
      >
        {copied ? <Check className="size-[15px] text-[#00A63E]" aria-hidden /> : <Copy className="size-[15px]" aria-hidden />}
      </ActionButton>
      {onRegenerate && (
        <ActionButton label="Tạo lại câu trả lời" onClick={onRegenerate}>
          <RefreshCw className="size-[15px]" aria-hidden />
        </ActionButton>
      )}
    </div>
  );
}

export interface AssistantMessageProps {
  message: ThreadMessage;
  isLast: boolean;
  busy: boolean;
  selectedCandidateId?: string | null;
  onRevealDone?: (key: string) => void;
  onRegenerate?: () => void;
  onPickCandidate?: (c: CandidatePerson) => void;
  onPickSuggestion?: (s: string) => void;
}

/**
 * Assistant turn: the text is revealed over animation frames (one JSON body upstream, so this is
 * a presentation effect, not token streaming), then the structured card, sources, actions and,
 * under the latest answer only, the follow-up suggestions.
 */
export function AssistantMessage({
  message,
  isLast,
  busy,
  selectedCandidateId,
  onRevealDone,
  onRegenerate,
  onPickCandidate,
  onPickSuggestion,
}: AssistantMessageProps) {
  const { visible, done } = useRafReveal(message.content, { active: !!message.revealing });

  const doneRef = useRef(false);
  useEffect(() => {
    if (message.revealing && done && !doneRef.current) {
      doneRef.current = true;
      onRevealDone?.(message.key);
    }
  }, [done, message.revealing, message.key, onRevealDone]);

  const settled = !message.revealing || done;
  // A clarifying question (pick a person) has nothing worth copying or regenerating (pen 07c).
  const asksToPick = ["disambiguation", "clarification"].includes(
    (message.structured as { type?: string } | undefined)?.type ?? "",
  );
  const actions =
    settled && !message.isError && !asksToPick && message.content ? (
      <AnswerActions content={message.content} onRegenerate={isLast && !busy ? onRegenerate : undefined} />
    ) : null;

  return (
    <div className="flex gap-2.5 sm:gap-4" data-role="assistant">
      <AiAvatar />
      <div className="flex min-w-0 flex-1 flex-col gap-3.5 sm:pt-1">
        {message.content && (
          <ChatMessageRenderer
            content={settled ? message.content : visible}
            isStreaming={!settled}
            className={`text-[15px] leading-[1.7] ${message.isError ? "text-heritage-red" : "text-stone-800"}`}
          />
        )}
        {message.stopped && (
          <p className="text-xs font-medium italic text-stone-400" data-testid="stopped">
            Đã dừng
          </p>
        )}
        {settled && message.structured ? (
          <StructuredAnswer
            payload={message.structured}
            content={message.content}
            selectedCandidateId={selectedCandidateId}
            onPickCandidate={onPickCandidate}
            onPickSuggestion={onPickSuggestion}
            showSuggestions={isLast}
            busy={busy}
            actions={actions}
          />
        ) : (
          actions
        )}
      </div>
    </div>
  );
}
