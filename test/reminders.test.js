import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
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
  const reminders = createReminders({ startOn: true, ledger: openLocalLedger({ now, file: file && `${file}.ledger` }).ledger, db: openDatabase(file), now, senders, appUrl: "http://localhost:1" });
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
  await s.reminders.set(robin, KEY, when);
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
    await s.reminders.set(robin, KEY, when);
    s.time.now = NINE;
    await s.reminders.tick();
    assert.deepEqual(s.nudges().map((m) => m.channel).sort(), [dm && "dm", email && "email"].filter(Boolean));
  }
});

test("email needs confirming, links work once and expire, removal deletes it", async () => {
  const s = setup();
  await s.reminders.setEmail(robin, "robin@example.com");
  const token = s.senders.outbox()[0].text.split("/#/confirm/")[1];
  await s.reminders.set(robin, KEY, when);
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
  assert.equal((await s.reminders.removeEmail(robin)).email, null);
  await assert.rejects(s.reminders.setEmail(robin, "a@b.c\nBcc: x@y.z"), /email address/);
});

test("after downtime, a late nudge goes out once", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, KEY, when);
  s.time.now = NINE + 40 * 86400_000;
  await s.reminders.tick();
  await s.reminders.tick();
  assert.equal(s.nudges().length, 1);
});

test("a crash during a send never means two nudges", async () => {
  for (const sentBeforeCrash of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
    const file = join(dir, "r.db");
    const s = setup({ file });
    await s.reminders.setDm(robin, true);
    await s.reminders.set(robin, KEY, when);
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
    for (let i = 0; i < 3; i++) { await next.reminders.tick(); next.time.now += 3600_000; }
    // Nobody can tell if the second one left, so it isn't sent again.
    assert.equal(next.nudges().length, sentBeforeCrash ? 1 : 0);
    assert.deepEqual(next.status(), [sentBeforeCrash ? "sent" : "unsure"]);
    next.reminders.close();
    rmSync(dir, { recursive: true });
  }
});

test("no reply after sending: check, and never send twice", async () => {
  for (const [find, expected, looks] of [
    [async () => true, "sent", 1],
    [async () => { throw new Error(); }, "unsure", 3],
    [async () => false, "unsure", 3],
  ]) {
    let sends = 0;
    let looked = 0;
    const senders = {
      outbox: () => [],
      dm: {
        canSend: async () => true,
        send: async () => { sends++; throw Object.assign(new Error(), { unclear: true }); },
        find: () => { looked++; return find(); },
      },
    };
    const s = setup({ senders });
    await s.reminders.setDm(robin, true);
    await s.reminders.set(robin, KEY, when);
    s.time.now = NINE;
    for (let i = 0; i < 3; i++) await s.reminders.tick();
    assert.equal(looked, 1);
    for (const minutes of [10, 60, 60 * 24 * 40]) { s.time.now += minutes * 60_000; await s.reminders.tick(); }
    assert.equal(sends, 1);
    assert.equal(looked, looks);
    assert.deepEqual(s.status(), [expected]);
  }
});

test("an error that doesn't say it was refused never leads to a second send", async () => {
  // The service takes the message, and then something ordinary goes wrong.
  for (const problem of [new Error("oops"), new TypeError("x is undefined"), { code: "Busy" }, undefined, null, "text", false, 0, "", NaN]) {
    for (const found of [true, false]) {
      let taken = 0;
      const s = setup({ senders: { outbox: () => [], dm: {
        canSend: async () => true, find: async () => found,
        send: async () => { taken++; throw problem; },
      } } });
      await s.reminders.setDm(robin, true);
      await s.reminders.set(robin, KEY, when);
      s.time.now = NINE;
      for (let i = 0; i < 6; i++) { await s.reminders.tick(); s.time.now += 3600_000; }
      assert.equal(taken, 1);
      assert.deepEqual(s.status(), [found ? "sent" : "unsure"]);
    }
  }
});

test("a pretend message that can't be printed still counts as sent", async () => {
  const time = { now: NINE };
  const senders = createFakeSenders({ people: PEOPLE, now: () => time.now, print: () => { throw new Error("no screen"); } });
  const s = setup({ senders });
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, KEY, when);
  s.time.now = NINE;
  for (let i = 0; i < 4; i++) { await s.reminders.tick(); s.time.now += 3600_000; }
  assert.equal(s.nudges().length, 1);
  assert.deepEqual(s.status(), ["sent"]);
});

