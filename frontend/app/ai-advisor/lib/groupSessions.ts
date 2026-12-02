/**
 * Sidebar grouping for chat sessions, computed in Vietnam time (ICT, UTC+7, no DST) so a session
 * updated at 23:59 ICT is "Hôm nay" until midnight ICT regardless of the browser's time zone.
 *
 * Order: pinned ("Đã ghim") first, then Hôm nay, 7 ngày trước, then one group per month
 * (newest first). Within a group the input order is kept (callers pass updated_at DESC).
 */

const ICT_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface GroupableSession {
  id: string;
  updatedAt: string;
  pinned?: boolean;
}

export interface SessionGroup<T extends GroupableSession> {
  key: string;
  label: string;
  sessions: T[];
}

/** Day number (days since epoch) of the ICT calendar day containing `ms`. */
function ictDay(ms: number): number {
  return Math.floor((ms + ICT_OFFSET_MS) / DAY_MS);
}

/** ICT calendar month/year of `ms`. */
function ictMonth(ms: number): { month: number; year: number } {
  const d = new Date(ms + ICT_OFFSET_MS);
  return { month: d.getUTCMonth() + 1, year: d.getUTCFullYear() };
}

export function groupSessions<T extends GroupableSession>(
  sessions: T[],
  now: Date = new Date(),
): SessionGroup<T>[] {
  const nowMs = now.getTime();
  const today = ictDay(nowMs);
  const thisYear = ictMonth(nowMs).year;

  const pinned: T[] = [];
  const todayList: T[] = [];
  const week: T[] = [];
  const months = new Map<string, { label: string; sort: number; sessions: T[] }>();

  for (const s of sessions) {
    if (s.pinned) {
      pinned.push(s);
      continue;
    }
    const ms = Date.parse(s.updatedAt);
    if (Number.isNaN(ms)) {
      week.push(s);
      continue;
    }
    const diff = today - ictDay(ms);
    if (diff <= 0) {
      todayList.push(s);
    } else if (diff <= 7) {
      week.push(s);
    } else {
      const { month, year } = ictMonth(ms);
      const key = `${year}-${String(month).padStart(2, "0")}`;
      const label = year === thisYear ? `Tháng ${month}` : `Tháng ${month}/${year}`;
      const group = months.get(key) ?? { label, sort: year * 100 + month, sessions: [] };
      group.sessions.push(s);
      months.set(key, group);
    }
  }

  const groups: SessionGroup<T>[] = [];
  if (pinned.length) groups.push({ key: "pinned", label: "Đã ghim", sessions: pinned });
  if (todayList.length) groups.push({ key: "today", label: "Hôm nay", sessions: todayList });
  if (week.length) groups.push({ key: "week", label: "7 ngày trước", sessions: week });
  [...months.entries()]
    .sort((a, b) => b[1].sort - a[1].sort)
    .forEach(([key, g]) => groups.push({ key, label: g.label, sessions: g.sessions }));
  return groups;
}

/** Lower-case, accent-free form used for client-side title filtering (đ → d). */
export function normalizeForSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .trim();
}
