import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

// Release 2: fixes from the Release 1 live checks (1 Dec).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-r2-"));
process.env.DATABASE_PATH = path.join(tmp, "nikki.db");
process.env.ANTHROPIC_API_KEY = "";
process.env.NIKKI_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.NIKKI_TEST = "1";

const { getDb } = await import("../db.js");
const { bootstrapSystem } = await import("../system/bootstrap.js");
const { briefingIntent, detectIntent, senderName, plainAsk } = await import("../google/chat.js");
const { needsUnderstanding } = await import("../understand.js");
const { ruleTriage } = await import("../google/triage.js");
const { meetingWords } = await import("../briefing.js");
const { statusAnswer } = await import("../actionStatus.js");

const db = () => getDb("personal");
await bootstrapSystem(db());
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('"brief me" in quote marks, or with punctuation, still asks for the briefing', () => {
  for (const t of ['"brief me"', "“brief me”", "'Brief me.'", "brief me!", "  catch me up?  "]) {
    assert.equal(briefingIntent(t, "2026-12-01")?.kind, "briefing", t);
    assert.equal(detectIntent(t, "2026-12-01")?.kind, "briefing", t);
  }
  assert.equal(briefingIntent('"prepare for next meeting"', "2026-12-01")?.kind, "meeting_prep");
  assert.equal(plainAsk('"did you save it to Gmail?"'), "did you save it to Gmail?");
  assert.equal(needsUnderstanding(db(), '"did you save it to Gmail?"'), true);
});

const thread = (sender: string, senderEmail: string, subject: string, snippet = "") =>
  ({ accountId: "a", threadId: "t", sender, senderEmail, subject, snippet, accountEmail: "me@gmail.com", messageCount: 1, flagged: [], category: null, standing: null }) as any;

test("an automated alert that needs doing is 'needs your action', never 'needs your reply'", () => {
  const crash = ruleTriage(thread("hello@notify.railway.app", "hello@notify.railway.app", "Deployment crashed for Nikki_Partner", "Your deployment crashed"));
  assert.equal(crash?.bucket, "action");
  assert.equal(crash?.urgent, true);
  const google = ruleTriage(thread("Google <no-reply@accounts.google.com>", "no-reply@accounts.google.com", "Security alert", "Nikki was granted access"));
  assert.equal(google?.bucket, "fyi");
  const bank = ruleTriage(thread("Bank <alerts@bank.example>", "alerts@bank.example", "Your statement is ready"));
  assert.equal(bank?.bucket, "fyi");
  assert.equal(ruleTriage(thread("Asha Rao <asha@venue.example>", "asha@venue.example", "Venue contract")), null, "a person still goes to the AI");
});

test("senders read as names: a person's name, or the organisation behind a bare address", () => {
  assert.equal(senderName("Asha Rao <asha@venue.example>", "asha@venue.example"), "Asha Rao");
  assert.equal(senderName("hello@notify.railway.app", "hello@notify.railway.app"), "Railway");
  assert.equal(senderName("no-reply@accounts.google.com", "no-reply@accounts.google.com"), "Google");
  assert.equal(senderName("bmcoch1292@centralbank.bank.in", "bmcoch1292@centralbank.bank.in"), "Centralbank");
});

test("meeting prep searches email only with words that say what the meeting is about", () => {
  assert.deepEqual(meetingWords("Everything worked out dinner 🎉"), []);
  assert.deepEqual(meetingWords("Revivo product review"), ["revivo", "product"]);
  assert.deepEqual(meetingWords("Weekly sync with Asha"), ["asha"]);
});

test("'did you save it to Gmail?' answers the question first, and says where the draft really is", () => {
  db().prepare("INSERT INTO connected_accounts (id, provider, label, space_id, status, created_at, updated_at, email) VALUES ('acc1', 'google_personal', 'Personal', 'personal', 'connected', datetime('now'), datetime('now'), 'me@gmail.com')").run();
  const now = new Date().toISOString();
  db().prepare("INSERT INTO email_drafts (id, account_id, to_addr, subject, body, status, created_at, updated_at) VALUES ('d1', 'acc1', 'bank@example.com', 'Re: Repayment details education loan', 'Hello', 'draft', ?, ?)").run(now, now);
  let a = statusAnswer(db(), "the loan repayment draft saved to Gmail", "Asia/Kolkata", false);
  assert.match(a.text, /^Not yet\. The draft is only in Nikki, not in Gmail/);
  assert.match(a.text, /Save to Gmail Drafts on it to put it in Gmail in me@gmail\.com/);
  assert.doesNotMatch(a.text, /Nothing has been saved by me/);
  db().prepare("UPDATE email_drafts SET gmail_saved_at = ? WHERE id = 'd1'").run(now);
  a = statusAnswer(db(), "the loan repayment draft saved to Gmail", "Asia/Kolkata", false);
  assert.match(a.text, /^Yes, it's saved in your Gmail Drafts\. It hasn't been sent/);
  assert.match(a.text, /saved in Gmail Drafts in me@gmail\.com, not sent/);
});