test("looks are due 10 and 70 minutes after the first, even if one is late", async () => {
  for (const [late, due] of [[0, 70], [30, 70], [60, 70], [500, 70]]) {
    let looked = 0;
    const s = setup({ senders: { outbox: () => [], dm: {
      canSend: async () => true, find: async () => { looked++; return false; },
      send: async () => { throw new Error(); },
    } } });
    await s.reminders.setDm(robin, true);
    await s.reminders.set(robin, KEY, when);
    s.time.now = NINE;
    await s.reminders.tick();
    assert.equal(s.reminders.nextDue(), NINE + 10 * 60_000);
    s.time.now = NINE + (10 + late) * 60_000;
    await s.reminders.tick();
    // One look in each run, and the next one keeps its own time.
    assert.equal(looked, 2);
    assert.equal(s.reminders.nextDue(), NINE + due * 60_000);
    s.time.now = Math.max(s.time.now, NINE + due * 60_000);
    await s.reminders.tick();
    assert.equal(looked, 3);
    assert.deepEqual(s.status(), ["unsure"]);
    assert.equal(s.reminders.nextDue(), null);
  }
});

test("a clear failure is retried, then gives up", async () => {
  let sends = 0;
  const senders = {
    outbox: () => [],
    dm: { canSend: async () => true, find: async () => false,
      send: async () => { sends++; throw Object.assign(new Error(), { code: "Busy", refused: true }); } },
  };
  const s = setup({ senders });
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, KEY, when);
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
  await assert.rejects(s.reminders.setDm(sam, true), /Follow @talksoon\.at or allow messages from everyone/);
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, KEY, when);
  s.senders.dm.send = async () => { throw Object.assign(new Error(), { code: "MessagesDisabled", final: true }); };
  s.time.now = NINE;
  await s.reminders.tick();
  assert.deepEqual(s.status(), ["failed"]);
});

test("changing the date moves the nudge; deleting or turning it off stops it", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, KEY, when);
  await s.reminders.set(robin, KEY, { ...when, opensOn: "2028-06-30" });
  s.time.now = NINE;
  await s.reminders.tick();
  assert.equal(s.nudges().length, 0);
  await s.reminders.remove(robin, KEY);
  s.time.now = Date.parse("2029-01-01T00:00:00Z");
  await s.reminders.tick();
  assert.equal(s.nudges().length, 0);
});

test("the send time is worked out again if time zone rules changed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
  const file = join(dir, "r.db");
  const s = setup({ file });
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, KEY, when);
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

test("a daily run corrects when to wake, if time zone rules made a reminder earlier or later", async () => {
  for (const wrong of [3600_000, -3600_000]) {
    const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
    const file = join(dir, "r.db");
    const s = setup({ file });
    await s.reminders.setDm(robin, true);
    await s.reminders.set(robin, KEY, when);
    const db = new DatabaseSync(file);
    db.exec(`UPDATE reminders SET send_at = ${NINE + wrong}`);
    db.close();
    assert.equal(s.reminders.nextDue(), NINE + wrong);
    s.time.now = NINE - 30 * 3600_000;
    await s.reminders.tick();
    assert.equal(s.nudges().length, 0);
    assert.equal(s.reminders.nextDue(), NINE);
    s.time.now = NINE;
    await s.reminders.tick();
    assert.equal(s.nudges().length, 1);
    s.reminders.close();
    rmSync(dir, { recursive: true });
  }
});

test("one letter's nudge can be turned off and on, but never sent twice", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  const other = KEY.replace("a", "b");
  await s.reminders.set(robin, KEY, when);
  await s.reminders.set(robin, other, when);
  await s.reminders.turn(robin, KEY, { ...when, on: false });
  await s.reminders.set(robin, KEY, when); // The app's usual check must not undo it.
  await s.reminders.turn(robin, other, { ...when, on: false });
  await s.reminders.turn(robin, other, { ...when, on: true });
  s.time.now = NINE;
  await s.reminders.tick();
  assert.deepEqual(s.nudges().map((m) => m.key), [`${robin}/${other}/dm`]);
  await s.reminders.turn(robin, other, { ...when, on: true });
  await s.reminders.tick();
  assert.equal(s.nudges().length, 1);
});

