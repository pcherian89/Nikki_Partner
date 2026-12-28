import { clockIso, createTask, getSetting, getTask, newId, setSetting, updateTask, type DB } from "./db.js";
import { UserFacingError } from "./errors.js";
import { setItemArea } from "./areas.js";
import { createReminder } from "./reminders.js";
import { logActivity } from "./system/activity.js";
import { addDaysIso } from "./money/calc.js";
import type { LandBroker, LandStage, LandState } from "../shared/types.js";

/**
 * The land sale (plan approved 24 Dec, built 27 Dec). One home for the sale inside the Personal area: a card per broker
 * with a stage, the five questions, fee terms and the broker's view of the price; targets counted from the cards (never
 * typed by hand); the outreach timeline placed on real dates as ordinary tasks; and the sale deadline, which Nikki never
 * guesses. Nikki writes the WhatsApp text and you send it: she never contacts anyone. Sale money is never cash until
 * it is in your account. Broker names, numbers and prices are app data only, never in the code.
 */

export const STAGES: LandStage[] = ["not_contacted", "message_sent", "replied", "working", "buyer_enquiry", "site_visit", "not_fit"];
export const STAGE_WORD: Record<LandStage, string> = {
  not_contacted: "Not contacted",
  message_sent: "Message sent",
  replied: "Replied",
  working: "Working on it",
  buyer_enquiry: "Buyer enquiry",
  site_visit: "Site visit",
  not_fit: "Not a fit",
};
const RANK: Record<LandStage, number> = { not_contacted: 0, message_sent: 1, replied: 2, working: 3, buyer_enquiry: 4, site_visit: 5, not_fit: -1 };

export const QUESTIONS = [
  "Handled 5 acres or more in this area?",
  "Completed sales of similar land?",
  "Buyers looking for large plots now?",
  "Can market the whole plot without splitting it?",
  "Brokerage fee and terms?",
];

/** Your targets for the first round (from your plan), each counted from the broker cards. */
const TARGETS = [
  { key: "contacted", label: "Brokers contacted", target: 10, offset: 3, min: 1 },
  { key: "conversations", label: "Real conversations", target: 6, offset: 11, min: 2 },
  { key: "working", label: "Brokers willing to market the whole plot", target: 4, offset: 11, min: 3 },
  { key: "buyers", label: "Serious buyer enquiries", target: 2, offset: 19, min: 4 },
  { key: "visits", label: "Buyer site visits", target: 1, offset: 19, min: 5 },
] as const;

const DEFAULT_MESSAGE =
  "Hello {name}, I have a large plot of land I'd like to sell and I'm looking for an experienced broker to help find a buyer. Have you handled sales of this size in the area? I can share the location and details. Could we talk this week?";
const DEFAULT_FOLLOWUP = "Hello {name}, just following up on my message about the land. Would you be able to take a look? Happy to share details.";

interface Settings {
  start: string;
  review: string;
  deadline: string | null;
  priceLow: number | null;
  priceHigh: number | null;
  message: string;
  followup: string;
  decided: Record<string, string>;
}
const KEY = "land_sale";
const TASKS = "land_tasks";

export function landSettings(db: DB): Settings {
  const raw = getSetting(db, KEY);
  const s = raw ? (JSON.parse(raw) as Partial<Settings>) : {};
  return {
    start: s.start ?? "2026-12-28",
    review: s.review ?? "2027-01-08",
    deadline: s.deadline ?? null,
    priceLow: s.priceLow ?? null,
    priceHigh: s.priceHigh ?? null,
    message: s.message ?? DEFAULT_MESSAGE,
    followup: s.followup ?? DEFAULT_FOLLOWUP,
    decided: s.decided ?? {},
  };
}
export function saveLandSettings(db: DB, patch: Partial<Settings>) {
  const cur = landSettings(db);
  const next = { ...cur, ...patch };
  if (next.deadline !== null && !/^\d{4}-\d{2}-\d{2}$/.test(next.deadline)) throw new UserFacingError("Pick a date for the deadline.", 400, "invalid");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(next.start)) throw new UserFacingError("Pick a start date.", 400, "invalid");
  setSetting(db, KEY, JSON.stringify(next));
  logActivity(db, "user", "land.settings", null, {});
  return next;
}

