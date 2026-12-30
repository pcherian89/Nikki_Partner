import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Autopay emails become monthly bills (30 Dec): Nikki reads the bank's "Auto Pay … processed" email, offers to add it
// as a monthly bill, "add it every month" works without typing the amount, and a subscription payment is a bill, never
// everyday spending. Invented data only.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-autopay-"));
process.env.DATABASE_PATH = path.join(tmp, "nikki.db");
process.env.ANTHROPIC_API_KEY = "";
process.env.NIKKI_FAKE_NOW = "2027-03-20T04:30:00Z";

const { getDb, wipe, recentMessages } = await import("../db.js");
const ledger = await import("../money/ledger.js");
const { parseAutopay, offerAutopays, autopayProposal } = await import("../money/autopay.js");
const chat = await import("../money/chat.js");
const { moneyState } = await import("../money/summary.js");
const { subscriptionsRetagOnce } = await import("../money/daily.js");

const db = () => getDb("personal");
const P = (r: number) => r * 100;
const TODAY = "2027-03-20";
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => wipe(db()));

const EMAIL = { subject: "Auto Pay of INR 499.00 for EXAMPLEMUSIC* PREMIUM SUB processed", snippet: "", date: "2027-03-18T06:10:00Z" };

test("an autopay email is read as a monthly bill: name, amount and day", () => {
  const a = parseAutopay(EMAIL.subject, EMAIL.snippet, EMAIL.date);
  assert.ok(a);
  assert.equal(a.title, "Examplemusic Premium");
  assert.equal(a.amount, P(499));
  assert.equal(a.day, 18);
  assert.equal(a.date, "2027-03-18");
  const known = parseAutopay("Auto Pay of INR 1,650.00 for NETFLIX.COM processed", "", EMAIL.date);
  assert.equal(known?.title, "Netflix");
  assert.equal(known?.amount, P(1650));
});

test("failed, cancelled or newly set-up mandates are not bills", () => {
  for (const s of ["Auto Pay of INR 499.00 for EXAMPLEMUSIC failed", "E-mandate registered for EXAMPLEMUSIC, maximum amount INR 2000", "Your autopay for EXAMPLEMUSIC has been cancelled", "Reminder: INR 499 will be debited for EXAMPLEMUSIC autopay"]) {
    assert.equal(parseAutopay(s, "", EMAIL.date), null, s);
  }
  assert.equal(parseAutopay("Your order of INR 499 for EXAMPLEMUSIC", "", EMAIL.date), null);
});

test("Nikki offers a new autopay in chat once, and adding it marks this month's as already paid", async () => {
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(50000), asOfDate: "2027-03-10" });
  const found = [parseAutopay(EMAIL.subject, EMAIL.snippet, EMAIL.date)!];
  const asked = await offerAutopays(db(), TODAY, "Asia/Kolkata", async () => found);
  assert.equal(asked?.title, "Examplemusic Premium");
  const msg = recentMessages(db(), 5).at(-1)!;
  assert.match(msg.text, /autopay email: Examplemusic Premium, ₹499, taken on March 18/);
  assert.deepEqual((msg.meta as { quickReplies?: string[] }).quickReplies, ["Yes, add it", "No"]);
  // Asked once only, even on another day.
  assert.equal(await offerAutopays(db(), "2027-03-21", "Asia/Kolkata", async () => found), null);

  const before = moneyState(db(), TODAY);
  const r = chat.answerProposal(db(), (msg.meta as { moneyProposal: Parameters<typeof chat.applyProposal>[1] }).moneyProposal, "Yes, add it", TODAY);
  assert.match(r!.text, /Added Examplemusic Premium to your monthly bills, on the 18th/);
  const occ = ledger.listOccurrences(db()).filter((d) => d.title === "Examplemusic Premium");
  assert.equal(occ.find((d) => d.month === "2027-03")?.status, "paid");
  assert.equal(occ.find((d) => d.month === "2027-04")?.status, "open");
  // Paid after the last balance, so the cash goes down once; the everyday budget is untouched.
  const s = moneyState(db(), TODAY);
  assert.equal(s.cash!.amount, before.cash!.amount! - P(499));
  assert.equal(s.safe!.living?.spent ?? 0, before.safe!.living?.spent ?? 0);
});