test("a letter whose date can't be read loses its waiting reminder, and gets it back once fixed", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, KEY, when);
  // Someone else's, or a date that changed since the app looked: left alone.
  await s.reminders.removeWaiting(sam, KEY, when);
  await s.reminders.removeWaiting(robin, KEY, { ...when, opensOn: "2027-06-29" });
  assert.equal(s.reminders.list(robin).length, 1);
  await assert.rejects(s.reminders.removeWaiting(robin, KEY, { opensOn: null, timeZone: null }), /isn't valid/);
  await s.reminders.removeWaiting(robin, KEY, when);
  await s.reminders.removeWaiting(robin, KEY, when);
  assert.deepEqual(s.reminders.list(robin), []);
  s.time.now = NINE;
  await s.reminders.tick();
  assert.equal(s.nudges().length, 0);
  assert.equal(s.reminders.settings(robin).dm, true);
  await s.reminders.set(robin, KEY, { ...when, opensOn: "2027-07-01" });
  s.time.now += 24 * 60 * 60_000;
  await s.reminders.tick();
  await s.reminders.tick();
  assert.equal(s.nudges().length, 1);
});

test("a reminder that was turned off, sent, due or a test stays when its letter's date can't be read", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  const [off, sent, test] = ["b", "c", "d"].map((c) => KEY.slice(0, -1) + c);
  await s.reminders.set(robin, off, when);
  await s.reminders.turn(robin, off, { ...when, on: false });
  await s.reminders.set(robin, sent, when);
  await s.reminders.addTest(robin, test, when.timeZone);
  const waiting = s.reminders.list(robin).find((r) => r.letter === test);
  await s.reminders.removeWaiting(robin, test, waiting);
  assert.ok(s.reminders.tests(robin).length);
  s.time.now = NINE;
  await s.reminders.tick();
  const before = s.reminders.list(robin);
  // The app looked just before it was sent.
  for (const key of [off, sent, test]) await s.reminders.removeWaiting(robin, key, when);
  assert.deepEqual(s.reminders.list(robin), before);
  const nudges = s.nudges().length;
  assert.equal(nudges, 2);
  for (const key of [off, sent]) await s.reminders.set(robin, key, { ...when, opensOn: "2027-07-01" });
  s.time.now += 24 * 60 * 60_000;
  await s.reminders.tick();
  assert.equal(s.nudges().length, nudges);
});

test("people only see and change their own reminders", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, KEY, when);
  assert.equal(s.reminders.list(sam).length, 0);
  await s.reminders.remove(sam, KEY);
  assert.equal(s.reminders.list(robin).length, 1);
  await assert.rejects(s.reminders.set(robin, "Dear me, a secret", when), /letter key/);
});

test("turning delivery off stops everything queued; turning it on doesn't catch up", async () => {
  const s = setup();
  const [arrived, retrying, future] = ["a", "b", "c"].map((c) => KEY.slice(0, -1) + c);
  await s.reminders.setDm(robin, true);
  await confirmEmail(s, robin, "robin@example.com");
  await s.reminders.set(robin, arrived, when);
  await s.reminders.set(robin, future, { ...when, opensOn: "2028-06-30" });
  await s.reminders.set(robin, retrying, { ...when, opensOn: "2027-06-01" });
  const { send } = s.senders.dm;
  s.senders.dm.send = async () => { throw Object.assign(new Error(), { code: "Busy", refused: true }); };
  s.time.now = Date.parse("2027-06-01T16:00:00Z");
  await s.reminders.tick(); // The DM is now queued to try again.
  s.senders.dm.send = send;
  const before = s.nudges().length;
  assert.equal((await s.reminders.setDelivery(robin, false)).dm, true, "keeps the person's choices");
  assert.equal(s.reminders.totals().waiting, 0);
  await s.reminders.set(robin, future, { ...when, opensOn: "2028-06-30" });
  assert.ok(!s.reminders.list(robin).some((r) => !r.done), "nothing new is stored while off");
  await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), /back on/);
  s.time.now = NINE + 1;
  await s.reminders.tick();
  await s.reminders.setDelivery(robin, true);
  await s.reminders.set(robin, arrived, when);
  await s.reminders.set(robin, future, { ...when, opensOn: "2028-06-30" });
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
  await s.reminders.set(robin, KEY, when);
  await s.reminders.set(PEOPLE[3].did, KEY, when);
  const { send } = s.senders.dm;
  let sent = 0;
  s.senders.dm.send = async (m) => {
    sent++;
    await s.reminders.setDelivery(robin, false);
    await s.reminders.setDelivery(PEOPLE[3].did, false);
    return send(m);
  };
  s.time.now = NINE;
  await s.reminders.tick();
  assert.equal(sent, 1);
});

