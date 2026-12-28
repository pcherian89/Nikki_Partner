import { getDb, type DB } from "./db.js";
import { rupees } from "./money/amount.js";
import { moneyState } from "./money/summary.js";
import { getPlanMeta, listPlanItems } from "./money/plan.js";
import { landState } from "./land.js";
import { getProfile } from "./db.js";
import { listProjects } from "./projects.js";
import { AREAS } from "../shared/areas.js";
import { watchLines } from "./watch.js";

/**
 * What Nikki knows (27 Dec, Pothen: "I don't feel like everything is linked to Nikki's brain"). One summary, written by
 * code from the one record (money, the recovery plan, goals, the land sale, promises, email findings, areas), given to
 * every AI step that talks to you: the chat, the morning briefing and the money note read the same facts, so they can
 * never disagree. Numbers come from the calculator, never the AI; anything unknown says so instead of guessing.
 * Personal space only (money and the land sale live there).
 */

const day = (d: string | null) => (d ? new Date(`${d}T00:00:00Z`).toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : "date not known");

export interface BrainFacts {
  money: Record<string, unknown> | null;
  recovery_plan: Record<string, unknown> | null;
  land_sale: Record<string, unknown> | null;
  promises: { you_promised: { what: string; who: string; due: string | null }[]; owed_to_you: { what: string; who: string; due: string | null }[] };
  email_findings_waiting: { what: string; who: string; due: string | null }[];
  /** Every goal she knows, from all sources: what you wrote in Context, goals she saved from chat, and your projects (goals with a plan). */
  your_goals: { stated: string[]; remembered: string[]; with_a_plan: { title: string; goal: string; target: string | null; status: string; next_milestone: string | null }[] };
  areas: string[];
  /** The Watchman: what is slipping today (at most three lines, by code). */
  watch: string[];
  unknown_facts_to_ask_for: string[];
}

export function brainFacts(db: DB, today: string): BrainFacts | null {
  if (db !== getDb("personal")) return null;
  const m = moneyState(db, today);
  const asks: string[] = m.asks.map((a) => a.text);
  let money: BrainFacts["money"] = null;
  if (m.active) {
    const s = m.safe;
    money = {
      rule: "Quote these figures exactly; never compute your own. If cash_trusted is false, say you don't know today's balance and ask for it; never state a shortfall or spending limit.",
      cash: m.cash ? `${rupees(m.cash.amount)} from the balance on ${day(m.cash.asOfDate)} (${m.cash.ageDays} days old)` : "unknown: no balance given yet",
      cash_trusted: !!s?.trusted,
      ...(s?.trusted
        ? {
            until_next_income: day(s.horizonEnd),
            spare_until_then: s.shortfall > 0 ? `short by ${rupees(s.shortfall)}` : rupees(s.spendable),
            spending_limit: s.limit ? (s.limit.total > 0 ? `${rupees(s.limit.perDay)} a day` : "essentials only") : null,
          }
        : { plan_daily_allowance: s?.planPerDay ? `${rupees(s.planPerDay)} a day` : null }),
      education_loan_emi: s?.ifEmiDue ? `${rupees(s.ifEmiDue.emi)} due ${day(s.ifEmiDue.date)} if the bank doesn't pause it (bank's answer: ${m.moratorium})` : `bank's answer on the pause: ${m.moratorium}`,
      next_bills: m.nextBills.map((b) => `${b.title} ${rupees(b.amount)} (${day(b.date)})${b.conditional ? " if the EMI isn't paused" : ""}`),
      cards: m.cards.map((c) => `${c.name}: ${c.owed !== null ? `${rupees(c.owed)} owed` : "balance not given"}${c.apr !== null ? `, ${c.apr}% APR` : ""}${c.minimum !== null ? `, minimum ${rupees(c.minimum)}` : ""}${c.dueDay ? `, due day ${c.dueDay}` : ""}`),
      card_debt_total: m.cardDebt !== null ? rupees(m.cardDebt) : "not given yet",
      card_interest_estimate: m.cardInterest ? `about ${rupees(m.cardInterest.low)}–${rupees(m.cardInterest.high)} a month at usual card rates (estimate)` : null,
      pay_extra_first: m.advice?.extraTo ?? m.cards.find((c) => c.apr !== null)?.name ?? null,
      month_advice: m.advice
        ? `${m.advice.approved ? "Approved" : "Proposed, not approved yet"} for ${m.advice.month} (from ${m.advice.basedOn}'s real spending): everyday ${rupees(m.advice.budget)}${m.advice.reserve ? `, reserve ${rupees(m.advice.reserve)}` : ""}${m.advice.extra ? `, ${rupees(m.advice.extra)} to ${m.advice.extraTo}` : ""}. ${m.advice.lines.join(" ")}`.trim()
        : "not enough records from last month yet",
      this_month: m.month ? `${rupees(m.month.income)} in, ${rupees(m.month.spend)} out (what you told Nikki)` : null,
    };
  }
  const meta = getPlanMeta(db);
  let recovery_plan: BrainFacts["recovery_plan"] = null;
  if (meta) {
    const items = listPlanItems(db);
    recovery_plan = {
      name: meta.name,
      runs: m.plan?.targetsEnd && m.plan.targetsEnd > meta.end ? `${day(meta.start)} to ${day(m.plan.targetsEnd)} (monthly targets); steps planned to ${day(meta.end)}, more added 30 days at a time` : `${day(meta.start)} to ${day(meta.end)}`,
      goals: m.goals.map((g) => `${g.name}: ${g.status.replace(/_/g, " ")}. ${g.line}`),
      steps_done: `${items.filter((i) => i.status === "done").length} of ${items.length}`,
      next_steps: items.filter((i) => i.status !== "done" && i.status !== "cancelled" && !i.session).slice(0, 5).map((i) => `${day(i.plannedDate)}: ${i.title}`),
    };
  }
  const land = landState(db, today);
  let land_sale: BrainFacts["land_sale"] = null;
  if (land.active) {
    land_sale = {
      rule: "Sale money is never cash until it arrives. Nikki writes messages for you to send; she never contacts a broker. Never mention money pressure to brokers.",
      status: land.line,
      deadline: land.deadline ? day(land.deadline) : "not set: ask by what date the money is needed",
      targets: land.counters.map((c) => `${c.label}: ${c.n} of ${c.target} (by ${day(c.by)})`),
      brokers: land.brokers.map((b) => `${b.name}${b.place ? ` (${b.place})` : ""}: ${b.stage.replace(/_/g, " ")}${b.feeTerms ? `, fee ${b.feeTerms}` : ""}`),
      checkpoints: land.checkpoints.map((c) => (c.done ? `${c.label}: done` : `${c.label}: earliest ${day(c.earliest)}, likely ${day(c.likely)}${c.late ? " (running late)" : ""}`)),
      deadline_check: land.deadlineNote ?? null,
    };
    for (const d of land.decisions) if (d.key === "deadline") asks.push(d.text);
  }
  const rows = (dir: string) =>
    (db.prepare("SELECT what, who, due FROM commitments WHERE status = 'open' AND direction = ? ORDER BY COALESCE(due, '9999') LIMIT 10").all(dir) as { what: string; who: string; due: string | null }[]).map((r) => ({ what: r.what.slice(0, 120), who: r.who, due: r.due }));
  const findings = (db.prepare("SELECT what, who, due FROM inbox_findings WHERE status = 'new' ORDER BY important DESC, created_at DESC LIMIT 8").all() as { what: string; who: string; due: string | null }[]).map((r) => ({ what: r.what.slice(0, 120), who: r.who, due: r.due }));
  return {
    money,
    recovery_plan,
    land_sale,
    promises: { you_promised: safe(() => rows("out")), owed_to_you: safe(() => rows("in")) },
    email_findings_waiting: findings,
    your_goals: (() => { try { return yourGoals(db); } catch { return { stated: [], remembered: [], with_a_plan: [] }; } })(),
    areas: AREAS.map((a) => a.name),
    watch: safe(() => watchLines(db, today)),
    unknown_facts_to_ask_for: asks.slice(0, 4),
  };
}

