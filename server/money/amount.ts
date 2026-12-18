/**
 * Rupee amounts as whole paise. Parsing what people type ("₹80,000", "80k", "1.2 lakh", "1 crore") and showing it back
 * in the Indian style ("₹1,20,000"). Never floating-point arithmetic on stored money: only the parse step multiplies,
 * and it rounds to a whole paisa once.
 */

export const PAISE = 100;

/** "₹80,000" → 8_000_000 paise. null when no amount is found. Accepts k, thousand, lakh/lac/L, crore/cr. */
export function parseAmount(text: string): number | null {
  const m = AMOUNT_RE.exec(text);
  if (!m) return null;
  return toPaise(m);
}

/** Every amount in the text, in order. */
export function allAmounts(text: string): number[] {
  const re = new RegExp(AMOUNT_RE.source, "gi");
  const out: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const p = toPaise(m);
    if (p !== null) out.push(p);
  }
  return out;
}

// A number with an optional ₹/Rs/INR before it and an optional size word after it. A bare number counts only when it
// has a currency mark, a size word, a thousands separator, or is 3+ digits (so "card A" or "5 Jan" are not amounts).
const AMOUNT_RE = /(₹|rs\.?|inr|rupees?)?\s*(\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*(k\b|thousand\b|lakhs?\b|lacs?\b|l\b|crores?\b|cr\b)?(?!\s*(?:st|nd|rd|th|am|pm|days?|weeks?|months?|years?|hours?|minutes?|mins?|%)\b)/i;

function toPaise(m: RegExpExecArray): number | null {
  const cur = m[1];
  const raw = m[2];
  const size = (m[3] ?? "").toLowerCase();
  const digits = raw.replace(/,/g, "");
  if (!cur && !size && !raw.includes(",") && digits.replace(/\..*/, "").length < 3) return null;
  const n = Number(digits);
  if (!Number.isFinite(n) || n <= 0) return null;
  const mult = size.startsWith("k") || size === "thousand" ? 1_000 : size.startsWith("la") || size === "l" ? 100_000 : size.startsWith("cr") ? 10_000_000 : 1;
  const paise = Math.round(n * mult * PAISE);
  // Above ₹100 crore is not a personal amount anyone would type here; treat it as a mistake.
  return paise > 1_000_000_000_000 ? null : paise;
}

/** 8_000_000 → "₹80,000". Shows paise only when there are some. */
export function rupees(paise: number): string {
  const neg = paise < 0;
  const abs = Math.abs(paise);
  const whole = Math.floor(abs / PAISE);
  const frac = abs % PAISE;
  const s = indian(whole) + (frac ? `.${String(frac).padStart(2, "0")}` : "");
  return `${neg ? "−" : ""}₹${s}`;
}

function indian(n: number): string {
  const s = String(n);
  if (s.length <= 3) return s;
  const last3 = s.slice(-3);
  const rest = s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return `${rest},${last3}`;
}

/** Long digit runs look like account or card numbers: never stored in names or notes. */
export function looksLikeAccountNumber(text: string): boolean {
  return /\d[\d\s-]{7,}\d/.test(text) && (text.replace(/\D/g, "").length >= 8);
}