test("with no way to reach someone, their dates aren't kept", async () => {
  const s = setup();
  await s.reminders.set(robin, KEY, when);
  assert.equal(s.reminders.list(robin).length, 0);
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, KEY, when);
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
  await s.reminders.set(robin, KEY, when);
  s.time.now = NINE;
  await s.reminders.tick();
  await s.reminders.forget(robin);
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
  await s.reminders.set(robin, KEY, when);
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
  await assert.rejects(s.reminders.addTest(robin, KEY, "America/Los_Angeles"), /Turn on delivery/);
  await s.reminders.setDm(robin, true);
  await s.reminders.addTest(robin, KEY, "America/Los_Angeles");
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
  await s.reminders.remove(robin, KEY);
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
  // It has no versions for the ledger to check, so nothing goes out, and the
  // daily job turns off what was on.
  s.time.now = NINE;
  await s.reminders.tick();
  await s.reminders.settleChanges();
  assert.deepEqual([s.nudges().length, s.reminders.settings(robin).dm], [0, false]);
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, "3kabcdefghij3", { ...when, opensOn: "2027-07-01" });
  s.time.now += 25 * 3600_000;
  await s.reminders.tick();
  assert.equal(s.nudges().length, 1);
  s.reminders.close();
  rmSync(dir, { recursive: true });
});

// A promise the test finishes when it's ready to.
const held = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => ([resolve, reject] = [yes, no]));
  return { promise, resolve, reject };
};
const busy = () => Object.assign(new Error(), { code: "Busy", refused: true });

test("a log that breaks doesn't cause a second message", async () => {
  const time = { now: NINE - 1000 };
  const senders = createFakeSenders({ people: PEOPLE, now: () => time.now });
  const reminders = createReminders({ startOn: true, ledger: openLocalLedger({ now: () => time.now }).ledger,
    db: openDatabase(), now: () => time.now, senders, appUrl: "http://localhost:1",
    log: () => { throw new Error("disk full"); },
  });
  await reminders.setDm(robin, true);
  await reminders.set(robin, KEY, when);
  for (let i = 0; i < 3; i++) { time.now += 61_000; await reminders.tick(); }
  assert.equal(senders.outbox().length, 1);
  assert.equal(reminders.list(robin)[0].deliveries[0].status, "sent");
});

test("if the result can't be saved, it asks the service instead of sending again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
  const file = join(dir, "r.db");
  const s = setup({ file });
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, KEY, when);
  const db = new DatabaseSync(file);
  db.exec(`CREATE TRIGGER broken BEFORE UPDATE ON deliveries WHEN NEW.status = 'sent'
    BEGIN SELECT RAISE(ABORT, 'broken'); END`);
  s.time.now = NINE;
  await assert.rejects(s.reminders.tick(), /broken/);
  db.exec("DROP TRIGGER broken");
  db.close();
  s.time.now += 61_000;
  await s.reminders.tick();
  assert.equal(s.nudges().length, 1);
  assert.deepEqual(s.status(), ["sent"]);
  assert.equal(s.reminders.totals().sent_dm, 1);
  s.reminders.close();
  rmSync(dir, { recursive: true });
});

test("turned off then on during a send that fails: it isn't tried again", async () => {
  for (const flip of [
    (r) => Promise.all([r.setDelivery(robin, false), r.setDelivery(robin, true)]),
    async (r) => { await r.setDm(robin, false); await r.setDm(robin, true); },
  ])
    for (const [problem, find, expected] of [
      [busy(), async () => false, "off"],
      // No clear answer, and then it can't be found.
      [Object.assign(new Error(), { unclear: true }), async () => false, "unsure"],
    ])
      for (const isTest of [false, true]) {
        const sending = held();
        const started = held();
        let sends = 0;
        const s = setup({ senders: { outbox: () => [], dm: {
          canSend: async () => true, find,
          send: () => { sends++; started.resolve(); return sending.promise; },
        } } });
        await s.reminders.setDm(robin, true);
        if (isTest) await s.reminders.addTest(robin, KEY, when.timeZone);
        else await s.reminders.set(robin, KEY, when);
        s.time.now = NINE;
        const run = s.reminders.tick();
        await started.promise;
        await flip(s.reminders);
        sending.reject(problem);
        await run;
        for (let i = 0; i < 3; i++) { s.time.now += 3600_000; await s.reminders.tick(); }
        assert.equal(sends, 1);
        assert.deepEqual(s.status(), [expected]);
      }
});

test("turned off during a send that works: it's still recorded as sent", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, KEY, when);
  const { send } = s.senders.dm;
  s.senders.dm.send = async (m) => { await send(m); await s.reminders.setDelivery(robin, false); };
  s.time.now = NINE;
  await s.reminders.tick();
  assert.deepEqual(s.status(), ["sent"]);
});

