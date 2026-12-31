import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { PEOPLE } from "../src/people.js";
import { createReminders, TEST_DELAY } from "../src/reminders.js";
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
  await s.reminders.setDm(robin, true);
  s.reminders.set(robin, KEY, when);
  assert.equal(s.reminders.list(sam).length, 0);
  s.reminders.remove(sam, KEY);
  assert.equal(s.reminders.list(robin).length, 1);
  assert.throws(() => s.reminders.set(robin, "Dear me, a secret", when), /letter key/);
});

test("turning delivery off stops everything queued; turning it on doesn't catch up", async () => {
  const s = setup();
  const [arrived, retrying, future] = ["a", "b", "c"].map((c) => KEY.slice(0, -1) + c);
  await s.reminders.setDm(robin, true);
  await confirmEmail(s, robin, "robin@example.com");
  s.reminders.set(robin, arrived, when);
  s.reminders.set(robin, future, { ...when, opensOn: "2028-06-30" });
  s.reminders.set(robin, retrying, { ...when, opensOn: "2027-06-01" });
  const { send } = s.senders.dm;
  s.senders.dm.send = async () => { throw Object.assign(new Error(), { code: "Busy" }); };
  s.time.now = Date.parse("2027-06-01T16:00:00Z");
  await s.reminders.tick(); // The DM is now queued to try again.
  s.senders.dm.send = send;
  const before = s.nudges().length;
  assert.equal(s.reminders.setDelivery(robin, false).dm, true, "keeps the person's choices");
  assert.equal(s.reminders.totals().waiting, 0);
  s.reminders.set(robin, future, { ...when, opensOn: "2028-06-30" });
  assert.ok(!s.reminders.list(robin).some((r) => !r.done), "nothing new is stored while off");
  await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), /back on/);
  s.time.now = NINE + 1;
  await s.reminders.tick();
  s.reminders.setDelivery(robin, true);
  s.reminders.set(robin, arrived, when);
  s.reminders.set(robin, future, { ...when, opensOn: "2028-06-30" });
  await s.reminders.tick();
  assert.equal(s.nudges().length, before);
  s.time.now = Date.parse("2028-06-30T16:00:00Z");
  await s.reminders.tick();
  assert.equal(s.nudges().length, before + 2);
});

test("delivery turned off between queueing and sending is respected", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.reminders.setDm(PEOPLE[3].did, true);
  s.reminders.set(robin, KEY, when);
  s.reminders.set(PEOPLE[3].did, KEY, when);
  const { send } = s.senders.dm;
  let sent = 0;
  s.senders.dm.send = async (m) => {
    sent++;
    s.reminders.setDelivery(robin, false);
    s.reminders.setDelivery(PEOPLE[3].did, false);
    return send(m);
  };
  s.time.now = NINE;
  await s.reminders.tick();
  assert.equal(sent, 1);
});

test("with no way to reach someone, their dates aren't kept", async () => {
  const s = setup();
  s.reminders.set(robin, KEY, when);
  assert.equal(s.reminders.list(robin).length, 0);
  await s.reminders.setDm(robin, true);
  s.reminders.set(robin, KEY, when);
  assert.equal(s.reminders.list(robin).length, 1);
  await s.reminders.setDm(robin, false);
  assert.equal(s.reminders.list(robin).length, 0);
});

test("deleting someone's data removes every trace but the totals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
  const file = join(dir, "r.db");
  const s = setup({ file });
  await s.reminders.setDm(robin, true);
  await confirmEmail(s, robin, "robin@example.com");
  s.reminders.countSealed("browser");
  s.reminders.set(robin, KEY, when);
  s.time.now = NINE;
  await s.reminders.tick();
  s.reminders.forget(robin);
  assert.deepEqual(s.reminders.settings(robin), { chosen: false, delivery: true, dm: false, email: null, emailConfirmed: false });
  const { people, sealed_browser, sent_dm, sent_email } = s.reminders.totals();
  assert.deepEqual([people, sealed_browser, sent_dm, sent_email], [0, 1, 1, 1]);
  s.reminders.close();
  const saved = readFileSync(file, "latin1");
  for (const trace of [robin, "robin@example.com", KEY]) assert.ok(!saved.includes(trace), trace);
  rmSync(dir, { recursive: true });
});

test("totals count by place and week, and say nothing about anyone", async () => {
  const s = setup();
  s.reminders.countSealed("browser");
  s.reminders.countSealed("browser");
  s.reminders.countSealed("agent");
  assert.throws(() => s.reminders.countSealed("elsewhere"));
  await s.reminders.setDm(robin, true);
  s.reminders.set(robin, KEY, when);
  s.time.now = NINE;
  await s.reminders.tick();
  const totals = s.reminders.totals();
  assert.equal(totals.sealed_browser, 2);
  assert.equal(totals.sealed_agent, 1);
  assert.deepEqual(totals.weeks, [
    { week: "2027-06-28", sent_dm: 1 },
    { week: "2026-12-28", sealed_agent: 1, sealed_browser: 2 },
  ]);
  const text = JSON.stringify(totals);
  assert.ok(!text.includes("did:") && !text.includes(KEY));
});

test("a test letter goes out in 5 minutes, once, labelled, and isn't counted", async () => {
  const s = setup();
  assert.throws(() => s.reminders.addTest(robin, KEY, "America/Los_Angeles"), /Turn on delivery/);
  await s.reminders.setDm(robin, true);
  s.reminders.addTest(robin, KEY, "America/Los_Angeles");
  s.time.now += TEST_DELAY - 1;
  await s.reminders.tick();
  assert.equal(s.nudges().length, 0);
  s.time.now += 1;
  await s.reminders.tick();
  await s.reminders.tick();
  assert.equal(s.nudges().length, 1);
  assert.match(s.nudges()[0].text, /^\[Test\] Told you/);
  s.reminders.read(robin, KEY);
  assert.deepEqual(s.reminders.tests(robin)[0].deliveries.map((d) => d.status), ["sent"]);
  const totals = s.reminders.totals();
  assert.deepEqual([totals.sent_dm, totals.waiting, totals.weeks.length], [0, 0, 0]);
  s.reminders.remove(robin, KEY);
  assert.equal(s.reminders.tests(robin).length, 0);
});

test("a database from before these features still opens", async () => {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
  const file = join(dir, "r.db");
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE people (did TEXT PRIMARY KEY, dm INTEGER NOT NULL DEFAULT 0, email TEXT,
      confirmed INTEGER NOT NULL DEFAULT 0, token TEXT, token_ends INTEGER) STRICT;
    CREATE TABLE reminders (did TEXT NOT NULL, letter TEXT NOT NULL, opens_on TEXT NOT NULL,
      time_zone TEXT NOT NULL, send_at INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (did, letter)) STRICT;
    CREATE TABLE deliveries (did TEXT NOT NULL, letter TEXT NOT NULL, channel TEXT NOT NULL,
      status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL, reason TEXT,
      PRIMARY KEY (did, letter, channel)) STRICT;
    INSERT INTO people (did, dm) VALUES ('${robin}', 1);
    INSERT INTO reminders VALUES ('${robin}', '${KEY}', '2027-06-30', 'America/Los_Angeles', ${NINE}, 0);`);
  db.close();
  const s = setup({ file });
  assert.equal(s.reminders.settings(robin).delivery, true);
  s.time.now = NINE;
  await s.reminders.tick();
  assert.equal(s.nudges().length, 1);
  s.reminders.close();
  rmSync(dir, { recursive: true });
});