test("an autopay that's already a monthly bill isn't offered again", async () => {
  ledger.addDueTemplate(db(), { direction: "out", title: "Examplemusic", category: "subscriptions", essential: false, amount: P(499), dayOfMonth: 18, confirmed: true });
  assert.equal(await offerAutopays(db(), TODAY, "Asia/Kolkata", async () => [parseAutopay(EMAIL.subject, "", EMAIL.date)!]), null);
});

test("'add it every month on the date in the email' is understood as money, without an amount", () => {
  assert.equal(chat.isMoneyMessage("add the examplemusic autopay email as a monthly bill"), true);
  assert.equal(chat.isMoneyMessage("can you add it every month on the date mentioned in the email"), true);
  assert.equal(chat.isMoneyMessage("remind me every month to check my email"), false);
});

test("a spend on a monthly bill pays that bill and doesn't lower the everyday limit", () => {
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(50000), asOfDate: "2027-03-10" });
  ledger.setLivingMonthly(db(), P(15000));
  chat.applyProposal(db(), { type: "monthly_due", items: [{ title: "Examplemusic", amount: P(499) }], day: 22, dollars: null }, TODAY);
  const before = moneyState(db(), TODAY);
  const r = chat.applyProposal(db(), { type: "entry", kind: "expense", category: "examplemusic", amount: P(499), date: TODAY, account: null, toAccount: null, inSnapshot: false, note: "examplemusic" }, TODAY);
  const occ = ledger.listOccurrences(db()).find((d) => d.title === "Examplemusic" && d.month === "2027-03");
  assert.equal(occ?.status, "paid");
  const s = moneyState(db(), TODAY);
  assert.equal(s.safe!.living!.spent, before.safe!.living!.spent, "not everyday spending");
  assert.ok(s.safe!.limit! >= before.safe!.limit!, "the limit doesn't drop: the bill was already set aside");
  // Undo puts the bill back as due.
  const u = chat.answerUndo(db(), (r.meta as { entryId: string }).entryId, "Undo", TODAY);
  assert.ok(u, JSON.stringify(r.meta));
  assert.equal(ledger.listOccurrences(db()).find((d) => d.title === "Examplemusic" && d.month === "2027-03")?.status, "open");
});

test("a spend told before the bill was added is linked to this month's bill, not counted twice", () => {
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(50000), asOfDate: "2027-03-10" });
  chat.applyProposal(db(), { type: "entry", kind: "expense", category: "examplemusic", amount: P(499), date: "2027-03-18", account: null, toAccount: null, inSnapshot: false, note: "examplemusic" }, TODAY);
  const before = moneyState(db(), TODAY);
  chat.applyProposal(db(), { ...autopayProposal(parseAutopay(EMAIL.subject, "", EMAIL.date)!), items: [{ title: "Examplemusic", amount: P(499) }] }, TODAY);
  const s = moneyState(db(), TODAY);
  assert.equal(ledger.listOccurrences(db()).find((d) => d.title === "Examplemusic" && d.month === "2027-03")?.status, "paid");
  assert.equal(s.cash!.amount, before.cash!.amount, "no second payment");
  assert.equal(s.safe!.living?.spent ?? 0, 0, "the earlier spend is now a bill");
});

test("earlier spends on a named subscription stop counting as everyday spending (once)", () => {
  ledger.addSnapshot(db(), { scope: "total", accountId: null, amount: P(50000), asOfDate: "2027-03-10" });
  ledger.setLivingMonthly(db(), P(15000));
  ledger.addEntry(db(), { date: "2027-03-15", kind: "expense", category: "netflix", amount: P(649), accountId: null, toAccountId: null, inSnapshot: false, note: "netflix" });
  ledger.addEntry(db(), { date: "2027-03-15", kind: "expense", category: "food", amount: P(300), accountId: null, toAccountId: null, inSnapshot: false, note: "lunch" });
  subscriptionsRetagOnce(db());
  assert.equal(moneyState(db(), TODAY).safe!.living!.spent, P(300));
});

test("asking from chat with no autopay email found says what to type, and never claims it can't add bills", async () => {
  const r = await chat.moneyAnswer(db(), "add the autopay email as a monthly bill", TODAY);
  assert.match(r!.text, /couldn't find an autopay email/);
  assert.doesNotMatch(r!.text, /can't (?:set up|add)/);
});