test("a change while the sender is getting ready stops the message", async () => {
  for (const [change, expected] of [
    [(r) => r.setDelivery(robin, false), ["off"]],
    [(r) => Promise.all([r.setDelivery(robin, false), r.setDelivery(robin, true)]), ["off"]],
    [async (r) => { await r.setDm(robin, false); await r.setDm(robin, true); }, ["off"]],
    [(r) => r.remove(robin, KEY), undefined],
    [(r) => r.read(robin, KEY), undefined],
    [(r) => r.forget(robin), undefined],
  ]) {
    const s = setup();
    await s.reminders.setDm(robin, true);
    await s.reminders.set(robin, KEY, when);
    const { send } = s.senders.dm;
    s.senders.dm.send = async (m) => { await change(s.reminders); return send(m); };
    s.time.now = NINE;
    await s.reminders.tick();
    assert.equal(s.nudges().length, 0);
    assert.deepEqual(s.status(), expected);
  }
});

test("a letter deleted and added again during a send waits for that send, and isn't sent twice", async () => {
  for (const late of ["sent", "failed"]) {
    const answer = held();
    const started = held();
    let sends = 0;
    const s = setup({ senders: { outbox: () => [], dm: {
      canSend: async () => true, find: async () => false,
      async send({ askLedger }) { await askLedger(); sends++; started.resolve(); return answer.promise; },
    } } });
    await s.reminders.setDm(robin, true);
    await s.reminders.set(robin, KEY, when);
    s.time.now = NINE;
    const run = s.reminders.tick();
    await started.promise;
    await s.reminders.remove(robin, KEY);
    await s.reminders.set(robin, KEY, when);
    if (late === "sent") answer.resolve();
    else answer.reject(Object.assign(new Error(), { final: true }));
    await run;
    for (let i = 0; i < 3; i++) { s.time.now += 3600_000; await s.reminders.tick(); }
    assert.equal(sends, 1);
    assert.equal(s.reminders.nextDue(), null);
  }
});

test("a late answer can't change a newer attempt", async () => {
  // Two copies of the app share a file, as if the first one hung and was replaced.
  for (const late of ["sent", "failed"]) {
    const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
    const file = join(dir, "r.db");
    const answer = held();
    const started = held();
    const old = setup({ file, senders: { outbox: () => [], dm: {
      canSend: async () => true, find: async () => false,
      send: () => { started.resolve(); return answer.promise; },
    } } });
    await old.reminders.setDm(robin, true);
    await old.reminders.set(robin, KEY, when);
    old.time.now = NINE;
    const run = old.reminders.tick();
    await started.promise;

    // Meanwhile the same letter has a new attempt.
    const db = new DatabaseSync(file);
    db.exec("UPDATE deliveries SET attempt = 'newer'");
    db.close();
    const next = setup({ file, senders: { outbox: () => [], dm: {} } });
    if (late === "sent") answer.resolve();
    else answer.reject(Object.assign(new Error(), { final: true }));
    await run;
    assert.deepEqual(next.status(), ["sending"]);
    assert.equal(next.reminders.totals().sent_dm + next.reminders.totals().failed, 0);
    old.reminders.close();
    next.reminders.close();
    rmSync(dir, { recursive: true });
  }
});

test("waking only when something is due does everything on time", async () => {
  const s = setup();
  assert.equal(s.reminders.nextDue(), null);
  await s.reminders.setEmail(robin, "robin@example.com");
  assert.equal(s.reminders.nextDue(), s.time.now + 24 * 3600_000);
  await confirmEmail(s, robin, "robin@example.com");
  assert.equal(s.reminders.nextDue(), null);
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, KEY, when);
  assert.equal(s.reminders.nextDue(), NINE);

  let tries = 0;
  const { send } = s.senders.dm;
  s.senders.dm.send = async (m) => { if (++tries < 3) throw busy(); return send(m); };
  s.senders.email.send = async () => { throw Object.assign(new Error(), { unclear: true }); };
  s.senders.email.find = async () => false;
  const woke = [];
  for (let at; (at = s.reminders.nextDue()) !== null; ) {
    assert.ok(woke.length < 20, "it never settles");
    s.time.now = Math.max(s.time.now, at);
    woke.push((s.time.now - NINE) / 60_000);
    await s.reminders.tick();
  }
  // The DM's retries after 1 and 10 minutes, and the email's checks after 10 and 60.
  assert.deepEqual(woke, [0, 1, 10, 11, 70]);
  assert.deepEqual(s.status(), ["sent", "unsure"]);
});