interface Row {
  id: string; name: string; place: string; phone: string; priority: string; stage: LandStage; not_fit_reason: string; answers: string;
  fee_terms: string; price_view: string; notes: string; exclusive_asked: number; messaged_on: string | null; visit_on: string | null; position: number;
}
const toBroker = (r: Row): LandBroker => ({
  id: r.id, name: r.name, place: r.place, phone: r.phone, priority: r.priority === "B" ? "B" : "A", stage: r.stage, notFitReason: r.not_fit_reason,
  answers: JSON.parse(r.answers || "{}"), feeTerms: r.fee_terms, priceView: r.price_view, notes: r.notes, exclusiveAsked: !!r.exclusive_asked,
  messagedOn: r.messaged_on, visitOn: r.visit_on,
});

export function listBrokers(db: DB): LandBroker[] {
  return (db.prepare("SELECT * FROM land_brokers ORDER BY position, created_at").all() as Row[]).map(toBroker);
}
export function getBroker(db: DB, id: string): LandBroker | null {
  const r = db.prepare("SELECT * FROM land_brokers WHERE id = ?").get(id) as Row | undefined;
  return r ? toBroker(r) : null;
}

/**
 * Adds brokers from a pasted list, one per line: "Name, place, phone, A" (place, phone and priority optional; a line
 * with "B" or "priority B" is Priority B). A name already on the list is updated, never added twice.
 */
export function addBrokers(db: DB, text: string): LandBroker[] {
  const lines = text.split(/\n+/).map((l) => l.replace(/^\s*(?:\d+[.)]|[-•*])\s*/, "").trim()).filter(Boolean).slice(0, 40);
  if (!lines.length) throw new UserFacingError("Paste at least one broker, one per line.", 400, "invalid");
  const now = clockIso();
  let pos = (db.prepare("SELECT COALESCE(MAX(position), 0) AS p FROM land_brokers").get() as { p: number }).p;
  db.transaction(() => {
    for (const line of lines) {
      const parts = line.split(/\s*[,|\t]\s*|\s+[-–]\s+/).map((x) => x.trim()).filter(Boolean);
      const name = (parts.shift() ?? "").slice(0, 80);
      if (!name) continue;
      let priority = "A";
      let phone = "";
      const rest: string[] = [];
      for (const p of parts) {
        if (/^(?:priority\s*)?[ab]$/i.test(p)) priority = p.slice(-1).toUpperCase();
        else if (/^\+?[\d\s-]{8,}$/.test(p)) phone = p.replace(/[^\d+]/g, "");
        else rest.push(p);
      }
      const existing = db.prepare("SELECT id FROM land_brokers WHERE lower(name) = lower(?)").get(name) as { id: string } | undefined;
      if (existing) {
        db.prepare("UPDATE land_brokers SET place = COALESCE(NULLIF(?, ''), place), phone = COALESCE(NULLIF(?, ''), phone), priority = ?, updated_at = ? WHERE id = ?").run(rest.join(", ").slice(0, 80), phone, priority, now, existing.id);
      } else {
        db.prepare("INSERT INTO land_brokers (id, name, place, phone, priority, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(newId("lb"), name, rest.join(", ").slice(0, 80), phone, priority, ++pos, now, now);
      }
    }
  })();
  logActivity(db, "user", "land.brokers_added", null, { count: lines.length });
  return listBrokers(db);
}

export type BrokerPatch = Partial<{ name: string; place: string; phone: string; priority: "A" | "B"; stage: LandStage; notFitReason: string; answers: Record<string, string>; feeTerms: string; priceView: string; notes: string; exclusiveAsked: boolean; visitOn: string | null }>;

