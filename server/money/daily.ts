import { addMessage, getSetting, setSetting, type DB } from "../db.js";
import { watchLines } from "../watch.js";
import type { ChatMessage, MoneyState } from "../../shared/types.js";
import { limitLine, pictureLine } from "./chat.js";
import { syncBillTasks } from "./bills.js";
import { localNow } from "../time.js";
import { notify, notifyTz } from "../system/notifications.js";
import { registerJobHandler, upsertJob } from "../system/jobs.js";
import { rupees } from "./amount.js";
import { addDaysIso } from "./calc.js";
import { listOccurrences } from "./ledger.js";
import { getPlanMeta, syncPlanWindow } from "./plan.js";
import { recordStatuses } from "./health.js";
import { moneyTidyV2, moneyTidyV3 } from "./rules.js";
import { moneyState } from "./summary.js";
import { landState } from "../land.js";
import { offerAutopays } from "./autopay.js";
import { serviceName } from "./chat.js";

/**
 * Nikki's morning money check (7:30 AM your time, and on the first look at the app each day if the server was asleep):
 * the plan's next 14 days onto your list, every goal judged again, and a few short alerts:
 * - a goal that got worse (with why), straight away;
 * - a bill due within 2 days that your cash doesn't cover;
 * - new suggested next steps;
 * - the Sunday review, the month close on the 1st, and the next 30-day draft when it's ready.
 * Each alert is sent once (dedupe keys). Money alerts never show amounts on the lock screen unless you allowed previews.
 */

const STATUS_WORD: Record<string, string> = { off_track: "off track", at_risk: "at risk", unknown: "needs an update", blocked: "blocked", upcoming: "upcoming", on_track: "on track", ahead: "ahead", achieved: "achieved" };
const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

export async function moneyDaily(db: DB, today: string, force = false): Promise<number> {
  if (!getPlanMeta(db)) return 0;
  if (!force && getSetting(db, "fin_daily_day") === today) return 0;
  setSetting(db, "fin_daily_day", today);
  syncPlanWindow(db, today);
  syncBillTasks(db, today, notifyTz(db));
  const s = moneyState(db, today);
  let sent = 0;
  const send = async (key: string, title: string, body: string, urgent = false) => {
    const r = await notify(db, { category: urgent ? "important" : "follow_up", priority: urgent ? "high" : "normal", title, body, sensitive: true, link: "/?view=money", dedupeKey: `money:${key}`, hiddenBody: "Nikki has a money update for you." });
    if (r.created) sent++;
  };

  for (const c of recordStatuses(db, s.goals, today)) {
    if (!c.worse) continue;
    const urgent = c.goal.status === "off_track";
    await send(`goal:${c.goal.id}:${c.goal.status}:${today}`, `${c.goal.name} is now ${STATUS_WORD[c.goal.status]}`, c.goal.line, urgent);
  }
  if (s.safe && s.cash) {
    const soon = listOccurrences(db).filter((d) => d.status === "open" && d.direction === "out" && d.dueDate && d.dueDate >= today && d.dueDate <= addDaysIso(today, 2) && (d.amount ?? 0) - d.paid > 0);
    for (const b of soon) {
      if (b.condition === "moratorium" && s.moratorium === "approved") continue;
      const left = (b.amount ?? 0) - b.paid;
      if (!s.safe.trusted) await send(`bill:${b.id}`, `${b.title} due ${day(b.dueDate!)}`, `${rupees(left)} is due. Tell Nikki today's balance so she can check it's covered.`, true);
      else if (s.cash.amount < left || s.safe.shortfall > 0) await send(`bill:${b.id}`, `${b.title} due ${day(b.dueDate!)}`, `${rupees(left)} is due and your cash doesn't cover everything before then. Open Money to see what can wait.`, true);
    }
  }
  const fresh = s.suggestions.filter((x) => !x.done && x.date === today);
  if (fresh.length) await send(`added:${fresh.map((x) => x.id).sort().join(",")}`, `Nikki added ${fresh.length} step${fresh.length > 1 ? "s" : ""} to today`, fresh.slice(0, 2).map((x) => x.title).join("; "));
  if (s.review) await send(`review:${s.review.sunday}`, "Your weekly money review is ready", s.review.priorities[0] ?? "Five minutes: cash, bills this week and your goals.");
  const close = s.asks.find((a) => a.kind === "month_close");
  if (close) await send(`close:${close.id}`, "Time to close the month", close.text);
  morningNote(db, today, s);
  if (s.nextPlan) await send(`next:${s.nextPlan.from}`, "Your next 30 days are drafted", `${s.nextPlan.items.length} steps from ${day(s.nextPlan.from)}. Approve or change them on the Money page.`);
  return sent;
}

