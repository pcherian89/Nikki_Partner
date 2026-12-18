/** Showing money in the app: whole paise from the server to "₹1,20,000". */
export function rupees(paise: number): string {
  const neg = paise < 0;
  const abs = Math.abs(paise);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  const s = String(whole);
  const grouped = s.length <= 3 ? s : `${s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",")},${s.slice(-3)}`;
  return `${neg ? "−" : ""}₹${grouped}${frac ? `.${String(frac).padStart(2, "0")}` : ""}`;
}

/** "December 18", or "today" / "yesterday". */
export function dayWord(date: string | null, today: string): string {
  if (!date) return "date not known yet";
  if (date === today) return "today";
  const y = new Date(`${today}T00:00:00Z`);
  y.setUTCDate(y.getUTCDate() - 1);
  if (date === y.toISOString().slice(0, 10)) return "yesterday";
  return new Date(`${date}T00:00:00Z`).toLocaleString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
}

export const monthWord = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", timeZone: "UTC" });

export const STATUS_WORD: Record<string, string> = {
  achieved: "Achieved",
  off_track: "Off track",
  blocked: "Blocked",
  unknown: "Needs an update",
  at_risk: "At risk",
  on_track: "On track",
  ahead: "Ahead",
  upcoming: "Upcoming",
};

/** Rupees typed in a box ("80,000", "80k", "1.2 lakh") to a number of rupees, or null. */
export function typedRupees(text: string): number | null {
  const m = /^\s*(?:₹|rs\.?)?\s*([\d,]+(?:\.\d+)?)\s*(k|thousand|l|lakh|lakhs|lac|cr|crore)?\s*$/i.exec(text);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(n) || n <= 0) return null;
  const size = (m[2] ?? "").toLowerCase();
  const mult = size.startsWith("k") || size === "thousand" ? 1e3 : size.startsWith("l") ? 1e5 : size.startsWith("c") ? 1e7 : 1;
  return Math.round(n * mult * 100) / 100;
}