/** Changes one broker's card. Moving to "Working on it" needs fee terms written down first (your rule). */
export function updateBroker(db: DB, id: string, p: BrokerPatch, today: string): LandBroker {
  const cur = getBroker(db, id);
  if (!cur) throw new UserFacingError("That broker wasn't found.", 404, "not_found");
  const next = { ...cur, ...p, answers: p.answers ? { ...cur.answers, ...p.answers } : cur.answers };
  if (p.stage && !STAGES.includes(p.stage)) throw new UserFacingError("Unknown stage.", 400, "invalid");
  if (p.stage && RANK[p.stage] >= RANK.working && cur.stage !== p.stage && !next.feeTerms.trim()) throw new UserFacingError("Write down the fee terms first. A broker only counts as working on it once the fee is agreed in writing.", 400, "land_fee");
  if (p.stage === "site_visit" && !next.visitOn) throw new UserFacingError("Pick the site visit date.", 400, "invalid");
  const messagedOn = next.stage !== "not_contacted" && next.stage !== "not_fit" && !cur.messagedOn ? today : cur.messagedOn;
  db.prepare(
    "UPDATE land_brokers SET name = ?, place = ?, phone = ?, priority = ?, stage = ?, not_fit_reason = ?, answers = ?, fee_terms = ?, price_view = ?, notes = ?, exclusive_asked = ?, messaged_on = ?, visit_on = ?, updated_at = ? WHERE id = ?",
  ).run(next.name.slice(0, 80), next.place.slice(0, 80), next.phone.slice(0, 20), next.priority, next.stage, next.notFitReason.slice(0, 200), JSON.stringify(next.answers), next.feeTerms.slice(0, 300), next.priceView.slice(0, 200), next.notes.slice(0, 1000), next.exclusiveAsked ? 1 : 0, messagedOn, next.visitOn, clockIso(), id);
  logActivity(db, "user", "land.broker_updated", id, { stage: next.stage });
  closeLinkedTasks(db, id, next.stage);
  return getBroker(db, id)!;
}

export function removeBroker(db: DB, id: string) {
  closeLinkedTasks(db, id, "not_fit");
  db.prepare("DELETE FROM land_brokers WHERE id = ?").run(id);
}

/** The message to copy for a broker, with their name filled in. Never mentions money pressure. */
export function messageFor(db: DB, b: LandBroker, kind: "first" | "followup"): string {
  const s = landSettings(db);
  const first = b.name.split(/\s+/)[0];
  return (kind === "first" ? s.message : s.followup).replace(/\{name\}/g, first);
}

// ---------- tasks: the timeline as ordinary tasks, linked both ways ----------

type Link = { brokerId: string; kind: "message" | "followup" | "visit" };
function readLinks(db: DB): Record<string, Link> {
  try {
    return JSON.parse(getSetting(db, TASKS) || "{}") as Record<string, Link>;
  } catch {
    return {};
  }
}
const writeLinks = (db: DB, m: Record<string, Link>) => setSetting(db, TASKS, JSON.stringify(m));

/** Working days after a date (Sundays and 1 January skipped). */
export function workingDaysAfter(date: string, n: number): string {
  let d = date;
  let left = n;
  while (left > 0) {
    d = addDaysIso(d, 1);
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (dow !== 0 && !d.endsWith("-01-01")) left--;
  }
  return d;
}
const nextWorkingDay = (d: string) => {
  const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
  return dow === 0 || d.endsWith("-01-01") ? workingDaysAfter(d, 1) : d;
};

/** When each not-yet-contacted broker's first message is planned: Priority A three a day, then Priority B two a day. */
export function outreachDays(db: DB, today: string): Map<string, string> {
  const s = landSettings(db);
  const out = new Map<string, string>();
  let day = nextWorkingDay(s.start);
  const brokers = listBrokers(db);
  for (const [pri, perDay] of [["A", 3], ["B", 2]] as const) {
    const list = brokers.filter((b) => b.priority === pri);
    list.forEach((b, i) => {
      if (i > 0 && i % perDay === 0) day = workingDaysAfter(day, 1);
      if (b.stage === "not_contacted") out.set(b.id, day < today ? today : day);
    });
    if (list.length) day = workingDaysAfter(day, 1);
  }
  return out;
}

