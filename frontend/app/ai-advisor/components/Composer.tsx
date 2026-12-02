"use client";

import { forwardRef, useImperativeHandle, useRef, useState } from "react";
import { ArrowUp, BookOpen, CalendarDays, Square } from "lucide-react";
import type { AnswerMode } from "@/types/ai-advisor";
import { shouldSubmitOnEnter } from "@/lib/ai/ime";

const MAX_LENGTH = 1000;

export interface ComposerHandle {
  focus: () => void;
}

interface ComposerProps {
  mode: AnswerMode;
  onModeChange: (mode: AnswerMode) => void;
  onSend: (text: string) => void;
  onStop: () => void;
  /** An answer is in flight or still being revealed: Send turns into Stop. */
  busy: boolean;
  placeholder: string;
}

const MODES: Array<{ mode: AnswerMode; label: string; icon: typeof BookOpen }> = [
  { mode: "genealogy", label: "Tra cứu gia phả", icon: BookOpen },
  { mode: "lunar", label: "Lịch âm", icon: CalendarDays },
];

/**
 * Composer card (pen 07 "Composer"): auto-growing textarea, mode chips (Tra cứu gia phả / Lịch âm)
 * and a round send button that becomes Stop while an answer is in flight. Enter sends,
 * Shift+Enter adds a line, and Enter that confirms a Vietnamese IME candidate never sends.
 */
const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(
  { mode, onModeChange, onSend, onStop, busy, placeholder },
  ref,
) {
  const [value, setValue] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => ({ focus: () => textareaRef.current?.focus() }), []);

  const trimmed = value.trim();
  const tooLong = value.length > MAX_LENGTH;
  const canSend = trimmed.length > 0 && !busy && !tooLong;

  const resize = (el: HTMLTextAreaElement) => {
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  };

  const submit = () => {
    if (!canSend) return;
    onSend(trimmed);
    setValue("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="flex w-full flex-col gap-3.5 rounded-3xl border border-altar-wood/15 bg-white px-4 pb-3 pt-4 shadow-[0_8px_28px_rgba(62,39,35,0.10),0_1px_2px_rgba(62,39,35,0.05)] transition-colors focus-within:border-heritage-red/30 sm:pl-5"
    >
      <label htmlFor="ai-chat-input" className="sr-only">
        Câu hỏi cho Trợ lý AI
      </label>
      <textarea
        id="ai-chat-input"
        ref={textareaRef}
        rows={1}
        value={value}
        placeholder={placeholder}
        onChange={(e) => {
          setValue(e.target.value);
          resize(e.target);
        }}
        onKeyDown={(e) => {
          if (shouldSubmitOnEnter(e)) {
            e.preventDefault();
            submit();
          }
        }}
        className="max-h-[200px] min-h-[25px] w-full resize-none bg-transparent text-[15.5px] leading-[1.6] text-stone-900 outline-none placeholder:text-stone-400"
      />
      <div className="flex items-center gap-2">
        <div role="radiogroup" aria-label="Chế độ trả lời" className="flex min-w-0 flex-wrap items-center gap-2">
          {MODES.map(({ mode: m, label, icon: Icon }) => {
            const active = m === mode;
            return (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => onModeChange(m)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-[6px] text-[12.5px] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heritage-red ${
                  active
                    ? "border-heritage-red/20 bg-heritage-red/[0.06] font-semibold text-heritage-red"
                    : "border-altar-wood/15 font-medium text-stone-600 hover:border-altar-wood/30 hover:text-stone-900"
                }`}
              >
                <Icon className="size-3.5" aria-hidden />
                {label}
              </button>
            );
          })}
        </div>
        <span className="flex-1" />
        {tooLong && (
          <span className="text-[11.5px] font-semibold text-heritage-red" aria-live="polite">
            {value.length}/{MAX_LENGTH}
          </span>
        )}
        {busy ? (
          <button
            type="button"
            onClick={onStop}
            aria-label="Dừng"
            className="flex size-9 shrink-0 items-center justify-center rounded-full bg-stone-800 text-white transition-colors hover:bg-stone-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-stone-800"
          >
            <Square className="size-3.5 fill-current" aria-hidden />
          </button>
        ) : (
          <button
            type="submit"
            disabled={!canSend}
            aria-label="Gửi"
            className="flex size-9 shrink-0 items-center justify-center rounded-full bg-heritage-red text-white transition-colors hover:bg-heritage-red-dark disabled:bg-heritage-red/30 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heritage-red"
          >
            <ArrowUp className="size-[18px]" aria-hidden />
          </button>
        )}
      </div>
    </form>
  );
});

export default Composer;