function safe<T>(fn: () => T[]): T[] {
  try {
    return fn();
  } catch {
    return [];
  }
}

/** The same facts as short plain lines, for the morning briefing and anywhere a compact text fits better. */
export function brainLines(f: BrainFacts | null): string[] {
  if (!f) return [];
  const out: string[] = [];
  if (f.money) {
    const m = f.money as Record<string, unknown>;
    out.push(`Money: ${m.cash}${m.cash_trusted ? `; spare until ${m.until_next_income}: ${m.spare_until_then}` : "; today's balance unknown"}.`);
    if (m.card_debt_total && m.card_debt_total !== "not given yet") out.push(`Cards: ${m.card_debt_total} owed in all${m.pay_extra_first ? `; pay extra on ${m.pay_extra_first} first` : ""}.`);
  }
  if (f.recovery_plan) out.push(`Recovery plan: ${(f.recovery_plan.goals as string[]).slice(0, 3).join(" ")}`);
  if (f.land_sale) out.push(`Land sale: ${f.land_sale.status}`);
  for (const w of f.watch) out.push(`Watch: ${w}`);
  if (f.unknown_facts_to_ask_for.length) out.push(`Nikki needs from you: ${f.unknown_facts_to_ask_for[0]}`);
  return out;
}

function yourGoals(db: DB): BrainFacts["your_goals"] {
  const stated = String(getProfile(db).goals ?? "").split(/\n+/).map((l) => l.replace(/^[-•*]\s*/, "").trim()).filter(Boolean).slice(0, 12);
  const remembered = (db.prepare("SELECT text FROM memory_items WHERE kind = 'goal' AND status NOT IN ('outdated', 'removed') ORDER BY updated_at DESC LIMIT 10").all() as { text: string }[]).map((r) => r.text.slice(0, 160));
  const with_a_plan = listProjects(db)
    .filter((p) => p.status === "active" || p.status === "paused")
    .slice(0, 10)
    .map((p) => ({ title: p.title, goal: p.goal.slice(0, 160), target: p.targetDate, status: p.status, next_milestone: p.milestones.find((m) => m.status !== "done")?.title ?? null }));
  return { stated, remembered, with_a_plan };
}
