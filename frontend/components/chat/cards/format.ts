import type {
  CandidatePerson,
  DeathAnniversaryLunar,
  PathNode,
  PersonProfileData,
} from "@/types/ai-advisor";

/** "Phạm Phú Thử (đời 9, Phái Nhất)" → "Phạm Phú Thử" (the qualifier is shown in the meta line). */
export function stripQualifier(name: string): string {
  return name.replace(/\s*\([^)]*\)\s*$/, "").trim() || name.trim();
}

/** Avatar letter: first letter of the given name (last token), e.g. "Phạm Phú Thứ" → "T". */
export function initialOf(name: string | null | undefined): string {
  const tokens = stripQualifier(name ?? "").split(/\s+/).filter(Boolean);
  const last = (tokens[tokens.length - 1] ?? "").normalize("NFC");
  if (!last) return "?";
  // First grapheme, diacritics kept (Điều → Đ, Ảnh → Ả): the initial is the letter as written.
  const first =
    typeof Intl !== "undefined" && "Segmenter" in Intl
      ? new Intl.Segmenter("vi", { granularity: "grapheme" }).segment(last)[Symbol.iterator]().next().value?.segment
      : Array.from(last)[0];
  return (first ?? "?").toLocaleUpperCase("vi");
}

/** "Thủy tổ Phạm Phú Điều" when an honorific is present, otherwise just the name. */
export function displayName(p: { full_name: string; honorific?: string | null }): string {
  const h = p.honorific?.trim();
  if (!h) return p.full_name;
  return p.full_name.toLocaleLowerCase("vi").startsWith(h.toLocaleLowerCase("vi"))
    ? p.full_name
    : `${h} ${p.full_name}`;
}

const join = (parts: Array<string | null | undefined | false>) =>
  parts.filter((x): x is string => typeof x === "string" && x.trim().length > 0).join(" · ");

export function generationLabel(generation: number | null | undefined): string | null {
  return typeof generation === "number" ? `Đời ${generation}` : null;
}

function lifeSpan(p: {
  birth_year?: number | null;
  death_year?: number | null;
  birth_display?: string | null;
  death_display?: string | null;
}): string | null {
  const birth = p.birth_display?.trim() || (p.birth_year ? String(p.birth_year) : "");
  const death = p.death_display?.trim() || (p.death_year ? String(p.death_year) : "");
  if (birth && death) return `${birth} – ${death}`;
  if (birth) return `sinh ${birth}`;
  if (death) return `mất ${death}`;
  return null;
}

/** Person card meta line: Đời · tự/hiệu · phái/chi · năm sinh–mất. */
export function personMeta(p: PersonProfileData): string {
  return join([generationLabel(p.generation), p.other_names, p.branch, lifeSpan(p)]);
}

/** Candidate option meta: Đời · Phái – Chi · sinh YYYY. */
export function candidateMeta(c: CandidatePerson): string {
  const birth = c.birth_display?.trim() || (c.birth_year ? String(c.birth_year) : "");
  return join([generationLabel(c.generation), c.branch, birth ? `sinh ${birth}` : null]);
}

export function pathNodeMeta(n: PathNode): string {
  return join([generationLabel(n.generation), n.branch]);
}

export function lunarDayMonth(d: { day: number; month: number; is_leap_month?: boolean }): string {
  return `${d.day}/${d.month}${d.is_leap_month ? " nhuận" : ""}`;
}

export function deathAnniversaryText(d: DeathAnniversaryLunar): string {
  return `${lunarDayMonth(d)} Âm lịch`;
}

/** "2026-12-24" → "24/12/2026" (no time-zone conversion; the date is already ICT). */
export function isoDateVi(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? `${Number(m[3])}/${Number(m[2])}/${m[1]}` : iso;
}

/** Follow-up sent when a candidate is picked. Also used to recognise the pick after a reload. */
export function candidateFollowUp(c: CandidatePerson): string {
  const base = stripQualifier(c.display_name);
  const name = c.honorific?.trim() ? `${c.honorific.trim()} ${base}` : base;
  return join([name, generationLabel(c.generation)?.replace("Đời", "đời thứ"), c.branch]).replace(
    / · /g,
    ", ",
  );
}

/** Media hosts the site already serves images from (next.config.ts `images.remotePatterns`). */
const AVATAR_HOSTS = new Set(["res.cloudinary.com"]);

/** Avatar URL only when it is https on an allowlisted host; anything else → initial avatar. */
export function safeAvatarUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && AVATAR_HOSTS.has(u.hostname) ? u.toString() : null;
  } catch {
    return null;
  }
}

const nameKey = (v: string) => v.normalize("NFC").toLocaleLowerCase("vi").replace(/\s+/g, " ").trim();

/**
 * Person a follow-up suggestion is about, so picking the chip skips a second disambiguation:
 * the answer's primary / secondary / related person whose full name (diacritics kept) appears
 * in the suggestion as a whole name. Longest name wins ("Phạm Phú Chiến" over "Phạm Phú Chi");
 * two different ids with the same matching name → undefined (let the server ask).
 */
export function suggestionPersonId(
  data: { primary_person?: PersonRef | null; secondary_person?: PersonRef | null; related_persons?: PersonRef[] | null } | null | undefined,
  suggestion: string,
): string | undefined {
  if (!data) return undefined;
  const people = [data.primary_person, data.secondary_person, ...(data.related_persons ?? [])].filter(
    (p): p is PersonRef => !!p && typeof p.id === "string" && typeof p.full_name === "string" && !!p.full_name.trim(),
  );
  const text = nameKey(suggestion);
  const hits = people.filter((p) => {
    const name = nameKey(p.full_name);
    let from = 0;
    for (;;) {
      const at = text.indexOf(name, from);
      if (at < 0) return false;
      const before = at === 0 ? "" : text[at - 1];
      const after = text[at + name.length] ?? "";
      if (!/\p{L}/u.test(before) && !/\p{L}/u.test(after)) return true;
      from = at + 1;
    }
  });
  if (hits.length === 0) return undefined;
  const longest = Math.max(...hits.map((p) => nameKey(p.full_name).length));
  const ids = new Set(hits.filter((p) => nameKey(p.full_name).length === longest).map((p) => p.id));
  return ids.size === 1 ? [...ids][0] : undefined;
}

interface PersonRef {
  id: string;
  full_name: string;
}
