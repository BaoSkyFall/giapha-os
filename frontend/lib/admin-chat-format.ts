// Date/number formatting for the admin chat history + stats pages (Asia/Ho_Chi_Minh).

const TZ = "Asia/Ho_Chi_Minh";

const dayKeyFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const timeFmt = new Intl.DateTimeFormat("vi-VN", {
  timeZone: TZ,
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const weekdayFmt = new Intl.DateTimeFormat("vi-VN", { timeZone: TZ, weekday: "long" });
const numberFmt = new Intl.NumberFormat("vi-VN");

/** "YYYY-MM-DD" of the instant in Vietnam time. */
export function dayKey(iso: string | Date): string {
  return dayKeyFmt.format(typeof iso === "string" ? new Date(iso) : iso);
}

function dayDiff(iso: string): number {
  const a = Date.parse(`${dayKey(new Date())}T00:00:00Z`);
  const b = Date.parse(`${dayKey(iso)}T00:00:00Z`);
  return Math.round((a - b) / 86_400_000);
}

/** "dd/MM" from a "YYYY-MM-DD" key. */
export function ddmmFromKey(key: string): string {
  const [, m, d] = key.split("-");
  return `${d}/${m}`;
}

function formatDdMm(iso: string): string {
  return ddmmFromKey(dayKey(iso));
}

export function formatDate(iso: string): string {
  const [y, m, d] = dayKey(iso).split("-");
  return `${d}/${m}/${y}`;
}

export function formatTime(iso: string): string {
  return timeFmt.format(new Date(iso));
}

export function formatDateTime(iso: string): string {
  return `${formatDate(iso)} ${formatTime(iso)}`;
}

/** "Thứ Hai, 30/11/2026" */
export function formatDayDivider(iso: string): string {
  const w = weekdayFmt.format(new Date(iso));
  return `${w.charAt(0).toUpperCase()}${w.slice(1)}, ${formatDate(iso)}`;
}

/** "Vừa xong" / "5 phút trước" / "2 giờ trước" / "Hôm qua" / "dd/MM" */
export function formatRelative(iso: string): string {
  const diffDays = dayDiff(iso);
  if (diffDays === 0) {
    const mins = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60_000));
    if (mins < 1) return "Vừa xong";
    if (mins < 60) return `${mins} phút trước`;
    return `${Math.floor(mins / 60)} giờ trước`;
  }
  if (diffDays === 1) return "Hôm qua";
  return formatDdMm(iso);
}

/** "21:31 hôm nay" / "Hôm qua 22:10" / "dd/MM HH:mm" */
export function formatRecent(iso: string): string {
  const diffDays = dayDiff(iso);
  if (diffDays === 0) return `${formatTime(iso)} hôm nay`;
  if (diffDays === 1) return `Hôm qua ${formatTime(iso)}`;
  return `${formatDdMm(iso)} ${formatTime(iso)}`;
}

export function formatNumber(n: number): string {
  return numberFmt.format(n);
}

/** Avatar initial: first letter of the last word of the name. */
export function lastWordInitial(name: string | null | undefined): string {
  const words = (name ?? "").trim().split(/\s+/).filter(Boolean);
  const last = words[words.length - 1];
  return last ? last.charAt(0).toUpperCase() : "?";
}

/** "+84938443767" / "0938443767" → "0938 443 767"; other formats are returned unchanged. */
export function formatPhone(phone: string | null | undefined): string {
  if (!phone) return "—";
  const digits = phone.replace(/\D/g, "");
  const local = digits.startsWith("84") && digits.length === 11 ? `0${digits.slice(2)}` : digits;
  return /^0\d{9}$/.test(local) ? `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}` : phone;
}
