import Link from "next/link";
import { CalendarDays, CalendarHeart, PartyPopper } from "lucide-react";
import type { LunarPayload } from "@/types/ai-advisor";
import { profileHref } from "@/lib/ai/structured";
import { generationLabel, isoDateVi, lunarDayMonth } from "./format";

function daysUntilLabel(days: number | null | undefined): string | null {
  if (typeof days !== "number") return null;
  if (days === 0) return "Hôm nay";
  if (days === 1) return "Ngày mai";
  return `Còn ${days} ngày`;
}

function Badge({ text }: { text: string }) {
  return (
    <span className="shrink-0 rounded-full bg-heritage-gold/20 px-2 py-0.5 text-[11px] font-semibold text-[#973C00]">
      {text}
    </span>
  );
}

/**
 * Lịch âm answers (not in the pen; built in the 07c card language): a date conversion, the list of
 * upcoming death anniversaries, or a clan festival. Dates are ICT (`timezone: Asia/Ho_Chi_Minh`).
 */
export default function LunarCard({ lunar }: { lunar: LunarPayload }) {
  const { conversion, anniversaries, festival } = lunar;
  return (
    <div className="@container flex flex-col gap-3" data-testid="lunar-card">
      {conversion && (
        <div className="flex items-center gap-4 rounded-[14px] border border-altar-wood/10 bg-white p-4">
          <span className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-heritage-red/[0.06] text-heritage-red">
            <CalendarDays className="size-6" aria-hidden />
          </span>
          <dl className="grid min-w-0 flex-1 grid-cols-1 gap-3 @md:grid-cols-2">
            <div>
              <dt className="text-[11.5px] font-semibold text-stone-500">Dương lịch</dt>
              <dd className="text-[15px] font-semibold text-stone-900">
                {conversion.weekday ? `${conversion.weekday}, ` : ""}
                {isoDateVi(conversion.solar_date)}
              </dd>
            </div>
            <div>
              <dt className="text-[11.5px] font-semibold text-stone-500">Âm lịch</dt>
              <dd className="text-[15px] font-semibold text-stone-900">
                {lunarDayMonth(conversion.lunar)}/{conversion.lunar.year}
                {conversion.lunar.can_chi_year && (
                  <span className="ml-1.5 font-serif text-sm italic text-altar-wood">
                    ({conversion.lunar.can_chi_year})
                  </span>
                )}
              </dd>
            </div>
          </dl>
        </div>
      )}

      {anniversaries && anniversaries.length > 0 && (
        <ul className="divide-y divide-altar-wood/10 overflow-hidden rounded-[14px] border border-altar-wood/10 bg-white">
          {anniversaries.map((a) => {
            const href = profileHref(a.person.id);
            const meta = [generationLabel(a.person.generation), a.person.branch].filter(Boolean).join(" · ");
            const until = daysUntilLabel(a.days_until);
            return (
              <li key={`${a.person.id}-${a.solar_date_this_year}`} className="flex items-center gap-3 px-3.5 py-3">
                <CalendarHeart className="size-4 shrink-0 text-heritage-red" aria-hidden />
                <div className="min-w-0 flex-1">
                  {href ? (
                    <Link href={href} className="text-[13.5px] font-semibold text-stone-900 hover:text-heritage-red">
                      {a.person.full_name}
                    </Link>
                  ) : (
                    <span className="text-[13.5px] font-semibold text-stone-900">{a.person.full_name}</span>
                  )}
                  <p className="text-xs text-stone-500">
                    Giỗ {lunarDayMonth({ day: a.lunar_day, month: a.lunar_month, is_leap_month: a.is_leap_month })} âm
                    lịch · {isoDateVi(a.solar_date_this_year)}
                    {meta ? ` · ${meta}` : ""}
                  </p>
                </div>
                {until && <Badge text={until} />}
              </li>
            );
          })}
        </ul>
      )}

      {festival && (
        <div className="flex items-center gap-3 rounded-[14px] border border-altar-wood/10 bg-white p-4">
          <PartyPopper className="size-5 shrink-0 text-heritage-red" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="text-[14px] font-semibold text-stone-900">{festival.name}</p>
            <p className="text-xs text-stone-500">
              {lunarDayMonth({ day: festival.lunar_day, month: festival.lunar_month })} âm lịch ·{" "}
              {isoDateVi(festival.solar_date)}
            </p>
          </div>
          {daysUntilLabel(festival.days_until) && <Badge text={daysUntilLabel(festival.days_until)!} />}
        </div>
      )}
    </div>
  );
}