function makeTask(db: DB, links: Record<string, Link>, b: LandBroker, kind: Link["kind"], title: string, date: string, notes: string, tz: string | null) {
  const task = createTask(db, { title, type: "action", status: "open", priority: "high", plannedDate: date, notes, source: "nikki" } as never);
  setItemArea(db, `task:${task.id}`, "personal");
  links[task.id] = { brokerId: b.id, kind };
  if (kind === "visit" && tz) {
    try {
      createReminder(db, { title: `Tomorrow: ${title}`, taskId: task.id, when: { date: addDaysIso(date, -1), time: "18:00" }, source: "nikki" }, tz);
    } catch {
      /* the day before has passed: the task is on Today */
    }
  }
}

/**
 * Keeps the land sale's tasks in step with the broker cards, both ways, once on each look:
 * - a first message task on the planned day (up to two weeks ahead); ticking it marks the broker "Message sent";
 * - a follow-up 3 working days after a message with no reply (once);
 * - a site visit on its date, with a reminder the evening before;
 * - a task whose broker moved on (replied, not a fit) is closed, so nothing stale stays on Today.
 */
export function syncLandTasks(db: DB, today: string, tz: string | null = null): void {
  const links = readLinks(db);
  const brokers = listBrokers(db);
  if (!brokers.length) return;
  // Task ticked → broker card.
  for (const [taskId, l] of Object.entries(links)) {
    const t = getTask(db, taskId);
    const b = brokers.find((x) => x.id === l.brokerId);
    if (!t || !b) continue;
    if (t.status === "done" && l.kind === "message" && b.stage === "not_contacted") {
      db.prepare("UPDATE land_brokers SET stage = 'message_sent', messaged_on = ?, updated_at = ? WHERE id = ?").run((t.completedAt ?? clockIso()).slice(0, 10) > today ? today : (t.completedAt ?? today).slice(0, 10), clockIso(), b.id);
    }
  }
  const fresh = listBrokers(db);
  const has = (id: string, kind: Link["kind"]) => Object.entries(links).some(([tid, l]) => l.brokerId === id && l.kind === kind && !!getTask(db, tid));
  const days = outreachDays(db, today);
  const horizon = addDaysIso(today, 14);
  // Outreach start moved later ("not today, start January 2"): an open first-message task planned before its broker's
  // new day moves to that day. A task you moved later yourself stays where you put it.
  for (const [taskId, l] of Object.entries(links)) {
    if (l.kind !== "message") continue;
    const t = getTask(db, taskId);
    const day = days.get(l.brokerId);
    if (t && t.status === "open" && day && t.plannedDate && t.plannedDate < day) updateTask(db, taskId, { plannedDate: day });
  }
  for (const b of fresh) {
    const day = days.get(b.id);
    if (b.stage === "not_contacted" && day && day <= horizon && !has(b.id, "message")) {
      makeTask(db, links, b, "message", `Message ${b.name} on WhatsApp (land sale)`, day, "Open Land sale and tap Copy message, send it in WhatsApp yourself, then tick this. Nikki never sends anything.", tz);
    }
    if (b.stage === "message_sent" && b.messagedOn && !has(b.id, "followup")) {
      const due = workingDaysAfter(b.messagedOn, 3);
      if (due <= horizon) makeTask(db, links, b, "followup", `Follow up with ${b.name} (land sale)`, due < today ? today : due, "No reply yet. Copy the follow-up message on Land sale. Follow up at most twice.", tz);
    }
    if (b.stage === "site_visit" && b.visitOn && !has(b.id, "visit")) {
      makeTask(db, links, b, "visit", `Site visit with ${b.name} (land sale)`, b.visitOn < today ? today : b.visitOn, "Take the land papers. Note who the buyer is and what they want.", tz);
    }
  }
  writeLinks(db, links);
}

/** A broker who moved on doesn't leave a stale task behind. */
function closeLinkedTasks(db: DB, brokerId: string, stage: LandStage) {
  const links = readLinks(db);
  for (const [taskId, l] of Object.entries(links)) {
    if (l.brokerId !== brokerId) continue;
    const t = getTask(db, taskId);
    if (!t || t.status === "done") continue;
    const stale = (l.kind === "message" && stage !== "not_contacted") || (l.kind === "followup" && RANK[stage] >= RANK.replied) || stage === "not_fit";
    if (stale) updateTask(db, taskId, { status: "done" });
  }
}

// ---------- the picture: counters, checkpoints, decisions ----------