test("a lot at once is spread over several runs", async () => {
  const s = setup();
  // Few enough each that nobody reaches the daily limit.
  const keys = [..."abcdefghijklmnopqrstuvwxyz234567"].flatMap((c) => [`3kabcdefghi2${c}`, `3kabcdefghi3${c}`, `3kabcdefghi4${c}`]);
  for (const [i, key] of keys.entries()) {
    const did = `did:example:p${i % 8}`;
    if (i < 8) await confirmEmail(s, did, `p${i}@example.com`);
    await s.reminders.set(did, key, when);
  }
  s.time.now = NINE;
  let runs = 0;
  let before = 0;
  while (s.reminders.nextDue() !== null) {
    await s.reminders.tick();
    assert.ok(s.nudges().length - before <= 50);
    before = s.nudges().length;
    assert.ok(++runs < 10);
  }
  assert.ok(runs > 1);
  assert.equal(new Set(s.nudges().map((m) => m.key)).size, keys.length);
  assert.equal(s.nudges().length, keys.length);
});

test("a queued retry on one channel stays off after that channel comes back", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await confirmEmail(s, robin, "robin@example.com");
  await s.reminders.set(robin, KEY, when);
  const { send } = s.senders.dm;
  s.senders.dm.send = async () => { throw busy(); };
  s.time.now = NINE;
  await s.reminders.tick();
  s.senders.dm.send = send;
  await s.reminders.setDm(robin, false);
  await s.reminders.setDm(robin, true);
  s.time.now += 61_000;
  await s.reminders.tick();
  assert.deepEqual(s.status(), ["off", "sent"]);
});

test("deleting the account, or a newer off, beats a DM check still in progress", async () => {
  for (const [change, chosen] of [
    [(r) => r.forget(robin), false],
    [(r) => r.setDm(robin, false), true],
    [(r) => r.setDelivery(robin, false), true],
  ]) {
    const s = setup();
    const checking = held();
    s.senders.dm.canSend = () => checking.promise;
    const asked = s.reminders.setDm(robin, true);
    await change(s.reminders);
    checking.resolve(true);
    await assert.rejects(asked, /settings changed/);
    const now = s.reminders.settings(robin);
    assert.deepEqual([now.chosen, now.dm], [chosen, false]);
    // A fresh request afterwards works as usual.
    s.senders.dm.canSend = async () => true;
    assert.equal((await s.reminders.setDm(robin, true)).dm, true);
  }
});

test("the date goes once a letter is due, its reminder is off, or nothing is on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
  const file = join(dir, "r.db");
  const s = setup({ file });
  const saved = () => readFileSync(file, "latin1");
  const off = KEY.replace("a", "b");
  const waiting = KEY.replace("a", "c");
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, KEY, when);
  await s.reminders.set(robin, off, { ...when, opensOn: "2030-01-02" });
  await s.reminders.set(robin, waiting, { ...when, opensOn: "2031-03-04" });
  await s.reminders.turn(robin, off, { ...when, opensOn: "2030-01-02", on: false });
  s.time.now = NINE;
  await s.reminders.tick();
  assert.ok(!saved().includes("2027-06-30") && !saved().includes("2030-01-02"));
  assert.ok(saved().includes("2031-03-04"));
  await s.reminders.setDm(robin, false);
  assert.ok(!saved().includes("2031-03-04") && !saved().includes("America/"));
  assert.deepEqual(s.reminders.list(robin).map((r) => [r.letter, r.opensOn, r.done]), [[KEY, null, true], [off, null, true]]);

  // The mark still keeps a turned-off reminder off, and turning it on works.
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, off, { ...when, opensOn: "2030-01-02" });
  assert.ok(!saved().includes("2030-01-02"));
  await s.reminders.turn(robin, off, { ...when, opensOn: "2030-01-02", on: true });
  s.time.now = Date.parse("2030-01-02T17:00:00Z");
  await s.reminders.tick();
  assert.deepEqual(s.nudges().map((m) => m.key.split("/")[1]), [KEY, off]);
  s.reminders.close();
  rmSync(dir, { recursive: true });
});

