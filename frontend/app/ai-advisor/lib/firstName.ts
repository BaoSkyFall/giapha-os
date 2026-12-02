const CLAN_SURNAME = ["phạm", "phú"];

/**
 * Name used in the welcome greeting. Members of the clan carry the two-word surname "Phạm Phú",
 * so "Phạm Phú Quốc Bảo" greets as "Quốc Bảo" (as in the design). Any other full name falls back to
 * its last token ("Nguyễn Văn An" → "An"). Empty input returns null (greeting without a name).
 */
export function firstName(fullName: string | null | undefined): string | null {
  const tokens = (fullName ?? "").trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const lower = tokens.map((t) => t.normalize("NFC").toLocaleLowerCase("vi"));
  if (tokens.length > 2 && lower[0] === CLAN_SURNAME[0] && lower[1] === CLAN_SURNAME[1]) {
    return tokens.slice(2).join(" ");
  }
  return tokens[tokens.length - 1];
}