/**
 * A realistic timeline, counted FORWARD from the outreach start (owner's review, 28 Dec: checkpoints worked back from
 * the deadline gave "buyer chosen" five days away). Each stage has a typical range for a large rural plot: brokers
 * talking 1–2 weeks (matches the first-round targets); enquiries and site visits 1–3 months; price agreed 2–4 weeks; buyer's checks, agreement and
 * advance 2–4 weeks; registration and full payment 1–3 months after the agreement. Typical ranges, not promises.
 * A stage the broker cards show as reached is marked done; a stage running late pushes the ones after it.
 */
const TIMELINE: { label: string; min: number; max: number; reached: number | null }[] = [
  { label: "Brokers talking to you", min: 7, max: 14, reached: RANK.replied },
  { label: "Buyer enquiries and site visits", min: 28, max: 90, reached: RANK.site_visit },
  { label: "Price agreed, buyer chosen", min: 14, max: 28, reached: null },
  { label: "Buyer's checks, sale agreement and advance", min: 14, max: 28, reached: null },
  { label: "Registration and full money in your account", min: 30, max: 90, reached: null },
];
export function landTimeline(brokers: LandBroker[], start: string, deadline: string | null, today: string) {
  const best = Math.max(-1, ...brokers.map((b) => RANK[b.stage]));
  let early = start;
  let late = early;
  const checkpoints: LandState["checkpoints"] = [];
  for (const st of TIMELINE) {
    const done = st.reached !== null && best >= st.reached;
    if (done) {
      checkpoints.push({ label: st.label, earliest: today, likely: today, done: true, late: false });
      early = late = today;
      continue;
    }
    const e = addDaysIso(early, st.min);
    const l = addDaysIso(late, st.max);
    // Running late: the stage can't finish before today, and everything after it moves too.
    const ee = e < today ? today : e;
    const ll = l < ee ? ee : l;
    checkpoints.push({ label: st.label, earliest: ee, likely: ll, done: false, late: l < today });
    early = ee;
    late = ll;
  }
  const money = checkpoints[checkpoints.length - 1];
  const fmt = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
  let deadlineNote: string | null = null;
  if (deadline && money && !money.done) {
    if (deadline < money.earliest)
      deadlineNote = `${fmt(deadline)} is earlier than a realistic sale allows: the earliest is about ${fmt(money.earliest)}, more likely around ${fmt(money.likely)}. By ${fmt(deadline)} an advance is possible, the full amount is unlikely. Your money plan doesn't count land money until it is in your account, so plan as if it isn't there.`;
    else if (deadline < money.likely)
      deadlineNote = `${fmt(deadline)} is possible only if a buyer comes quickly; more likely the money arrives around ${fmt(money.likely)}.`;
    else deadlineNote = `${fmt(deadline)} fits a realistic timeline.`;
  }
  return { checkpoints, deadlineNote };
}