test("an address nobody confirms isn't used as a reason to keep dates, and is deleted after a day", async () => {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
  const file = join(dir, "r.db");
  const s = setup({ file });
  await s.reminders.setEmail(robin, "typo@example.com");
  await s.reminders.set(robin, KEY, when);
  assert.equal(s.reminders.reachable(robin), false);
  assert.equal(s.reminders.list(robin).length, 0);
  s.time.now += 24 * 3600_000 - 1;
  await s.reminders.tick();
  assert.equal(s.reminders.settings(robin).email, "typo@example.com");
  s.time.now += 1;
  await s.reminders.tick();
  assert.equal(s.reminders.settings(robin).email, null);
  assert.ok(!readFileSync(file, "latin1").includes("typo@example.com"));
  // Confirmed addresses stay, and letters can be added from then on.
  await confirmEmail(s, robin, "robin@example.com");
  await s.reminders.set(robin, KEY, when);
  s.time.now += 48 * 3600_000;
  await s.reminders.tick();
  assert.equal(s.reminders.settings(robin).email, "robin@example.com");
  assert.equal(s.reminders.list(robin)[0].opensOn, when.opensOn);
  s.reminders.close();
  rmSync(dir, { recursive: true });
});

test("opening an older database clears dates it no longer needs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
  const file = join(dir, "r.db");
  const first = setup({ file });
  await first.reminders.setDm(robin, true);
  await first.reminders.set(robin, KEY, when);
  first.reminders.close();
  const db = new DatabaseSync(file);
  db.exec(`UPDATE reminders SET done = 1;
    INSERT INTO people (did, email, token, token_ends) VALUES ('${sam}', 'typo@example.com', 'x', 1);
    INSERT INTO reminders (did, letter, opens_on, time_zone, send_at, done, test) VALUES ('${sam}', '${KEY}', '2030-01-02', 'UTC', 1893574800000, 0, 0);`);
  db.close();
  const s = setup({ file });
  assert.deepEqual([s.reminders.list(robin)[0].opensOn, s.reminders.list(sam).length, s.reminders.settings(sam).email], [null, 0, null]);
  s.reminders.close();
  rmSync(dir, { recursive: true });
});

// A site with some or none of the ways to send. Opens the same database twice:
// first with everything, then as the site it is now.
function setupMissing(t, { keep = [], before }) {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
  t.after(() => rmSync(dir, { recursive: true }));
  return (async () => {
    const file = join(dir, "r.db");
    const first = setup({ file });
    await before?.(first);
    first.reminders.close();
    const all = createFakeSenders({ people: PEOPLE, now: () => first.time.now });
    const logged = [];
    const open = (channels) => createReminders({ startOn: true, ledger: openLocalLedger({ now: () => first.time.now, file: `${file}.ledger` }).ledger,
      db: openDatabase(file), now: () => first.time.now, appUrl: "http://localhost:1", log: (line) => logged.push(line),
      senders: Object.fromEntries(channels.map((channel) => [channel, all[channel]])),
    });
    const s = { file, time: first.time, all, open, logged, reminders: open(keep) };
    t.after(() => s.reminders.close());
    return s;
  })();
}
const everythingOn = async (s) => {
  await s.reminders.setDm(robin, true);
  await confirmEmail(s, robin, "robin@example.com");
  await s.reminders.setDelivery(robin, true);
  await s.reminders.set(robin, KEY, when);
};

test("with no way to send, everything on and a reminder due, nothing leaves and nothing is tried again", async (t) => {
  const s = await setupMissing(t, { before: everythingOn });
  assert.deepEqual(s.reminders.canSend, { dm: false, email: false });
  assert.equal(s.reminders.reachable(robin), false);
  s.time.now = NINE;
  for (let i = 0; i < 5; i++) {
    await s.reminders.tick();
    s.time.now += 1e9;
  }
  const [{ done, deliveries }] = s.reminders.list(robin);
  assert.deepEqual([done, deliveries, s.reminders.nextDue()], [true, [], null]);
  const { sent_dm, sent_email, failed, unsure } = s.reminders.totals();
  assert.deepEqual([sent_dm, sent_email, failed, unsure], [0, 0, 0, 0]);
  assert.deepEqual([s.all.outbox(), s.logged], [[], []]);

  // It isn't sent late if sending comes back.
  s.reminders.close();
  s.reminders = s.open(["dm", "email"]);
  await s.reminders.tick();
  assert.equal(s.all.outbox().length, 0);
});

test("a retry left from before ends, and one with no clear answer stays unsure", async (t) => {
  const s = await setupMissing(t, {
    async before(first) {
      await first.reminders.setDm(robin, true);
      await confirmEmail(first, robin, "robin@example.com");
      await first.reminders.set(robin, KEY, when);
      first.time.now = NINE;
      first.senders.dm.send = async () => { throw Object.assign(new Error(), { refused: true }); };
      first.senders.email.send = async () => { throw new Error("no answer"); };
      first.senders.email.find = async () => false;
      await first.reminders.tick();
      assert.deepEqual(first.status(), ["pending", "sending"]);
    },
  });
  for (let i = 0; i < 5; i++) {
    s.time.now += 1e9;
    await s.reminders.tick();
  }
  assert.deepEqual(s.reminders.list(robin)[0].deliveries.map((d) => d.status), ["off", "unsure"]);
  assert.deepEqual([s.all.outbox(), s.reminders.nextDue()], [[], null]);
});

