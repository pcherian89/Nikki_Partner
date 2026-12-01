import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

// Release 1: the copy on your own device, checked and restorable (the recovery procedure, end to end).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nikki-offsite-"));
const KEY = randomBytes(32).toString("base64");
process.env.DATABASE_PATH = path.join(tmp, "nikki.db");
process.env.ANTHROPIC_API_KEY = "";
process.env.NIKKI_ENCRYPTION_KEY = KEY;
process.env.NIKKI_TEST = "1";

const { app } = await import("../index.js");
const { getDb, createTask, listTasks } = await import("../db.js");
const { bootstrapSystem } = await import("../system/bootstrap.js");
const { makeBackup, backupPath } = await import("../system/backup.js");
const { remindOffsiteBackup } = await import("../system/offsite.js");

const db = () => getDb("personal");
let server: Server;
let base = "";
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  await bootstrapSystem(db());
});
after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const upload = async (url: string, data: Buffer, headers: Record<string, string> = {}) => {
  const res = await fetch(base + url, { method: "POST", headers: { "content-type": "application/octet-stream", "x-workspace": "personal", "x-file-name": "nikki-test.db.enc", ...headers }, body: new Uint8Array(data) });
  return { status: res.status, json: (await res.json()) as any };
};

test("a downloaded backup can be checked: it opens, passes its check and shows what it holds; nothing changes", async () => {
  createTask(db(), { title: "Before the backup", type: "action", status: "todo" } as any);
  const b = (await makeBackup(db()))!;
  const file = fs.readFileSync(backupPath(b.file)!);
  const r = await upload("/api/system/backups/verify", file);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.report.ok, true);
  assert.ok(r.json.report.counts.tasks >= 1);
  assert.ok(r.json.lastOffsiteCheck?.at);
  assert.ok(fs.readdirSync(os.tmpdir()).every((f) => !f.startsWith("nikki-check-")), "the decrypted copy is deleted");

  // A damaged file, or one that isn't a backup, is reported plainly.
  const bad = Buffer.from(file);
  bad[bad.length - 5] ^= 0xff;
  const r2 = await upload("/api/system/backups/verify", bad);
  assert.equal(r2.json.report.ok, false);
  assert.match(r2.json.report.detail, /couldn't be opened/);
});

test("the recovery procedure works: the restore script and the in-app restore both bring back the backup's data", async () => {
  const b = (await makeBackup(db()))!;
  const sealed = fs.readFileSync(backupPath(b.file)!);
  createTask(db(), { title: "Made after the backup", type: "action", status: "todo" } as any);

  // 1. The documented script, with the key from the password manager.
  const out = path.join(tmp, "restored-by-script.db");
  const script = spawnSync(process.execPath, ["--import", "tsx", "scripts/restore-backup.ts", backupPath(b.file)!, out], { env: { ...process.env, NIKKI_ENCRYPTION_KEY: KEY }, encoding: "utf8" });
  assert.equal(script.status, 0, script.stderr);
  assert.ok(fs.statSync(out).size > 0);

  // 2. In the app: refused without the typed confirmation, and a bad file changes nothing.
  assert.equal((await upload("/api/system/backups/restore", sealed)).status, 400);
  const bad = Buffer.from(sealed);
  bad[10] ^= 0xff;
  const r0 = await upload("/api/system/backups/restore", bad, { "x-confirm": "RESTORE" });
  assert.equal(r0.status, 400);
  assert.ok(listTasks(db()).some((t) => t.title === "Made after the backup"), "nothing restored from a bad file");

  const r = await upload("/api/system/backups/restore", sealed, { "x-confirm": "RESTORE" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const titles = listTasks(db()).map((t) => t.title);
  assert.ok(titles.includes("Before the backup"));
  assert.ok(!titles.includes("Made after the backup"), "back to the backup's state");
  assert.ok(fs.existsSync(path.join(tmp, r.json.keptAs)), "the data before the restore is kept beside it");
});

test("a weekly reminder to save an off-server copy, once per week", async () => {
  const first = await remindOffsiteBackup(db());
  assert.ok(first?.created);
  assert.match(first!.item.title, /backup/);
  const again = await remindOffsiteBackup(db());
  assert.equal(again?.created, false);
});
