import type { DB } from "./db.js";
import type { PlannerProvider } from "./provider/types.js";
import { RESPONSE_JSON_SCHEMA, ModelResponse } from "./schema.js";
import { spend } from "./system/budget.js";
import { brainFacts } from "./brain.js";

/**
 * The plan builder's expert review (28 Dec, owner: "if this was a strong skill she should have done this by herself …
 * it should be a panel of experts"). Whenever Nikki drafts a plan for a goal, before it is shown:
 *  1. research: a short web search for real benchmarks (how long each stage usually takes, typical numbers, risks);
 *  2. review: the draft is checked from three angles (a specialist in the goal's field, a money adviser who sees the
 *     person's real numbers, a realist on timelines and risks), and comes back corrected, with earliest and likely
 *     dates, the assumptions and the sources.
 * Nothing is saved until the person confirms, as before. If the budget is low or a step fails, the draft is shown
 * as it was, and Nikki says it wasn't reviewed: never a silent "expert" label.
 */

/** At most this many web searches per plan ($10 per 1,000 searches, so about ₹3 for three). */
export const RESEARCH_SEARCHES = 3;
/** Skip the review when less than this is left of the month's AI budget (USD). */
const MIN_BUDGET_USD = 0.5;

export type DraftPlan = NonNullable<ModelResponse["project_plan"]>;

export interface PlanReview {
  plan: DraftPlan;
  /** The lines added to Nikki's reply. */
  note: string;
}

const RESEARCH_SYSTEM = `You research realistic benchmarks for one person's goal plan. They live in Kerala, India; use Indian figures where they exist.
Use web search (at most ${RESEARCH_SEARCHES} searches) to find: how long each stage of a goal like this usually takes, typical numbers (for example conversion rates, salary increases, sale times, costs), and the common risks.
Reply in at most 200 words: bullet points, each ending with its source URL. Say plainly when you found nothing reliable for a point. Never invent a figure or a source.`;

const REVIEW_SYSTEM = `You are a review panel checking a plan that Nikki, a personal assistant, drafted for the person. The panel has three members:
1. a specialist in the goal's field;
2. a money adviser who knows the person's real money (in FACTS);
3. a realist on timelines and risks.
Check the draft against the research notes and the facts. Fix what is wrong: dates that are unrealistic (think in ranges: the earliest a stage can realistically finish and the likely date), missing stages, steps that clash with their money, working hours or other goals, and measures that don't show progress. Keep what is good. Use the research only where it applies; when research is missing, use well-known typical ranges and say that they are typical.
The person's own date: if it is earlier than realistic, keep it as a stretch target in your note, but set milestone dates and target_date to the likely dates.
Keep the plan's limits: 3–8 milestones in order, tasks only for the first one or two milestones (at most 10), each task with milestone_ref. Keep project_id as given. Never invent facts about the person; put what you assumed in assumptions.
Write in plain, simple English. Reply with JSON: verdict (one sentence), changes (at most 5 short sentences: what you changed and why), earliest and likely (YYYY-MM-DD for the goal's finish, or ""), stretch_note (one sentence if their date is earlier than realistic, else ""), assumptions (at most 5), sources (the URLs you relied on, at most 5), project_plan (the corrected plan).`;

// Built on first use: schema.ts and this file import each other through brain.ts.
const reviewSchema = () => {
  const planSchema = (RESPONSE_JSON_SCHEMA as unknown as { properties: { project_plan: { anyOf: Record<string, unknown>[] } } }).properties.project_plan.anyOf[0];
  const str = { type: "string" };
  return {
    type: "object",
    additionalProperties: false,
    required: ["verdict", "changes", "earliest", "likely", "stretch_note", "assumptions", "sources", "project_plan"],
    properties: { verdict: str, changes: { type: "array", items: str }, earliest: str, likely: str, stretch_note: str, assumptions: { type: "array", items: str }, sources: { type: "array", items: str }, project_plan: planSchema },
  };
};

const day = (d: string) => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(`${d}T00:00:00Z`).toLocaleString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }) : d);

function parseJson(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  return JSON.parse(a >= 0 && b > a ? t.slice(a, b + 1) : t);
}

export async function reviewPlan(db: DB, provider: PlannerProvider, o: { draft: DraftPlan; said: string; today: string }): Promise<PlanReview | { skipped: string }> {
  if (spend(db).remainingUsd < MIN_BUDGET_USD) return { skipped: "This month's AI budget is nearly used, so this draft hasn't been through the expert review yet." };
  const facts = JSON.stringify(brainFacts(db, o.today) ?? {});
  const draft = JSON.stringify(o.draft);
  const ask = `Today: ${o.today}\nWhat the person said: ${o.said.slice(0, 800)}\nDRAFT PLAN: ${draft}`;
  // 1. Research (best effort: the review still runs without it).
  let research = "";
  try {
    const r = await provider.generate({ system: RESEARCH_SYSTEM, messages: [{ role: "user", content: ask }], schema: {}, freeText: true, webSearch: RESEARCH_SEARCHES, workflow: "plan_research" });
    research = r.text.trim().slice(0, 4000);
  } catch {
    research = "";
  }
  // 2. The panel's review.
  try {
    const r = await provider.generate({
      system: REVIEW_SYSTEM,
      messages: [{ role: "user", content: `${ask}\n\nRESEARCH NOTES:\n${research || "(no research available)"}\n\nFACTS (what Nikki knows about the person):\n${facts.slice(0, 12000)}` }],
      schema: reviewSchema(),
      workflow: "plan_review",
    });
    const v = parseJson(r.text) as { verdict: string; changes: string[]; earliest: string; likely: string; stretch_note: string; assumptions: string[]; sources: string[]; project_plan: unknown };
    const parsed = ModelResponse.shape.project_plan.safeParse(v.project_plan);
    if (!parsed.success || !parsed.data) return { skipped: "The expert review didn't come back in a usable form, so this is my own draft, not yet reviewed." };
    const plan = { ...parsed.data, project_id: o.draft.project_id };
    const lines = [`Checked by my review panel (a specialist in this area, a money adviser who sees your numbers, and a realist on timelines)${research ? ", with research" : ""}: ${v.verdict.trim()}`];
    const changes = (v.changes ?? []).filter((c) => c.trim()).slice(0, 5);
    if (changes.length) lines.push(`What changed:\n${changes.map((c) => `- ${c.trim()}`).join("\n")}`);
    if (v.earliest || v.likely) lines.push(`Realistic finish: ${v.earliest ? `earliest ${day(v.earliest)}` : ""}${v.earliest && v.likely ? ", " : ""}${v.likely ? `likely ${day(v.likely)}` : ""}.`);
    if (v.stretch_note?.trim()) lines.push(v.stretch_note.trim());
    const assumptions = (v.assumptions ?? []).filter((a) => a.trim()).slice(0, 5);
    if (assumptions.length) lines.push(`Assumed: ${assumptions.join("; ")}.`);
    const sources = (v.sources ?? []).filter((s) => /^https?:\/\//.test(s.trim())).slice(0, 5);
    if (sources.length) lines.push(`Sources: ${sources.join(" ")}`);
    return { plan, note: lines.join("\n\n") };
  } catch {
    return { skipped: "The expert review couldn't run just now, so this is my own draft, not yet reviewed. Say \"review this plan\" to try again." };
  }
}
