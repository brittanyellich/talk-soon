import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { PEOPLE } from "../src/people.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";

const [robin, sam] = PEOPLE.map((p) => p.did);
const KEY = "3kabcdefghij2";
const when = { opensOn: "2027-06-30", timeZone: "America/Los_Angeles" };
const NINE = Date.parse("2027-06-30T16:00:00Z");

function setup({ file, senders } = {}) {
  const time = { now: Date.parse("2026-12-31T20:00:00Z") };
  const now = () => time.now;
  senders ??= createFakeSenders({ people: PEOPLE, now });
  const reminders = createReminders({ file, now, senders, appUrl: "http://localhost:1" });
  const nudges = () => senders.outbox().filter((m) => !m.key.startsWith("confirm/"));
  const status = (did = robin) => reminders.list(did)[0]?.deliveries.map((d) => d.status);
  return { time, senders, reminders, nudges, status };
}
async function confirmEmail({ reminders, senders }, did, email) {
  await reminders.setEmail(did, email);
  reminders.confirmEmail(senders.outbox().at(-1).text.split("/#/confirm/")[1]);
}

test("one nudge at 9 AM, however often it checks", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  s.reminders.set(robin, KEY, when);
  s.time.now = NINE - 1;
  await s.reminders.tick();
  assert.equal(s.nudges().length, 0);
  s.time.now = NINE;
  await Promise.all([s.reminders.tick(), s.reminders.tick(), s.reminders.tick()]);
  s.time.now += 1e10;
  await s.reminders.tick();
  assert.equal(s.nudges().length, 1);
  assert.match(s.nudges()[0].text, new RegExp(`/#/letter/${KEY}$`));
});

test("neither, email only, and both", async () => {
  for (const [dm, email] of [[false, false], [false, true], [true, true]]) {
    const s = setup();
    await s.reminders.setDm(robin, dm);
    if (email) await confirmEmail(s, robin, "robin@example.com");
    s.reminders.set(robin, KEY, when);
    s.time.now = NINE;
    await s.reminders.tick();
    assert.deepEqual(s.nudges().map((m) => m.channel).sort(), [dm && "dm", email && "email"].filter(Boolean));
  }
});

test("email needs confirming, links work once and expire, removal deletes it", async () => {
  const s = setup();
  await s.reminders.setEmail(robin, "robin@example.com");
  const token = s.senders.outbox()[0].text.split("/#/confirm/")[1];
  s.reminders.set(robin, KEY, when);
  s.time.now += 25 * 3600_000;
  assert.throws(() => s.reminders.confirmEmail(token), /expired/);
  s.time.now = NINE;
  await s.reminders.tick();
  assert.equal(s.nudges().length, 0);

  await confirmEmail(s, robin, "robin@example.com");
  const used = s.senders.outbox().at(-1).text.split("/#/confirm/")[1];
  assert.throws(() => s.reminders.confirmEmail(used), /already used/);
  await s.reminders.setEmail(robin, "new@example.com");
  assert.equal(s.reminders.settings(robin).emailConfirmed, false);
  assert.equal(s.reminders.removeEmail(robin).email, null);
  await assert.rejects(s.reminders.setEmail(robin, "a@b.c\nBcc: x@y.z"), /email address/);
});

test("after downtime, a late nudge goes out once", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  s.reminders.set(robin, KEY, when);
  s.time.now = NINE + 40 * 86400_000;
  await s.reminders.tick();
  await s.reminders.tick();
  assert.equal(s.nudges().length, 1);
});

test("a crash before or after the send still means one nudge", async () => {
  for (const sentBeforeCrash of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
    const file = join(dir, "r.db");
    const s = setup({ file });
    await s.reminders.setDm(robin, true);
    s.reminders.set(robin, KEY, when);
    s.time.now = NINE;
    await s.reminders.tick();
    s.reminders.close();
    // Put the row back to how a crash mid-send would leave it.
    const db = new DatabaseSync(file);
    db.exec("UPDATE deliveries SET status = 'sending'");
    db.close();
    if (!sentBeforeCrash) s.senders.clear();
    const next = setup({ file, senders: s.senders });
    next.time.now = NINE + 1000;
    await next.reminders.start();
    await next.reminders.tick();
    assert.equal(next.nudges().length, 1);
    assert.deepEqual(next.status(), ["sent"]);
    next.reminders.close();
    rmSync(dir, { recursive: true });
  }
});

