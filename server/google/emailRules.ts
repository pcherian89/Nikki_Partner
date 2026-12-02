import type { EmailSummary } from "./gmail.js";

/**
 * The plain rules behind every email judgement in Nikki (Home, briefings, "what needs my reply?" and the inbox
 * reviews), kept in one place so the app can't disagree with itself. They only decide the clear cases; anything that
 * takes judgement goes to the AI, and until it has, it is shown as "not sorted yet" rather than guessed.
 */

/** Addresses that are machines, not people. */
export const AUTOMATED = /(^|[._+-])(no-?reply|do-?not-?reply|donotreply|mailer-daemon|newsletters?|news|notify|notifications?|alerts?|updates|info|hello|marketing|promo(?:tions)?|offers|digest|bounces?)([._+-]|@)|@(?:[\w-]+\.)*(?:notify|notifications?|alerts?|mailer|bounce|email|mail|news|marketing)\.[\w.-]+$/i;

/** Mail that can matter even when a machine sent it: money, security, bookings and travel, official notices, failures. */
export const MATTERS = /\b(bank|account statement|payment (?:due|failed|declined|received|reminder)|amount due|due (?:date|on|by)|overdue|invoice|bill (?:is )?(?:due|ready)|emi|loan|credit card|refund|tax|gst|security alert|new sign-?in|sign-?in attempt|password (?:changed|reset)|unusual activity|suspicious|verify your|booking|reservation|confirmed|confirmation|itinerary|e-?ticket|flight|boarding|check-?in|pnr|visa|immigration|passport|embassy|consulate|appointment|court|notice from|government|ministry|deployment (?:failed|crashed)|crash(?:ed)?|is down|outage|failed|expir(?:es|ed|ing)|renewal|suspend(?:ed)?|action required)\b/i;

/** Marketing words: even with "urgent" in it, an offer is an offer. */
export const MARKETING = /\b(sale|% ?off|discount|offer|deal|coupon|promo(?:tion)?|limited time|last chance|don'?t miss|shop now|buy now|webinar|newsletter|digest|weekly roundup|unsubscribe|exclusive|free trial|upgrade now|black friday|cyber monday|rides? protected|book (?:a|your) (?:ride|trip|table)|order now|try (?:it|now)|new arrivals?)\b/i;

/** Something a machine says needs doing (not answering): a crash, a failed payment, an expiry. */
export const NEEDS_ACTION = /\b(crash(?:ed|es)?|fail(?:ed|ure|ing)?|error|is down|outage|action (?:required|needed)|payment (?:due|failed|declined)|overdue|suspend(?:ed)?|expir(?:es|ed|ing)|declined|deactivat(?:ed|ion)|blocked)\b/i;
export const URGENT_ACTION = /\b(crash(?:ed|es)?|is down|outage|payment (?:failed|declined)|suspend(?:ed)?|blocked|security alert|unusual activity|suspicious|sign-?in attempt)\b/i;

/** A message that money, security or an official body may hang on, even when nothing needs doing. */
export const OFFICIAL = /\b(bank|statement|payment|invoice|refund|tax|gst|loan|emi|credit card|security alert|new sign-?in|sign-?in attempt|password|unusual activity|suspicious|visa|passport|embassy|consulate|court|government|ministry|notice)\b/i;

const lc = (s: string | null | undefined) => (s ?? "").toLowerCase();

export const isAutomated = (t: Pick<EmailSummary, "senderEmail">) => !!t.senderEmail && AUTOMATED.test(t.senderEmail);

/**
 * A company mailbox rather than a person: the address or display name is the organisation's own name
 * ("Uber <uber@uber.com>", "Central Bank of India <cbi@centralbank.co.in>"). Such mail can still matter, but it is
 * never "a person waiting for your reply" unless the AI has read it and says so.
 */
export function isOrganisation(t: Pick<EmailSummary, "sender" | "senderEmail">): boolean {
  const addr = lc(t.senderEmail);
  const [local, host = ""] = addr.split("@");
  if (!host) return false;
  const parts = host.split(".").filter(Boolean);
  const two = parts.slice(-2).join(".");
  const org = (/^(co|com|org|net|gov|ac|edu|bank)\.[a-z]{2}$/.test(two) && parts.length >= 3 ? parts[parts.length - 3] : parts[parts.length - 2]) ?? "";
  if (org.length < 3) return false;
  const name = lc(t.sender).replace(/[^a-z0-9]/g, "");
  const l = local.replace(/[^a-z0-9]/g, "");
  return l === org || (!!name && (name === org || (name.length >= 4 && (name.startsWith(org) || org.startsWith(name)))));
}

/** Email text for the rules: subject and Gmail's preview. */
export const textOf = (t: Pick<EmailSummary, "subject" | "snippet">) => `${t.subject} ${t.snippet}`;