export function landState(db: DB, today: string): LandState {
  const brokers = listBrokers(db);
  const s = landSettings(db);
  if (!brokers.length && !getSetting(db, KEY)) return { active: false, brokers: [], counters: [], checkpoints: [], decisions: [], start: s.start, review: s.review, deadline: null, priceLow: null, priceHigh: null, message: s.message, followup: s.followup, todo: 0, line: "" };
  const at = (min: number) => brokers.filter((b) => RANK[b.stage] >= min).length;
  const counters = TARGETS.map((t) => ({ key: t.key, label: t.label, n: at(t.min), target: t.target, by: t.key === "contacted" ? workingDaysAfter(s.start, 3) : t.key === "buyers" || t.key === "visits" ? addDaysIso(s.review, 8) : s.review }));
  const { checkpoints, deadlineNote } = landTimeline(brokers, s.start, s.deadline, today);
  const decisions: LandState["decisions"] = [];
  if (!s.deadline) decisions.push({ key: "deadline", text: "Land sale: by what date do you need the sale money in your account? Nikki compares it with a realistic timeline.", choices: [] });
  for (const b of brokers) if (b.exclusiveAsked && !s.decided[`exclusive:${b.id}`]) decisions.push({ key: `exclusive:${b.id}`, text: `${b.name} asked for exclusive rights. Your rule: no exclusive rights at this stage.`, choices: ["Decline exclusive", "Discuss later"] });
  const working = at(RANK.working);
  if (today >= s.review && working < 3 && !s.decided[`widen:${s.review}`]) decisions.push({ key: `widen:${s.review}`, text: `Land sale review: ${working} of your brokers ${working === 1 ? "is" : "are"} working on it (fewer than 3). Widen the search to nearby towns and larger land brokers?`, choices: ["Yes, add a task to find 5 more", "Not now"] });
  const todo = (db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE deleted = 0 AND status = 'open' AND planned_date <= ? AND id IN (SELECT value FROM json_each(?))`).get(today, JSON.stringify(Object.keys(readLinks(db)))) as { n: number }).n;
  const talking = at(RANK.replied);
  const line = brokers.length ? `${talking} of ${brokers.length} brokers talking, ${at(RANK.buyer_enquiry)} buyer enquir${at(RANK.buyer_enquiry) === 1 ? "y" : "ies"}.${todo ? ` Today: ${todo} land sale task${todo === 1 ? "" : "s"}.` : ""}` : "No brokers added yet.";
  return { active: true, brokers, counters, checkpoints, deadlineNote, decisions, start: s.start, review: s.review, deadline: s.deadline, priceLow: s.priceLow, priceHigh: s.priceHigh, message: s.message, followup: s.followup, todo, line };
}

/** Your answer on a land sale decision. "Yes" to widening adds one task; Nikki never searches or contacts anyone. */
export function decideLand(db: DB, key: string, choice: string, today: string) {
  const s = landSettings(db);
  if (key.startsWith("widen:") && /^yes/i.test(choice)) {
    const t = createTask(db, { title: "Find 5 more land brokers in nearby towns and larger Kerala-wide land brokers (land sale)", type: "action", status: "open", priority: "high", plannedDate: today, source: "nikki" } as never);
    setItemArea(db, `task:${t.id}`, "personal");
  }
  if (key.startsWith("exclusive:") && /^decline/i.test(choice)) {
    const id = key.slice("exclusive:".length);
    const b = getBroker(db, id);
    if (b) db.prepare("UPDATE land_brokers SET notes = ?, updated_at = ? WHERE id = ?").run(`${b.notes}${b.notes ? "\n" : ""}${today}: exclusive rights declined.`.slice(0, 1000), clockIso(), id);
  }
  saveLandSettings(db, { decided: { ...s.decided, [key]: choice.slice(0, 60) } });
}

// ---------- chat: "Siby replied, has done 10-acre sales, wants 2%" ----------

const CHAT_STAGES: [RegExp, LandStage][] = [
  [/\b(?:not interested|not a fit|no good|declined|refused|can'?t help|won'?t)\b/i, "not_fit"],
  [/\bsite visit\b/i, "site_visit"],
  [/\bbuyer\b/i, "buyer_enquiry"],
  [/\b(?:agreed|will market|is marketing|working on it|taking it on|listed it)\b/i, "working"],
  [/\b(?:replied|called (?:back|me)|got back|responded|answered|spoke|talked)\b/i, "replied"],
  [/\b(?:messaged|sent (?:the )?message|whatsapped|sent it)\b/i, "message_sent"],
];

/** Reads a land sale update about a broker you already added. Null when the message isn't one. */
export function parseLandUpdate(db: DB, text: string, today: string): { broker: LandBroker; patch: BrokerPatch; summary: string } | null {
  if (text.length > 400) return null;
  // Something to do ("ask Siby about the site visit", "remind me to call Melamal") is a task, not news about a broker.
  if (/^\s*(?:please\s+)?(?:ask|call|ring|phone|message|text|whatsapp|remind|follow[ -]?up|chase|check|email|tell|send|book|schedule|plan)\b|\b(?:remind me|need to|have to|don'?t forget|should i|can you|could you)\b|\?\s*$/i.test(text)) return null;
  const brokers = listBrokers(db);
  if (!brokers.length) return null;
  const lower = text.toLowerCase();
  const broker = brokers
    .filter((b) => {
      const first = b.name.split(/\s+/)[0].toLowerCase();
      return first.length >= 3 && new RegExp(`\\b${first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(lower);
    })
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (!broker) return null;
  const patch: BrokerPatch = {};
  const said: string[] = [];
  const fee = /(\d+(?:\.\d+)?\s*%[^.,;]*|fee[^.;]*)/i.exec(text);
  if (fee) {
    patch.feeTerms = fee[1].trim();
    said.push(`fee terms: “${patch.feeTerms}”`);
  }
  if (/\bexclusive\b/i.test(text)) {
    patch.exclusiveAsked = true;
    said.push("asked for exclusive rights");
  }
  const stage = CHAT_STAGES.find(([re]) => re.test(text))?.[1];
  if (stage && stage !== broker.stage) {
    let st = stage;
    // Not yet "working on it" without fee terms: record the reply instead.
    if (RANK[st] >= RANK.working && st !== "not_fit" && !(patch.feeTerms || broker.feeTerms)) st = RANK[broker.stage] >= RANK.replied ? broker.stage : "replied";
    if (st === "site_visit") {
      const m = /\b(\d{1,2})\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*/i.exec(text);
      if (m) {
        const mon = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(m[2].toLowerCase());
        let y = Number(today.slice(0, 4));
        let d = `${y}-${String(mon + 1).padStart(2, "0")}-${String(Number(m[1])).padStart(2, "0")}`;
        if (d < today) d = `${++y}${d.slice(4)}`;
        patch.visitOn = d;
      } else st = RANK[broker.stage] >= RANK.buyer_enquiry ? broker.stage : "buyer_enquiry";
    }
    if (st !== broker.stage) {
      patch.stage = st;
      if (st === "not_fit") patch.notFitReason = text.slice(0, 200);
      said.unshift(`stage → ${STAGE_WORD[st]}${patch.visitOn ? ` on ${patch.visitOn}` : ""}`);
    }
  }
  if (!said.length) return null;
  patch.notes = `${broker.notes}${broker.notes ? "\n" : ""}${today}: ${text.slice(0, 300)}`;
  return { broker, patch, summary: said.join("; ") };
}