test("no reply after sending: check, and never send twice", async () => {
  for (const [find, expected] of [[async () => true, "sent"], [async () => { throw new Error(); }, "unsure"]]) {
    let sends = 0;
    const senders = {
      outbox: () => [],
      dm: {
        canSend: async () => true,
        send: async () => { sends++; throw Object.assign(new Error(), { unclear: true }); },
        find,
      },
    };
    const s = setup({ senders });
    await s.reminders.setDm(robin, true);
    s.reminders.set(robin, KEY, when);
    s.time.now = NINE;
    for (let i = 0; i < 3; i++) await s.reminders.tick();
    assert.equal(sends, 1);
    assert.deepEqual(s.status(), [expected]);
  }
});

test("a clear failure is retried, then gives up", async () => {
  let sends = 0;
  const senders = {
    outbox: () => [],
    dm: { canSend: async () => true, find: async () => false,
      send: async () => { sends++; throw Object.assign(new Error(), { code: "Busy" }); } },
  };
  const s = setup({ senders });
  await s.reminders.setDm(robin, true);
  s.reminders.set(robin, KEY, when);
  s.time.now = NINE;
  await s.reminders.tick();
  await s.reminders.tick();
  assert.equal(sends, 1);
  for (let i = 0; i < 10; i++) { s.time.now += 86400_000; await s.reminders.tick(); }
  assert.equal(sends, 5);
  assert.deepEqual(s.status(), ["failed"]);
});

test("someone who doesn't accept DMs is told, and a later refusal is final", async () => {
  const s = setup();
  await assert.rejects(s.reminders.setDm(sam, true), /chat settings/);
  await s.reminders.setDm(robin, true);
  s.reminders.set(robin, KEY, when);
  s.senders.dm.send = async () => { throw Object.assign(new Error(), { code: "MessagesDisabled", final: true }); };
  s.time.now = NINE;
  await s.reminders.tick();
  assert.deepEqual(s.status(), ["failed"]);
});

test("changing the date moves the nudge; deleting or turning it off stops it", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  s.reminders.set(robin, KEY, when);
  s.reminders.set(robin, KEY, { ...when, opensOn: "2028-06-30" });
  s.time.now = NINE;
  await s.reminders.tick();
  assert.equal(s.nudges().length, 0);
  s.reminders.remove(robin, KEY);
  s.time.now = Date.parse("2029-01-01T00:00:00Z");
  await s.reminders.tick();
  assert.equal(s.nudges().length, 0);
});

test("the send time is worked out again if time zone rules changed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
  const file = join(dir, "r.db");
  const s = setup({ file });
  await s.reminders.setDm(robin, true);
  s.reminders.set(robin, KEY, when);
  const db = new DatabaseSync(file);
  // As if saved under old rules, an hour early.
  db.exec(`UPDATE reminders SET send_at = ${NINE - 3600_000}`);
  s.time.now = NINE - 3600_000;
  await s.reminders.tick();
  assert.equal(s.nudges().length, 0);
  // And an hour late.
  db.exec(`UPDATE reminders SET send_at = ${NINE + 3600_000}`);
  db.close();
  s.time.now = NINE;
  await s.reminders.tick();
  assert.equal(s.nudges().length, 1);
  s.reminders.close();
  rmSync(dir, { recursive: true });
});

test("one letter's nudge can be turned off and on, but never sent twice", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  const other = KEY.replace("a", "b");
  s.reminders.set(robin, KEY, when);
  s.reminders.set(robin, other, when);
  s.reminders.turn(robin, KEY, { ...when, on: false });
  s.reminders.set(robin, KEY, when); // The app's usual check must not undo it.
  s.reminders.turn(robin, other, { ...when, on: false });
  s.reminders.turn(robin, other, { ...when, on: true });
  s.time.now = NINE;
  await s.reminders.tick();
  assert.deepEqual(s.nudges().map((m) => m.key), [`${robin}/${other}/dm`]);
  s.reminders.turn(robin, other, { ...when, on: true });
  await s.reminders.tick();
  assert.equal(s.nudges().length, 1);
});

test("people only see and change their own reminders", async () => {
  const s = setup();
  s.reminders.set(robin, KEY, when);
  assert.equal(s.reminders.list(sam).length, 0);
  s.reminders.remove(sam, KEY);
  assert.equal(s.reminders.list(robin).length, 1);
  assert.throws(() => s.reminders.set(robin, "Dear me, a secret", when), /letter key/);
});
