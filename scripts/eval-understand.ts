/**
 * Compares models on understanding chat messages, using a fixed set of everyday phrasings (typos, follow-ups, status
 * questions, requests Nikki can't do). Run it yourself; it is never run automatically:
 *
 *   ANTHROPIC_API_KEY=sk-ant-... npm run eval:understand -- claude-haiku-5-5 claude-opus-5-5
 *
 * About 45 short calls per model (Haiku about 1 US cent in total, Opus about 40 cents). It prints the score per model
 * and each miss. No personal data is used: the phrasings and the "shown emails" below are made up.
 */
import { AnthropicProvider } from "../server/provider/anthropic.js";
import { SCHEMA, systemPrompt, toRoute } from "../server/understand.js";

if (!process.env.ANTHROPIC_API_KEY) {
  console.error("Set ANTHROPIC_API_KEY first. (No key is stored by this script.)");
  process.exit(2);
}
const models = process.argv.slice(2).length ? process.argv.slice(2) : ["claude-haiku-5-5", "claude-opus-5-5"];
const today = "2026-12-01";
const shown = "1. Central Bank: Statement for November\n2. Asha Rao: Venue contract\n3. Avagama bookings: Enquiry for 12 Dec";

/** [message, recent chat, expected action, optional check on the result] */
type Case = [string, string, string, ((r: any) => boolean)?];
const cases: Case[] = [
  ["show my latest emails", "", "email_list"],
  ["any mails from the centrl bank", "", "email_list", (r) => /central/i.test(r.intent?.query ?? "")],
  ["what does y last email say", "", "email_explain"],
  ["what about the second one", "Nikki: Here are your latest emails.", "email_explain", (r) => r.intent?.pick === 2],
  ["show it as it is", "Nikki: Asha sent the venue contract.", "email_open"],
  ["reply saying ill confirm monday", "Nikki: Asha sent the venue contract.", "email_draft"],
  ["draft a reply to the booking enquiry, say we have rooms", "", "email_draft"],
  ["did asha reply?", "", "email_list"],
  ["what needs my reply?", "", "email_triage"],
  ["what should i focus on today", "", "briefing"],
  ["anything i need to know before my 3pm", "", "meeting_prep"],
  ["who's coming to the board meeting tomorrow", "", "meeting_prep"],
  ["anything urgent in my inbox today", "", "email_triage"],
  ["who am i still waiting to hear back from this week", "", "email_triage"],
  ["anything from avagama bookings in my 34 account", "", "email_list"],
  ["what's on my calendar today", "", "calendar"],
  ["whats on tmrw", "", "calendar", (r) => r.intent?.from === "2026-12-02"],
  ["am i free friday afternoon", "", "free", (r) => r.intent?.date === "2026-12-04" && r.intent?.start === "12:00"],
  ["do I have meetings next week", "", "calendar"],
  ["did you add this to my calendar?", "Pothen: dinner with Nivi on Friday at 8\nNikki: Noted.", "status", (r) => /dinner|nivi/i.test(r.subject ?? "")],
  ["have you added the dinner invite to the calendar", "", "status"],
  ["did you set the reminder?", "Pothen: remind me to call the bank at 5", "status"],
  ["is it in my calendar", "Pothen: call with Prashant tomorrow 3pm", "status"],
  ["did u save the draft", "", "status"],
  ["add dinner tomorrow at 7 to my calendar", "", "calendar_add"],
  ["can you add this to my calendar", "Pothen: dentist on the 9th at 10", "calendar_add"],
  ["move it to friday", "Nikki: Saved in Nikki's calendar: Dentist, Wed 9 Dec 10:00 AM.", "calendar_add"],
  ["put a call with asha on thursday 3pm", "", "calendar_add"],
  ["send it to asha", "Nikki: Here's a draft reply to Asha.", "unsupported"],
  ["delete all the newsletters", "", "unsupported"],
  ["archive the bank email", "", "unsupported"],
  ["forward the contract to my accountant", "", "unsupported"],
  ["remind me to reply to the bank tomorrow", "", "planner"],
  ["plan my day", "", "planner"],
  ["add buy milk to my tasks", "", "planner"],
  ["what should I focus on today", "", "planner"],
  ["remember that I prefer short briefings", "", "planner"],
  ["I finished the tender", "", "planner"],
  ["show me that email", "", "clarify"],
  ["reply to him", "", "clarify"],
  ["whats the deadline in the asha email", "", "email_explain"],
  ["summarise my unread emails from today", "", "email_list"],
  ["emails about the venue contract", "", "email_list"],
  ["my schedule for the rest of the week", "", "calendar"],
  ["when is my next meeting", "", "calendar"],
  ["is there anything on sat", "", "calendar", (r) => r.intent?.from === "2026-12-05"],
  ["did nikki send that email", "", "status"],
  ["hav u booked the dinner", "", "status"],
];
const toAction = (r: any) => (!r ? "none" : r.route === "answer" ? (r.intent.kind === "email" && r.intent.triage ? "email_triage" : ({ briefing: "briefing", meeting_prep: "meeting_prep",  email: "email_list", email_explain: "email_explain", email_open: "email_open", email_draft: "email_draft", calendar: "calendar", free: "free" } as Record<string, string>)[r.intent.kind]) : r.route === "status" ? "status" : r.route === "reply" ? (r.category === "clarification" ? "clarify" : "unsupported") : r.note ? "calendar_add" : "planner");

for (const model of models) {
  const p = new AnthropicProvider(process.env.ANTHROPIC_API_KEY, model);
  let ok = 0;
  let inTok = 0;
  let outTok = 0;
  for (const [text, recent, expected, check] of cases) {
    const user = `SHOWN (the emails Nikki showed last, in order):\n${shown}\n\nRecent chat:\n${recent || "(none)"}\n\nMessage: ${text}`;
    let got = "error";
    let r: any = null;
    try {
      const res = await p.generate({ system: systemPrompt(today, ["Personal (me@example.com)", "34 (me34@example.com)"], true, true), messages: [{ role: "user", content: user }], schema: SCHEMA as unknown as Record<string, unknown>, workflow: "eval", model });
      inTok += res.usage?.inputTokens ?? 0;
      outTok += res.usage?.outputTokens ?? 0;
      r = toRoute(JSON.parse(res.text), { today, text, shownCount: 3, multiAccount: true, gmail: true });
      got = toAction(r);
    } catch (e) {
      got = `error: ${(e as Error).message}`;
    }
    const pass = got === expected && (!check || check(r));
    if (pass) ok++;
    else console.log(`  MISS [${model}] "${text}" expected ${expected}, got ${got}`);
  }
  console.log(`${model}: ${ok}/${cases.length} understood correctly (${inTok} input, ${outTok} output tokens)`);
}
