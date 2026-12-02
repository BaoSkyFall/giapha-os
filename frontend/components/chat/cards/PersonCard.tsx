"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowUpRight, CalendarHeart, GitFork, MapPin, Users } from "lucide-react";
import type { PersonProfileData } from "@/types/ai-advisor";
import { profileHref } from "@/lib/ai/structured";
import { deathAnniversaryText, displayName, initialOf, personMeta, safeAvatarUrl } from "./format";
import MiniFamilyTree from "./MiniFamilyTree";

interface PersonCardProps {
  person: PersonProfileData;
  /** Hide the fact grid (compact rows in lists). */
  compact?: boolean;
}

/** Gold initial avatar (design 07b "Member Card"), or the allowlisted photo when present. */
function PersonAvatar({ person, size = 44 }: { person: PersonProfileData; size?: number }) {
  const src = safeAvatarUrl(person.avatar_url);
  return (
    <span
      className="flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-[linear-gradient(225deg,#FEE685,#FEF3C6)] font-serif text-lg font-bold text-[#973C00]"
      style={{ width: size, height: size }}
      aria-hidden
    >
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element -- small allowlisted avatar, no layout shift
        <img src={src} alt="" className="size-full object-cover" />
      ) : (
        initialOf(person.full_name)
      )}
    </span>
  );
}

export function PersonHeader({ person }: { person: PersonProfileData }) {
  const href = profileHref(person.id);
  const meta = personMeta(person);
  return (
    <div
      className="flex items-center gap-3.5 rounded-[14px] border border-altar-wood/10 bg-white p-3.5"
      data-testid="person-card-header"
    >
      <PersonAvatar person={person} />
      <div className="min-w-0 flex-1">
        <p className="line-clamp-2 break-words text-[14.5px] font-bold text-stone-900">{displayName(person)}</p>
        {meta && <p className="mt-0.5 line-clamp-2 text-[12.5px] text-stone-500">{meta}</p>}
      </div>
      {href && (
        <Link
          href={href}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-[10px] border border-altar-wood/15 px-3 py-2 text-[12.5px] font-semibold text-stone-700 transition-colors hover:border-heritage-red/40 hover:text-heritage-red focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heritage-red"
        >
          Xem hồ sơ
          <ArrowUpRight className="size-3.5" aria-hidden />
        </Link>
      )}
    </div>
  );
}

interface Fact {
  key: string;
  label: string;
  value: string;
  hint?: string;
  icon: typeof MapPin;
}

function factsOf(p: PersonProfileData): Fact[] {
  const facts: Fact[] = [];
  if (p.mo_phan?.trim()) facts.push({ key: "mo_phan", label: "Mộ phần", value: p.mo_phan.trim(), icon: MapPin });
  if (p.death_anniversary_lunar) {
    facts.push({
      key: "gio",
      label: "Ngày giỗ",
      value: deathAnniversaryText(p.death_anniversary_lunar),
      hint: p.death_anniversary_lunar.source === "assumed_lunar" ? "(theo ghi chép)" : undefined,
      icon: CalendarHeart,
    });
  }
  // AC8: no descendants (0) or unknown → no Hậu duệ fact.
  if (typeof p.descendant_count === "number" && p.descendant_count > 0) {
    facts.push({ key: "hau_due", label: "Hậu duệ", value: `${p.descendant_count} người`, icon: Users });
  }
  return facts;
}

/**
 * Person answer card (pen 07b): header with "Xem hồ sơ" (link only via `profileHref`),
 * Thần chủ quote and a fact grid. Every block renders only when its field is present.
 */
export default function PersonCard({ person, compact }: PersonCardProps) {
  const [showTree, setShowTree] = useState(false);
  const facts = compact ? [] : factsOf(person);
  const thanChu = compact ? null : person.than_chu?.trim();
  const validProfileHref = profileHref(person.id);
  return (
    <div className="@container flex flex-col gap-3.5" data-testid="person-card">
      <PersonHeader person={person} />
      {thanChu && (
        <section aria-label="Thần chủ" data-fact="than_chu">
          <h4 className="text-[15.5px] font-bold leading-[1.7] text-stone-900">Thần chủ</h4>
          <blockquote className="mt-2 border-l-[3px] border-heritage-gold py-1 pl-4 font-serif text-base italic leading-relaxed text-altar-wood">
            “{thanChu.replace(/^[“"]|[”"]$/g, "")}”
          </blockquote>
        </section>
      )}
      {facts.length > 0 && (
        <dl className="grid grid-cols-1 gap-2.5 @md:auto-cols-fr @md:grid-flow-col">
          {facts.map(({ key, label, value, hint, icon: Icon }) => (
            <div key={key} className="min-w-0 rounded-xl bg-altar-wood/[0.04] p-3" data-fact={key}>
              <dt className="flex items-center gap-1.5 text-[11.5px] font-semibold text-stone-500">
                <Icon className="size-[13px] text-heritage-red" aria-hidden />
                {label}
              </dt>
              <dd className="mt-1 break-words text-[13.5px] font-semibold text-stone-900">
                {value}
                {hint && <span className="ml-1 text-[11.5px] font-normal text-stone-500">{hint}</span>}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {!compact && validProfileHref && person.id && (
        <div>
          <button
            type="button"
            onClick={() => setShowTree((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-[10px] border border-altar-wood/15 bg-white px-3 py-1.5 text-[12.5px] font-semibold text-stone-700 transition-colors hover:border-heritage-red/40 hover:text-heritage-red"
          >
            <GitFork className="size-3.5 text-heritage-red" aria-hidden />
            {showTree ? "Ẩn cây gia phả (1 đời con)" : "Xem cây gia phả (1 đời con)"}
          </button>
          {showTree && (
            <MiniFamilyTree
              root={{
                id: person.id,
                full_name: displayName(person),
                gender: person.gender ?? undefined,
                generation: person.generation,
                birth_year: person.birth_year,
                is_deceased: person.is_deceased ?? undefined,
                avatar_url: safeAvatarUrl(person.avatar_url) ?? null,
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}
