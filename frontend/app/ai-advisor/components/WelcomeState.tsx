import type { ReactNode } from "react";
import { ArrowUpRight, CalendarHeart, GitFork, Landmark, ScrollText, Users } from "lucide-react";

export interface WelcomeSuggestion {
  title: string;
  question: string;
  icon: typeof Users;
}

/** The four starter cards of pen 07; each sends its example question. */
export const WELCOME_SUGGESTIONS: WelcomeSuggestion[] = [
  { title: "Tra cứu thành viên", question: "Phạm Phú Thứ thuộc đời thứ mấy?", icon: Users },
  { title: "Quan hệ xưng hô", question: "Tôi nên gọi Phạm Phú Lâm là gì?", icon: GitFork },
  { title: "Ngày giỗ & lễ", question: "Các ngày giỗ tổ trong năm", icon: CalendarHeart },
  { title: "Lịch sử dòng họ", question: "Thủy tổ Phạm Phú Điều là ai?", icon: ScrollText },
];

interface WelcomeStateProps {
  firstName: string | null;
  /** The composer, placed between the greeting and the cards as in the design. */
  composer: ReactNode;
  onSuggestion: (question: string) => void;
}

/** Empty-thread state (pen 07 "Center"): seal, greeting with the member's name, composer, 4 cards. */
export default function WelcomeState({ firstName, composer, onSuggestion }: WelcomeStateProps) {
  return (
    <div className="mx-auto flex w-full max-w-[792px] flex-col items-center gap-7 px-4 py-8 sm:py-10">
      <div className="flex w-[calc(100%+8rem)] max-w-[calc(100vw-2rem)] flex-col items-center gap-3.5 text-center">
        <span className="flex size-14 items-center justify-center rounded-full border border-heritage-gold/30 bg-heritage-red text-white shadow-[0_8px_24px_rgba(179,29,29,0.25)]">
          <Landmark className="size-[26px]" aria-hidden />
        </span>
        <h1 className="text-balance font-serif text-[26px] font-bold leading-tight text-stone-900 sm:text-[32px]">
          {firstName ? `Chào ${firstName}, hôm nay bạn muốn tìm hiểu điều gì?` : "Hôm nay bạn muốn tìm hiểu điều gì?"}
        </h1>
        <p className="text-[15px] text-stone-500">
          Hỏi về thành viên, quan hệ xưng hô, ngày giỗ hay lịch sử dòng họ Phạm Phú.
        </p>
      </div>
      {composer}
      <ul className="grid w-full grid-cols-1 gap-2.5 sm:grid-cols-2" aria-label="Gợi ý câu hỏi">
        {WELCOME_SUGGESTIONS.map(({ title, question, icon: Icon }) => (
          <li key={title}>
            <button
              type="button"
              onClick={() => onSuggestion(question)}
              className="group flex w-full items-center gap-3 rounded-2xl border border-altar-wood/10 bg-white/50 p-3.5 text-left transition-colors hover:border-heritage-red/25 hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heritage-red"
            >
              <span className="flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-heritage-red/[0.06] text-heritage-red">
                <Icon className="size-[17px]" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[13.5px] font-semibold text-stone-900">{title}</span>
                <span className="mt-0.5 block truncate text-[12.5px] text-stone-500">{question}</span>
              </span>
              <ArrowUpRight
                className="size-[15px] shrink-0 text-stone-400 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-heritage-red"
                aria-hidden
              />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