/** A land sale update in chat: saved straight away with Undo, and the reply says what changed. */
export function landAnswer(db: DB, text: string, today: string): { text: string; meta: Record<string, unknown> } | null {
  const u = parseLandUpdate(db, text, today);
  if (!u) return null;
  const prev = u.broker;
  try {
    updateBroker(db, prev.id, u.patch, today);
  } catch (e) {
    if (e instanceof UserFacingError) return { text: `${prev.name}: ${e.message}`, meta: {} };
    throw e;
  }
  const s = landState(db, today);
  const next = getBroker(db, prev.id)!;
  const tip = next.exclusiveAsked && !prev.exclusiveAsked ? " Your rule: no exclusive rights at this stage. It's in Needs your decision." : next.stage === "replied" && prev.stage !== "replied" ? ` Next: a call within a day. The five questions are on ${next.name}'s card.` : "";
  return { text: `Land sale, ${prev.name}: ${u.summary}.${tip} ${s.line}`.trim(), meta: { land: true, landUndo: { id: prev.id, prev }, quickReplies: ["Undo"] } };
}

/** "Undo" right after a land sale update puts the broker's card back exactly as it was. */
export function landUndo(db: DB, u: { id: string; prev: LandBroker }, said: string): { text: string; meta: Record<string, unknown> } | null {
  if (!/^\s*(undo|undo (it|that)|that'?s wrong)\s*[.!]?\s*$/i.test(said)) return null;
  const p = u.prev;
  db.prepare("UPDATE land_brokers SET stage = ?, not_fit_reason = ?, answers = ?, fee_terms = ?, price_view = ?, notes = ?, exclusive_asked = ?, messaged_on = ?, visit_on = ?, updated_at = ? WHERE id = ?").run(
    p.stage, p.notFitReason, JSON.stringify(p.answers), p.feeTerms, p.priceView, p.notes, p.exclusiveAsked ? 1 : 0, p.messagedOn, p.visitOn, clockIso(), p.id,
  );
  return { text: `Undone: ${p.name}'s card is back as it was (${STAGE_WORD[p.stage]}).`, meta: { land: true } };
}
