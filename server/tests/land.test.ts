import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The land sale (27 Dec). INVENTED brokers only: no real names, numbers or prices belong in this public repository.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-land-"));
process.env.DATABASE_PATH = path.join(tmp, "nikki.db");
process.env.ANTHROPIC_API_KEY = "";
process.env.NIKKI_FAKE_NOW = "2026-12-28T04:30:00Z";

const { getDb, wipe, setSetting, getTask, updateTask } = (await import("../db.js")) as any;
const land = (await import("../land.js")) as any;
const { brainFacts } = (await import("../brain.js")) as any;
const dbModGoals = (await import("../db.js")) as any;
const db = () => getDb("personal");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => {
  wipe(db());
  setSetting(db(), "land_sale", "");
  setSetting(db(), "land_tasks", "");
});
const LIST = "Alpha Realty, Town One, 9000000001, A\nBeta Lands, Town Two, A\nGamma Homes, A\nDelta Plots, B\nEpsilon Estates, B";

test("brokers from a pasted list; first messages planned as tasks, Priority A three a day then B two a day", () => {
  land.addBrokers(db(), LIST);
  land.addBrokers(db(), "Alpha Realty, Town One"); // same name again: updated, not added twice
  assert.equal(land.listBrokers(db()).length, 5);
  const days = land.outreachDays(db(), "2026-12-28");
  const byName = (n: string) => days.get(land.listBrokers(db()).find((b: any) => b.name === n).id);
  assert.equal(byName("Alpha Realty"), "2026-12-28");
  assert.equal(byName("Gamma Homes"), "2026-12-28");
  assert.equal(byName("Delta Plots"), "2026-12-29");
  land.syncLandTasks(db(), "2026-12-28");
  const tasks = db().prepare("SELECT title, planned_date FROM tasks WHERE deleted = 0 AND title LIKE 'Message %'").all();
  assert.equal(tasks.length, 5);
  land.syncLandTasks(db(), "2026-12-28");
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM tasks WHERE deleted = 0 AND title LIKE 'Message %'").get().n, 5, "never made twice");
});

test("ticking the message task marks the broker sent; a follow-up comes 3 working days later; a reply closes it", () => {
  land.addBrokers(db(), "Alpha Realty, A");
  land.syncLandTasks(db(), "2026-12-28");
  const t = db().prepare("SELECT id FROM tasks WHERE title LIKE 'Message Alpha%'").get();
  updateTask(db(), t.id, { status: "done" });
  land.syncLandTasks(db(), "2026-12-28");
  const b = land.listBrokers(db())[0];
  assert.equal(b.stage, "message_sent");
  const f = db().prepare("SELECT id, planned_date FROM tasks WHERE title LIKE 'Follow up with Alpha%'").get();
  assert.equal(f.planned_date, "2026-12-31");
  land.updateBroker(db(), b.id, { stage: "replied" }, "2026-12-29");
  assert.equal(getTask(db(), f.id).status, "done", "a reply closes the follow-up");
});

test("'Working on it' needs fee terms first; counters come from the cards; deadline is never guessed", () => {
  land.addBrokers(db(), LIST);
  const [a, b] = land.listBrokers(db());
  assert.throws(() => land.updateBroker(db(), a.id, { stage: "working" }, "2026-12-29"), /fee terms/);
  land.updateBroker(db(), a.id, { stage: "working", feeTerms: "2% on sale" }, "2026-12-29");
  land.updateBroker(db(), b.id, { stage: "replied" }, "2026-12-29");
  const s = land.landState(db(), "2026-12-29");
  const c = Object.fromEntries(s.counters.map((x: any) => [x.key, x.n]));
  assert.deepEqual([c.contacted, c.conversations, c.working], [2, 2, 1]);
  assert.equal(s.deadline, null);
  assert.ok(s.decisions.some((d: any) => d.key === "deadline"), "asks for the deadline");
  land.saveLandSettings(db(), { deadline: "2027-06-30" });
  const s2 = land.landState(db(), "2026-12-29");
  // Review 28 Dec: a realistic timeline counted forward, never squeezed back from the deadline.
  assert.equal(s2.checkpoints[0].done, true, "brokers are already talking (from the cards)");
  assert.deepEqual([s2.checkpoints[1].earliest, s2.checkpoints[1].likely], ["2027-01-26", "2027-03-29"]);
  assert.deepEqual([s2.checkpoints.at(-1).earliest, s2.checkpoints.at(-1).likely], ["2027-03-25", "2027-08-22"]);
  assert.match(s2.deadlineNote, /^June 30 is possible only if a buyer comes quickly/);
  land.saveLandSettings(db(), { deadline: "2027-02-15" });
  const s3 = land.landState(db(), "2026-12-29");
  assert.match(s3.deadlineNote, /^February 15 is earlier than a realistic sale allows: the earliest is about March 25/);
  assert.equal(s3.checkpoints.at(-1).earliest, "2027-03-25", "the deadline never moves the stages");
  // Review with fewer than 3 working: widen the search? Yes adds one task; Nikki never contacts anyone.
  const r = land.landState(db(), "2027-01-08");
  const widen = r.decisions.find((d: any) => d.key.startsWith("widen:"));
  assert.ok(widen);
  land.decideLand(db(), widen.key, "Yes, add a task to find 5 more", "2027-01-08");
  assert.ok(db().prepare("SELECT 1 FROM tasks WHERE title LIKE 'Find 5 more land brokers%'").get());
  assert.ok(!land.landState(db(), "2027-01-08").decisions.some((d: any) => d.key === widen.key));
});

