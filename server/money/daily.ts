import { getSetting, setSetting, type DB } from "../db.js";
import { localNow } from "../time.js";
import { notify, notifyTz } from "../system/notifications.js";
import { registerJobHandler, upsertJob } from "../system/jobs.js";
import { rupees } from "./amount.js";
import { addDaysIso } from "./calc.js";
import { listOccurrences } from "./ledger.js";
import { getPlanMeta, syncPlanWindow } from "./plan.js";
import { recordStatuses } from "./health.js";
import { moneyTidyV2 } from "./rules.js";
import { moneyState } from "./summary.js";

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
      if (s.cash.amount < left || s.safe.shortfall > 0) await send(`bill:${b.id}`, `${b.title} due ${day(b.dueDate!)}`, `${rupees(left)} is due and your cash doesn't cover everything before then. Open Money to see what can wait.`, true);
    }
  }
  const fresh = s.suggestions.filter((x) => !x.done && x.date === today);
  if (fresh.length) await send(`added:${fresh.map((x) => x.id).sort().join(",")}`, `Nikki added ${fresh.length} step${fresh.length > 1 ? "s" : ""} to today`, fresh.slice(0, 2).map((x) => x.title).join("; "));
  if (s.review) await send(`review:${s.review.sunday}`, "Your weekly money review is ready", s.review.priorities[0] ?? "Five minutes: cash, bills this week and your goals.");
  const close = s.asks.find((a) => a.kind === "month_close");
  if (close) await send(`close:${close.id}`, "Time to close the month", close.text);
  if (s.nextPlan) await send(`next:${s.nextPlan.from}`, "Your next 30 days are drafted", `${s.nextPlan.items.length} steps from ${day(s.nextPlan.from)}. Approve or change them on the Money page.`);
  return sent;
}

/** Called once a day by the job runner; also safe to call on the first app visit of the day. */
export function registerMoneyDaily(db: DB) {
  moneyTidyV2(db, localNow(notifyTz(db)).date);
  registerJobHandler("money.daily", async (d) => void (await moneyDaily(d, localNow(notifyTz(d)).date)));
  upsertJob(db, { id: "money.daily", kind: "money.daily", name: "Morning money check", schedule: { type: "daily", time: "07:30", tz: notifyTz(db) }, system: true, catchUp: "once", maxAttempts: 2 });
}