/** Called once a day by the job runner; also safe to call on the first app visit of the day. */
export function registerMoneyDaily(db: DB) {
  moneyTidyV2(db, localNow(notifyTz(db)).date);
  moneyTidyV3(db, localNow(notifyTz(db)).date);
  // Once, right after this update: plan tasks onto today and the first money note now, not tomorrow morning.
  if (!getSetting(db, "fin_manager_v1")) {
    setSetting(db, "fin_manager_v1", "1");
    const today = localNow(notifyTz(db)).date;
    if (getPlanMeta(db)) {
      syncPlanWindow(db, today, true);
      morningNote(db, today, moneyState(db, today));
    }
  }
  subscriptionsRetagOnce(db);
  const autopays = (d: DB) => offerAutopays(d, localNow(notifyTz(d)).date, notifyTz(d)).catch((e) => console.warn(`[autopay] ${(e as Error).message.slice(0, 120)}`));
  registerJobHandler("money.daily", async (d) => {
    await moneyDaily(d, localNow(notifyTz(d)).date);
    await autopays(d);
  });
  // Right after a restart too (once a day at most), so a new autopay email doesn't wait for tomorrow morning.
  setTimeout(() => void autopays(db), 30_000).unref();
  upsertJob(db, { id: "money.daily", kind: "money.daily", name: "Morning money check", schedule: { type: "daily", time: "07:30", tz: notifyTz(db) }, system: true, catchUp: "once", maxAttempts: 2 });
}

/**
 * Once (30 Dec): spends you told Nikki about for a named subscription ("spent … on <service>") were filed under the
 * service's name and taken from your everyday budget. They're subscriptions: a bill, not everyday spending.
 */
export function subscriptionsRetagOnce(db: DB) {
  if (getSetting(db, "subs_retag_v1")) return;
  setSetting(db, "subs_retag_v1", "1");
  const rows = db.prepare("SELECT id, category, note FROM fin_entries WHERE kind = 'expense' AND status = 'active' AND category != 'subscriptions'").all() as { id: string; category: string; note: string }[];
  const set = db.prepare("UPDATE fin_entries SET category = 'subscriptions' WHERE id = ?");
  for (const r of rows) {
    const name = serviceName(`${r.category} ${r.note}`);
    if (name && !["Gym", "Internet", "Phone"].includes(name)) set.run(r.id);
  }
}

/**
 * The morning money note in your chat with Nikki, once a day (21 Dec, Pothen: Nikki should be my finance manager, not
 * wait to be asked). Written by code from your own records, so it costs no AI: your cash and what's safe to spend,
 * today's tasks from the plan, the one answer Nikki needs, and on Sundays the weekly review.
 */
export function morningNote(db: DB, today: string, s: MoneyState): string | null {
  const meta = getPlanMeta(db);
  if (!meta || getSetting(db, "fin_note_day") === today) return null;
  setSetting(db, "fin_note_day", today);
  const project = `pj_${meta.planId.toLowerCase()}`;
  const todays = db
    .prepare("SELECT title FROM tasks WHERE deleted = 0 AND status = 'open' AND project_id = ? AND planned_date = ? ORDER BY CASE WHEN deadline IS NOT NULL THEN 0 WHEN priority = 'high' THEN 1 ELSE 2 END, created_at, title")
    .all(project, today) as { title: string }[];
  const lines: string[] = [];
  lines.push(`• ${pictureLine(s, today)}`);
  const l = s.safe?.living;
  const lim = limitLine(s, today);
  if (lim) lines.push(`• ${lim}`);
  if (l && l.budget > 0 && s.safe?.trusted && l.spent > 0) lines.push(l.over > 0 ? `• Everyday spending is ${rupees(l.over)} over what your plan allows until ${day(s.safe.horizonEnd)}. Only what can't wait, please.` : `• Spent so far: ${rupees(l.spent)} of the ${rupees(l.budget)} your plan allows until ${day(s.safe.horizonEnd)}.`);
  if (todays.length) lines.push(`• From your plan today: ${todays.slice(0, 3).map((t) => t.title).join("; ")}${todays.length > 3 ? ` (and ${todays.length - 3} more in Today)` : ""}.`);
  else if (today < meta.start) {
    const first = db.prepare("SELECT title FROM tasks WHERE deleted = 0 AND status = 'open' AND project_id = ? AND planned_date >= ? ORDER BY planned_date LIMIT 1").get(project, today) as { title: string } | undefined;
    lines.push(`• Your plan starts ${day(meta.start)}.${first ? ` First up: ${first.title}.` : ""}`);
  } else lines.push("• No plan tasks today.");
  const land = landState(db, today);
  if (land.active && land.brokers.length) lines.push(`• Land sale: ${land.line}`);
  // The Watchman's lines (slipping steps, follow-ups due); the old-balance line is already the ask below.
  for (const w of watchLines(db, today).filter((x) => !x.startsWith("Your balance is")).slice(0, 2)) lines.push(`• ${w}`);
  const ask = s.asks[0] ?? land.decisions.find((d) => d.key === "deadline");
  if (ask) lines.push(`• I need from you: ${ask.text}`);
  if (s.review) lines.push(`• Weekly review: ${s.review.priorities[0] ?? "five minutes on cash, this week's bills and your goals."} Open Money to go through it.`);
  lines.push("Tell me what you spend as you go (\"spent 400 on lunch\") and I'll keep your cash up to date.");
  const text = `Your money today\n${lines.join("\n")}`;
  addMessage(db, { role: "assistant", text, meta: { kind: "chat", money: true } as unknown as ChatMessage["meta"] });
  return text;
}