test("with no way to send, turning on is refused, and turning off and deleting work", async (t) => {
  const s = await setupMissing(t, { before: everythingOn });
  const { reminders } = s;
  await assert.rejects(reminders.setDm(sam, true), { status: 409, message: /can't send Bluesky DMs yet/ });
  await assert.rejects(reminders.setEmail(sam, "sam@example.com"), { status: 409, message: /can't send emails yet/ });
  assert.throws(() => reminders.confirmEmail("x"), { status: 409 });
  assert.equal(reminders.settings(sam).chosen, false);

  // Choices from before are kept, and a changed date still counts.
  assert.deepEqual([reminders.settings(robin).dm, reminders.settings(robin).email], [true, "robin@example.com"]);
  await reminders.set(robin, KEY, { ...when, opensOn: "2028-01-01" });
  assert.equal(reminders.list(robin)[0].opensOn, "2028-01-01");
  assert.equal((await reminders.setDm(robin, false)).dm, false);
  assert.equal((await reminders.removeEmail(robin)).email, null);
  assert.deepEqual(reminders.list(robin), []);
  assert.equal((await reminders.setDelivery(robin, false)).delivery, false);
  await reminders.forget(robin);
  assert.equal(reminders.settings(robin).chosen, false);
});

test("with one way missing, the other still sends", async (t) => {
  const s = await setupMissing(t, { keep: ["email"], before: everythingOn });
  assert.equal(s.reminders.reachable(robin), true);
  await assert.rejects(s.reminders.setDm(sam, true), { status: 409 });
  s.time.now = NINE;
  await s.reminders.tick();
  assert.deepEqual(s.all.outbox().map((m) => m.channel), ["email"]);
});

test("a test letter on a site that can't send is only pretend, whatever is turned on", async (t) => {
  for (const before of [undefined, everythingOn, (s) => s.reminders.setDelivery(robin, false)]) {
    const s = await setupMissing(t, { before });
    await s.reminders.addTest(robin, "3kabcdefghij3", "UTC");
    // Neither a changed setting nor a restart stops it.
    await s.reminders.setDm(robin, false);
    s.reminders.close();
    s.reminders = s.open([]);
    s.time.now += TEST_DELAY;
    await s.reminders.tick();
    const [{ done, deliveries }] = s.reminders.tests(robin);
    assert.deepEqual([done, deliveries.map((d) => ({ ...d }))], [true, [{ channel: "pretend", status: "sent", reason: null }]]);
    assert.equal(s.all.outbox().length, 0);
    assert.deepEqual([s.reminders.totals().sent_dm, s.reminders.totals().sent_email], [0, 0]);
  }
});

test("a pretend reminder left over when sending is added goes nowhere", async (t) => {
  const s = await setupMissing(t, { before: (first) => first.reminders.setDm(robin, true) });
  s.reminders.close();
  const db = openDatabase(s.file);
  db.run(`INSERT INTO deliveries (did, letter, channel, status, next_try, test)
    VALUES (?, '3kabcdefghij3', 'pretend', 'pending', 0, 1)`, robin);
  db.close();
  s.reminders = s.open(["dm", "email"]);
  await s.reminders.tick();
  assert.equal(s.all.outbox().length, 0);
  assert.equal(s.reminders.nextDue(), null);
});

test("a site with any real way to send has no pretend one", async (t) => {
  for (const keep of [["dm"], ["email"], ["dm", "email"]]) {
    const s = await setupMissing(t, { keep });
    assert.equal(s.reminders.pretends, false);
    await assert.rejects(s.reminders.addTest(robin, "3kabcdefghij3", "UTC"), { status: 409 });
  }
  const s = await setupMissing(t, { keep: ["dm"], before: everythingOn });
  await s.reminders.addTest(robin, "3kabcdefghij3", "UTC");
  s.time.now += TEST_DELAY;
  await s.reminders.tick();
  assert.deepEqual(s.reminders.tests(robin)[0].deliveries.map((d) => d.channel), ["dm"]);
  assert.deepEqual(s.all.outbox().map((m) => m.channel), ["dm"]);
});