test("chat: 'Beta replied, wants 2%' updates the card with Undo; a task about a broker is left to the planner", () => {
  land.addBrokers(db(), LIST);
  const r = land.landAnswer(db(), "Beta replied, has sold big plots, wants 2% fee", "2026-12-29");
  assert.match(r.text, /Land sale, Beta Lands: stage → Replied; fee terms: “2% fee”/);
  const b = land.listBrokers(db()).find((x: any) => x.name === "Beta Lands");
  assert.equal(b.stage, "replied");
  assert.equal(b.feeTerms, "2% fee");
  land.landUndo(db(), r.meta.landUndo, "Undo");
  assert.equal(land.listBrokers(db()).find((x: any) => x.name === "Beta Lands").stage, "not_contacted");
  assert.equal(land.landAnswer(db(), "Ask Beta about the site visit", "2026-12-29"), null);
  assert.equal(land.landAnswer(db(), "Remind me to call Gamma tomorrow", "2026-12-29"), null);
  const ex = land.landAnswer(db(), "Gamma called back and wants exclusive rights", "2026-12-29");
  assert.match(ex.text, /no exclusive rights at this stage/);
  assert.ok(land.landState(db(), "2026-12-29").decisions.some((d: any) => d.key.startsWith("exclusive:")));
});

test("one brain: the summary Nikki's chat sees carries the land sale and asks for the missing deadline", () => {
  land.addBrokers(db(), LIST);
  const f = brainFacts(db(), "2026-12-28");
  assert.match(f.land_sale.status, /0 of 5 brokers talking/);
  assert.match(f.land_sale.deadline, /not set/);
  assert.ok(f.unknown_facts_to_ask_for.some((x: string) => /by what date/.test(x)));
  assert.match(f.land_sale.rule, /never cash until it arrives/);
});

test("one brain knows every goal: written in Context, remembered from chat, and projects with a plan", () => {
  const { saveProfile, getProfile } = dbModGoals;
  saveProfile(db(), { ...getProfile(db()), goals: "- Run a half marathon\n- Grow the coaching business" });
  db().prepare("INSERT INTO memory_items (id, kind, text, status, created_at, updated_at) VALUES ('m1', 'goal', 'Learn to swim', 'confirmed', '2026-12-01', '2026-12-01')").run();
  db().prepare("INSERT INTO memory_items (id, kind, text, status, created_at, updated_at) VALUES ('m2', 'goal', 'Old goal', 'outdated', '2026-12-01', '2026-12-01')").run();
  const g = brainFacts(db(), "2026-12-28").your_goals;
  assert.deepEqual(g.stated, ["Run a half marathon", "Grow the coaching business"]);
  assert.deepEqual(g.remembered, ["Learn to swim"], "an outdated goal is left out");
});

test("starting outreach later moves the first-message tasks to the new days, and the timeline follows", () => {
  land.addBrokers(db(), LIST);
  land.syncLandTasks(db(), "2026-12-28");
  land.saveLandSettings(db(), { start: "2027-01-02", review: "2027-01-13" });
  land.syncLandTasks(db(), "2026-12-28");
  const rows = db().prepare("SELECT title, planned_date FROM tasks WHERE deleted = 0 AND title LIKE 'Message %' ORDER BY planned_date, title").all();
  assert.equal(rows.length, 5, "moved, not duplicated");
  assert.deepEqual(rows.map((r: any) => r.planned_date), ["2027-01-02", "2027-01-02", "2027-01-02", "2027-01-04", "2027-01-04"]);
  const s = land.landState(db(), "2026-12-28");
  assert.equal(s.checkpoints[0].earliest, "2027-01-09");
});
