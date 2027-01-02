import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { KEEP_OFF_FOR } from "../src/ledger-restore.js";
import { LEDGER_STEPS } from "../src/ledger-schema.js";
import { openDatabase } from "../src/node-database.js";
import { howToOpen, TABLES } from "../src/restore.js";
import { prepareSchema, STEPS } from "../src/schema.js";
import { ana, ben, cat, DAY, dee, eli, fay, HOUR, keyAt, MINUTE, setup, START } from "./restore-helpers.js";

// Practice runs of restoring the office, on this computer, with made-up people.
// Only Cloudflare's own recovery is a stand-in: see restore-helpers.js.
const on = (day) => ({ opensOn: day, timeZone: "UTC" });
const SOON = on("2027-02-20");
const LATER = on("2027-02-25");
const FAR = on("2027-05-15");
const KEY = Array.from({ length: 12 }, (_, n) => keyAt(START - DAY, n));
const noon = (day) => Date.parse(`${day}T12:00:00Z`);
const people = (s) => s.db().all("SELECT did FROM people ORDER BY did").map(({ did }) => did);
const everything = async (s, until) => {
  for (; s.now < until; s.now += 6 * HOUR) {
    await s.r().settleChanges();
    await s.r().tick();
  }
};
// Moves on past the day with sending off, and turns it on.
const sendAgain = async (s) => {
  s.now += DAY;
  await s.turnOn();
};
const ready = async (t, options) => {
  const s = setup(t, options);
  await s.start();
  await s.turnOn();
  return s;
};

// Someone for everything that can happen after the copy was made.
async function busy(s) {
  for (const did of [ana, ben, cat, dee, eli]) await s.r().setDm(did, true);
  await s.confirm(ben, "ben@example.com");
  await s.confirm(cat, "cat@example.com");
  for (const key of KEY.slice(0, 6)) await s.sync(ana, key, SOON);
  await s.sync(ana, KEY[6], FAR);
  for (const did of [ben, cat, dee, eli]) await s.sync(did, KEY[0], SOON);
  await s.sync(ana, KEY[3], SOON, "off");
  await s.sync(ana, KEY[7], on("2027-02-02"));
  s.addSession(ana, "a cookie");
  await s.r().addAgent(ana, "An agent");
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += 2 * HOUR;
  await s.sync(ana, KEY[1], SOON, "off");
  await s.sync(ana, KEY[2], LATER);
  await s.sync(ana, KEY[3], SOON, "on");
  await s.r().remove(ana, KEY[4]);
  await s.sync(ana, KEY[8], SOON); // The copy doesn't know this one.
  await s.sync(ana, KEY[9], SOON);
  await s.sync(ana, KEY[9], SOON, "off");
  await s.r().setDm(ben, false);
  await s.r().removeEmail(cat);
  await s.r().forget(dee);
  await s.r().setDelivery(eli, false);
  await s.r().setDm(fay, true);
  await s.sync(fay, KEY[0], SOON);
  s.now = noon("2027-02-03");
  await s.r().tick(); // The one that was due on February 2 goes out.
  assert.deepEqual(s.sent, [`dm ${ana}/${KEY[7]}/dm`]);
  return time;
}
// What has to be the same however often it stopped on the way.
const result = (s) => ({
  people: s.db().all("SELECT did, dm, email, confirmed, delivery FROM people ORDER BY did"),
  reminders: s.db().all("SELECT did, letter, opens_on, done FROM reminders ORDER BY did, letter"),
  deliveries: s.db().all("SELECT did, letter, channel, status FROM deliveries ORDER BY did, letter, channel"),
  choices: s.db().all("SELECT did, item, kind, value, noted FROM choices WHERE kind <> 'reread' ORDER BY did, item, kind"),
  versions: s.db().all("SELECT did, item, kind, restore, count FROM choices WHERE kind <> 'reread' ORDER BY did, item, kind"),
  emptied: Object.keys(TABLES).filter((name) => TABLES[name] === "empty" && !/joined|passkey/.test(name)).map((name) => s.db().all(`SELECT * FROM ${name}`)),
  office: s.db().get("SELECT restore FROM office"),
  entries: s.ledgerDb.all("SELECT person, item, kind, restore, count, value, confirmed IS NULL AS open, keep_until IS NULL AS short FROM entries ORDER BY person, item, kind"),
  sends: s.ledgerDb.all("SELECT person, item, channel, status, confirmed IS NULL AS open FROM sends ORDER BY person, item, channel"),
  state: s.ledgerDb.get("SELECT restore, restoring FROM state"),
});
const plain = (value) => JSON.parse(JSON.stringify(value));

test("a restore puts back everything people changed since", async (t) => {
  const s = await ready(t);
  const time = await busy(s);
  assert.equal(await s.restore(time), "normal");
  assert.deepEqual(people(s), [ana, ben, cat, eli]); // Dee's is deleted, and Fay's came later.
  assert.deepEqual({ ...s.reminder(ana, KEY[0]) }, { day: "2027-02-20", done: 0 });
  assert.deepEqual({ ...s.reminder(ana, KEY[1]) }, { day: "", done: 1 });
  assert.deepEqual({ ...s.reminder(ana, KEY[2]) }, { day: "2027-02-25", done: 0 });
  assert.deepEqual({ ...s.reminder(ana, KEY[3]) }, { day: "2027-02-20", done: 0 }); // On again.
  assert.equal(s.reminder(ana, KEY[4]), undefined);
  assert.deepEqual(s.statuses(ana, KEY[7]), ["dm sent"]);
  const row = (did) => ({ ...s.db().get("SELECT dm, email, delivery FROM people WHERE did = ?", did) });
  assert.deepEqual(row(ben), { dm: 0, email: "ben@example.com", delivery: 1 });
  assert.deepEqual(row(cat), { dm: 1, email: null, delivery: 1 });
  assert.equal(row(eli).delivery, 0);
  await sendAgain(s);
  await everything(s, noon("2027-06-01"));
  // Each goes once, and nothing that was turned off, deleted or already sent does.
  assert.deepEqual(s.sent.slice(1).sort(), [0, 2, 3, 5, 6].map((n) => `dm ${ana}/${KEY[n]}/dm`)
    .concat(`email ${ben}/${KEY[0]}/email`, `dm ${cat}/${KEY[0]}/dm`).sort());
  assert.equal(s.ledger.report().unconfirmed, 0);
});

test("it comes out the same wherever it stops", async (t) => {
  const run = async (lose) => {
    const s = await ready(t);
    const time = await busy(s);
    s.asked = [];
    let n = 0;
    s.lose = (name, when) => (when === "after" || name === "at" || name === "current" || name === "recovery") && lose(n++, name, when);
    assert.equal(await s.restore(time, "the-same-id"), "normal");
    s.lose = () => null;
    return { s, n };
  };
  const { s: whole, n: steps } = await run(() => false);
  const expected = plain(result(whole));
  assert.ok(steps > 30, `${steps} steps`);
  for (let at = 0; at < steps; at++) {
    let where;
    const { s } = await run((n, name, when) => n === at && ((where = `${when} ${name}`), true));
    assert.deepEqual(plain(result(s)), expected, `stopped ${at}, ${where}`);
  }
});

test("it stops if the question never got there, too", async (t) => {
  const s = await ready(t);
  const time = await busy(s);
  const stopped = new Set();
  // Each question is lost the first time.
  s.lose = (name, when) => when === "before" && !stopped.has(name) && !!stopped.add(name);
  assert.equal(await s.restore(time), "normal");
  for (const name of ["restorePending", "restoreNumber", "restoreMarked", "restoreAsking", "recovery", "restoreIsBack", "lookAll", "lookSends", "restoreFinish"]) assert.ok(stopped.has(name), name);
  assert.deepEqual(people(s), [ana, ben, cat, eli]);
});

test("two that carry it on at once do it once", async (t) => {
  const s = await ready(t);
  const time = await busy(s);
  s.ledger.beginRestore({ id: "only-one-1", to: time });
  s.stop();
  await s.start();
  s.asked = [];
  await Promise.all([s.office.restore.carryOn(), s.office.restore.carryOn()]);
  assert.equal(s.asked.filter((name) => name === "restoreAsking").length, 1);
  assert.equal(await s.carryOn(), "normal");
});

test("while it's going on, the ledger refuses changes, sends and switches", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ana, true);
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += HOUR;
  // An office that's still open when it starts.
  s.ledger.beginRestore({ id: "while-open-1", to: time });
  await assert.rejects(s.r().setDm(ana, false), { code: "TryLater" });
  await assert.rejects(s.r().setDelivery(ben, false), { code: "TryLater" });
  const id = s.db().get("SELECT id FROM office").id;
  const ask = (name, ...input) => s.ledger.ask(id, name, input).answer;
  assert.equal(ask("setSwitch", "sending", true, 900).on, false);
  assert.equal(ask("claim", { did: ana, item: KEY[0], channel: "dm", attempt: "x", restore: 1, made: [1, 1], choices: {} }).why, "paused");
  assert.throws(() => s.ledger.beginRestore({ id: "another-one", to: time }), /isn't finished/);
  // The office can't start one itself.
  assert.throws(() => ask("beginRestore", { id: "from-office", to: time }), /Not a question/);
});

test("a change and a deletion that were on their way aren't lost or let through", async (t) => {
  for (const held of ["record", "account"]) {
    const s = await ready(t);
    for (const did of [ana, ben]) await s.r().setDm(did, true);
    s.now += HOUR;
    s.keep();
    const time = s.now;
    s.now += HOUR;
    // The ledger has closed by the time it's asked.
    const { ask } = s.ledger;
    s.ledger.ask = (...input) => {
      if (input[1] === "record" && !s.ledger.state().restoring) s.ledger.beginRestore({ id: "crossing-it-1", to: time });
      return ask.apply(s.ledger, input);
    };
    await assert.rejects(held === "account" ? s.r().forget(ana) : s.r().setDm(ana, false), { status: 503 });
    s.ledger.ask = ask;
    s.stop();
    assert.equal(await s.carryOn(), "normal", held);
    // They were told that it's still being deleted, so it has to be.
    assert.deepEqual(people(s), held === "account" ? [ben] : [ana, ben], held);
    if (held === "record") assert.equal(s.r().settings(ana).dm, true); // Refused, and they know.
  }
});

test("someone who asked to be deleted after the copy was made, and the ledger never heard", async (t) => {
  const s = await ready(t);
  for (const did of [ana, ben]) await s.r().setDm(did, true);
  await s.sync(ana, KEY[0], SOON);
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += HOUR;
  s.lose = (name, when) => { if (name === "record" && when === "before") throw new Error("Lost"); };
  await assert.rejects(s.r().forget(ana), { code: "Leaving" });
  s.lose = () => null;
  // Starts again between the last deletion and the new number.
  let lost = false;
  s.lose = (name, when) => name === "restoreNumber" && when === "before" && !lost && (lost = true);
  assert.equal(await s.restore(time), "normal");
  assert.ok(lost);
  assert.deepEqual(people(s), [ben]);
  assert.equal(s.ledgerDb.get("SELECT pending FROM restores").pending, null); // Who it was isn't kept.
});

test("a list of deletions that changed stops it, and so does one that isn't on it", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ana, true);
  const time = s.now;
  s.now += HOUR;
  s.ledger.beginRestore({ id: "only-these-1", to: time });
  assert.throws(() => s.ledger.restoreDelete(2, { did: ana, version: [1, 5] }), /what comes next/);
  s.ledger.restorePending(2, [{ did: ana, version: [1, 5] }]);
  s.ledger.restorePending(2, [{ did: ana, version: [1, 5] }]);
  assert.throws(() => s.ledger.restorePending(2, []), /have changed/);
  assert.throws(() => s.ledger.restorePending(2, [{ did: ana, version: [1, 6] }]), /have changed/);
  assert.throws(() => s.ledger.restoreDelete(2, { did: ben, version: [1, 5] }), /isn't on the list/);
  assert.throws(() => s.ledger.restoreDelete(2, { did: ana, version: [1, 6] }), /isn't on the list/);
  assert.throws(() => s.ledger.restoreNumber(2), /aren't finished/);
  assert.throws(() => s.ledger.restoreNumber(3), /what comes next/); // For another restore.
  s.ledger.restoreDelete(2, { did: ana, version: [1, 5] });
  s.ledger.restoreNumber(2);
  assert.equal(s.ledger.state().restore, 2);
});

test("someone who was being deleted in the copy, and came back since", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ana, true);
  await s.sync(ana, KEY[0], SOON);
  s.lose = (name, when) => { if (name === "record" && when === "before") throw new Error("Lost"); };
  await assert.rejects(s.r().forget(ana), { code: "Leaving" });
  s.lose = () => null;
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += HOUR;
  await s.r().settleChanges(); // Now it's done.
  assert.deepEqual(people(s), []);
  await s.r().setDm(ana, true);
  await s.sync(ana, KEY[1], SOON);
  assert.equal(await s.restore(time), "normal");
  // The old request ends what was there before it, and not what's new.
  assert.equal(s.r().settings(ana).dm, true);
  assert.equal(s.r().leaving(), 0);
  assert.equal(s.reminder(ana, KEY[0]), undefined);
  await s.sync(ana, KEY[1], SOON);
  await sendAgain(s);
  await everything(s, noon("2027-02-22"));
  assert.deepEqual(s.sent, [`dm ${ana}/${KEY[1]}/dm`]);
});

test("deleted in the ledger days before the office, and the copy is from in between", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ana, true);
  s.lose = (name, when) => { if (name === "record" && when === "after") throw new Error("Lost"); };
  await assert.rejects(s.r().forget(ana), { code: "Leaving" });
  s.lose = () => null;
  s.now += 3 * DAY;
  s.keep();
  const time = s.now;
  s.now += 2 * DAY;
  await s.r().settleChanges();
  assert.equal(await s.restore(time), "normal");
  assert.deepEqual([people(s), s.r().leaving()], [[], 0]);
});

test("the same address entry changes nothing, whether it was refused or not", async (t) => {
  const s = await ready(t);
  await s.confirm(ana, "ana@example.com");
  await s.confirm(ben, "ben@example.com");
  // Ben turns delivery off while a new address is being saved, so that's refused.
  let held = false;
  s.held = async (name, [input]) => {
    if (held || name !== "record" || input.kind !== "address") return;
    held = true;
    await s.r().setDelivery(ben, false);
    await s.r().setDelivery(ben, true);
  };
  await assert.rejects(s.r().setEmail(ben, "new@example.com"), { status: 409 });
  s.held = null;
  assert.equal(s.r().settings(ben).email, "ben@example.com");
  s.now += HOUR;
  s.keep();
  assert.equal(await s.restore(s.now++), "normal");
  for (const [did, name] of [[ana, "ana"], [ben, "ben"]])
    assert.deepEqual([s.r().settings(did).email, s.r().settings(did).emailConfirmed], [`${name}@example.com`, true]);
});

test("an address that changed since is removed, and nobody can use an old link", async (t) => {
  const s = await ready(t);
  await s.confirm(ana, "ana@example.com");
  await s.r().setEmail(ben, "ben@example.com"); // Not confirmed.
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += HOUR;
  await s.confirm(ana, "new@example.com");
  assert.equal(await s.restore(time), "normal");
  assert.equal(s.r().settings(ana).email, null);
  assert.equal(s.r().settings(ben).email, null);
  assert.equal(s.db().get("SELECT count(*) AS n FROM people WHERE token IS NOT NULL").n, 0);
});

test("something that was being turned on when the copy was made doesn't count as on", async (t) => {
  const s = await ready(t);
  await s.sync(ana, KEY[0], SOON);
  s.lose = (name, when) => { if (name === "record" && when === "before") throw new Error("Lost"); };
  await assert.rejects(s.r().setDm(ana, true));
  s.lose = () => null;
  s.now += HOUR;
  s.keep();
  assert.equal(await s.restore(s.now++), "normal");
  assert.equal(s.db().get("SELECT noted FROM choices WHERE did = ? AND kind = 'dm'", ana).noted, 0);
  s.now += HOUR;
  await s.r().settleChanges(); // The daily job, which is due as soon as it opens.
  assert.equal(s.r().settings(ana).dm, false);
  assert.equal(s.ledger.look({ did: ana, kind: "dm" }).value, "off");
});

test("a letter the copy doesn't know stays off when it's added again", async (t) => {
  for (const knowsThem of [true, false]) {
    const s = await ready(t);
    if (knowsThem) await s.r().setDm(ana, true);
    else await s.r().setDm(ben, true);
    s.now += HOUR;
    s.keep();
    const time = s.now;
    s.now += HOUR;
    await s.r().setDm(ana, true);
    for (const n of [0, 1, 2]) await s.sync(ana, KEY[n], FAR);
    await s.sync(ana, KEY[0], FAR, "off");
    await s.r().remove(ana, KEY[1]);
    assert.equal(await s.restore(time), "normal");
    assert.equal(s.ledger.report().kept, 2);
    // Everything else about it has gone by then.
    s.now += 32 * DAY;
    s.ledger.tidy();
    assert.equal(s.ledger.look({ did: ana, kind: "dm" }), null);
    assert.equal(s.ledger.report().kept, 2);
    await s.turnOn();
    await s.r().setDm(ana, true);
    for (const n of [0, 2]) await s.sync(ana, KEY[n], FAR);
    assert.deepEqual({ ...s.reminder(ana, KEY[0]) }, { day: "", done: 1 });
    assert.deepEqual({ ...s.reminder(ana, KEY[2]) }, { day: FAR.opensOn, done: 0 });
    assert.equal(s.ledger.report().kept, 1); // It's been applied, so it goes like the rest.
    await s.turnOn();
    await everything(s, noon("2027-05-20"));
    assert.deepEqual(s.sent, [`dm ${ana}/${KEY[2]}/dm`]);
  }
});

test("someone who joined after the copy was made gets their choices back, and their letters on time", async (t) => {
  const s = await ready(t);
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += HOUR;
  for (const did of [ana, ben, cat]) await s.r().setDm(did, true);
  await s.r().setDelivery(ana, false);
  await s.sync(ben, KEY[0], SOON);
  await s.sync(ben, KEY[0], LATER); // Moved, so the ledger has its date.
  await s.sync(cat, KEY[0], SOON);
  await s.sync(cat, KEY[0], SOON, "off");
  await s.sync(cat, KEY[0], SOON, "on"); // So it has an "on" too.
  assert.equal(await s.restore(time), "normal");
  assert.deepEqual(people(s), []);
  for (const did of [ana, ben, cat]) await s.r().finishLeaving(did, true); // They sign in.
  assert.deepEqual([s.r().settings(ana).delivery, s.r().settings(ana).dm], [false, true]);
  assert.deepEqual([s.r().settings(ben).delivery, s.r().settings(ben).dm], [true, true]);
  await s.sync(ben, KEY[0], LATER);
  await s.sync(cat, KEY[0], SOON);
  await sendAgain(s);
  s.now = noon("2027-02-20");
  await s.r().tick();
  assert.deepEqual(s.sent, [`dm ${cat}/${KEY[0]}/dm`]);
  s.now = noon("2027-02-25");
  await s.r().tick();
  assert.deepEqual(s.sent, [`dm ${cat}/${KEY[0]}/dm`, `dm ${ben}/${KEY[0]}/dm`]);
});

test("if the ledger doesn't answer, nobody and nothing is added", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ben, true);
  s.now += HOUR;
  s.keep();
  assert.equal(await s.restore(s.now++), "normal");
  s.lose = (name) => { if (name === "lookAgain") throw new Error("Lost"); };
  await assert.rejects(s.r().setDm(ana, true));
  await assert.rejects(s.r().finishLeaving(ana, true));
  await assert.rejects(s.r().set(ben, KEY[0], SOON, null));
  await assert.rejects(s.r().turn(ben, KEY[0], { on: false, ...SOON }, null));
  assert.deepEqual([people(s), s.reminder(ben, KEY[0])], [[ben], undefined]);
});

test("a year later, a letter nobody knows about is off until it's turned on", async (t) => {
  const s = await ready(t);
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += HOUR;
  await s.r().setDm(ana, true);
  const day = on("2028-06-01");
  for (const n of [0, 1]) await s.sync(ana, KEY[n], day);
  await s.sync(ana, KEY[0], day, "off");
  const long = "a".repeat(26); // Its key doesn't say when it was made.
  await s.sync(ana, long, day);
  assert.equal(await s.restore(time), "normal");
  const made = keyAt(s.now + MINUTE);
  s.now += KEEP_OFF_FOR + DAY;
  s.ledger.tidy();
  assert.equal(s.ledger.report().kept, 0);
  await s.turnOn();
  await s.r().setDm(ana, true);
  const future = keyAt(s.now + 900 * DAY);
  for (const key of [KEY[0], KEY[1], long, future, made]) await s.sync(ana, key, day);
  for (const key of [KEY[0], KEY[1], long, future]) assert.equal(s.reminder(ana, key).done, 1, key);
  assert.equal(s.reminder(ana, made).done, 0); // Made since, so it's on as usual.
  await s.turnOn();
  await everything(s, noon("2028-02-20"));
  for (const key of [KEY[0], KEY[1]]) await s.sync(ana, key, day); // Syncing again changes nothing.
  await s.sync(ana, KEY[1], day, "on");
  await everything(s, noon("2028-06-03"));
  assert.deepEqual(s.sent.sort(), [`dm ${ana}/${KEY[1]}/dm`, `dm ${ana}/${made}/dm`].sort());
});

test("another restore and an undo don't start the year again, or turn anything on", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ben, true);
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += HOUR;
  await s.r().setDm(ana, true);
  await s.sync(ana, KEY[0], FAR);
  s.keep();
  s.now += HOUR;
  await s.sync(ana, KEY[0], FAR, "off");
  assert.equal(await s.restore(time), "normal");
  const ends = () => s.ledgerDb.all("SELECT keep_until AS at FROM entries WHERE keep_until IS NOT NULL").map(({ at }) => at);
  const [first] = ends();
  s.now += 20 * DAY;
  s.keep();
  s.now += DAY;
  assert.equal(await s.restore(s.now - HOUR), "normal");
  assert.deepEqual(ends(), [first]);
  s.now += DAY;
  assert.equal(await s.restore("undo"), "normal");
  assert.deepEqual(ends(), [first]);
  await sendAgain(s);
  await s.r().setDm(ana, true);
  await s.sync(ana, KEY[0], FAR);
  assert.equal(s.reminder(ana, KEY[0]).done, 1);
});

test("an undo brings back the data, and undoing that works too", async (t) => {
  const s = await ready(t);
  const time = await busy(s);
  const before = plain(s.db().all("SELECT did, letter, opens_on, done FROM reminders ORDER BY did, letter"));
  assert.equal(await s.restore(time, "first-restore"), "normal");
  assert.equal(s.reminder(ana, KEY[8]), undefined);
  assert.equal(s.ledger.beginRestore({ id: "first-restore", to: time }), false); // Only once.
  assert.equal(s.ledger.state().restoring, false);
  await s.sync(ana, KEY[0], SOON, "off"); // Something that only the restored one has.
  assert.equal(await s.restore("undo"), "normal");
  assert.deepEqual(plain(s.db().all("SELECT did, letter, opens_on, done FROM reminders ORDER BY did, letter")),
    before.map((row) => (row.did === ana && row.letter === KEY[0] ? { ...row, opens_on: "", done: 1 } : row)));
  assert.deepEqual([s.db().all("SELECT * FROM sessions"), s.db().all("SELECT * FROM agents")], [[], []]);
  assert.equal(await s.restore("undo"), "normal");
  assert.equal(s.reminder(ana, KEY[8]), undefined);
  assert.equal(s.reminder(ana, KEY[0]).done, 1);
  assert.equal(s.db().get("SELECT restore FROM office").restore, 4);
  s.now += 31 * DAY;
  assert.throws(() => s.ledger.beginRestore({ id: "much-too-late", to: "undo" }), /too late/);
});

test("how each reminder went is kept, and only what wasn't sent is still due", async (t) => {
  const s = await ready(t);
  for (const did of [ana, ben, cat, dee]) {
    await s.r().setDm(did, true);
    await s.sync(did, KEY[0], on("2027-02-02"));
  }
  s.now = noon("2027-02-02") - 6 * HOUR;
  const row = (did, item = KEY[0]) => ({ did, item, channel: "dm" });
  const made = (did) => { const { made_restore, made_count } = s.db().get("SELECT * FROM reminders WHERE did = ?", did); return [made_restore, made_count]; };
  const told = (did) => ({ delivery: null, dm: { version: s.ledger.look({ did, kind: "dm" }).version, noted: true }, reminder: null, date: null });
  // The copy has one that's being sent. A later try sent it.
  s.db().run("INSERT INTO deliveries (did, letter, channel, status, next_try, attempt) VALUES (?, ?, 'dm', 'sending', 0, 'an old try')", ana, KEY[0]);
  s.db().run("INSERT INTO deliveries (did, letter, channel, status, next_try, attempt) VALUES (?, ?, 'dm', 'sending', 0, 'never asked')", dee, KEY[0]);
  s.db().run("UPDATE reminders SET done = 1 WHERE did IN (?, ?)", ana, dee);
  s.keep();
  const time = s.now;
  s.now += HOUR;
  for (const [did, status] of [[ana, "sent"], [ben, "not sent"], [cat, null]]) {
    assert.equal(s.ledger.claim({ ...row(did), attempt: `try ${did}`, restore: 1, made: made(did), choices: told(did) }).ok, true);
    if (status) s.ledger.finish({ ...row(did), attempt: `try ${did}`, restore: 1, status });
  }
  s.ledger.beginRestore({ id: "with-results", to: time });
  s.stop();
  assert.equal(await s.carryOn(), "normal");
  // Late answers from before have the old number.
  assert.equal(s.ledger.finish({ ...row(cat), attempt: `try ${cat}`, restore: 1, status: "not sent" }), false);
  assert.equal(s.ledger.confirm({ did: ana, kind: "dm", version: [1, 1], restore: 1 }), false);
  assert.deepEqual([ana, cat, dee].map((did) => s.statuses(did, KEY[0])), [["dm sent"], ["dm unsure"], ["dm pending"]]);
  await sendAgain(s);
  await everything(s, s.now + 5 * DAY);
  assert.deepEqual(s.sent.sort(), [ben, dee].map((did) => `dm ${did}/${KEY[0]}/dm`).sort());
});

test("nothing can be sent for a day, and nothing turns on by itself after that", async (t) => {
  const s = await ready(t);
  for (const did of [ana, ben]) await s.r().setDm(did, true);
  await s.sync(ana, KEY[0], on("2027-02-02"));
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += HOUR;
  const number = s.ledger.switches().sending.number;
  assert.equal(await s.restore(time), "normal");
  const finished = s.ledgerDb.get("SELECT finished FROM restores").finished;
  assert.ok(s.ledger.switches().sending.number > number);
  const refused = async () => {
    await s.turnOn();
    assert.deepEqual([s.ledger.switches().sending.on, s.r().isOn("dm"), s.r().isOn("email")], [false, false, false]);
    await assert.rejects(s.r().setEmail(ben, "ben@example.com"), { status: 503 });
    await s.r().tick();
    assert.deepEqual(s.sent, []);
  };
  await refused();
  s.now = finished + DAY - MINUTE;
  s.openLedger();
  await s.start(); // A restart doesn't shorten it.
  await refused();
  // An undo starts it again.
  assert.equal(await s.restore("undo"), "normal");
  s.now += DAY - 30 * MINUTE;
  await refused();
  s.now += 2 * DAY;
  await s.r().settleChanges();
  await s.r().tick();
  assert.deepEqual([s.ledger.switches().sending.on, s.sent], [false, []]);
  await s.turnOn();
  await s.r().tick();
  assert.deepEqual(s.sent, [`dm ${ana}/${KEY[0]}/dm`]);
});

test("FORCE_OFF holds throughout", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ana, true);
  await s.sync(ana, KEY[0], on("2027-02-02"));
  s.now += HOUR;
  s.keep();
  s.forceOff = "sending";
  assert.equal(await s.restore(s.now++), "normal");
  s.now += 3 * DAY;
  await s.turnOn();
  await s.r().tick();
  assert.deepEqual([s.ledger.switches().sending, s.sent].map((x) => x.on ?? x), [false, []]);
});

test("nobody is signed in, and Admin is locked", async (t) => {
  const s = await ready(t);
  s.addPasskeyTables();
  await s.r().setDm(ana, true);
  s.addSession(ana, "a cookie");
  s.db().run("INSERT INTO passkey_challenges (id, session, did, ends) VALUES ('a', 'b', ?, ?)", ana, s.now + DAY);
  s.db().run("INSERT INTO passkey_unlocks (session, did, passkey, ends) VALUES ('b', ?, 'c', ?)", ana, s.now + DAY);
  s.db().run("INSERT INTO dm_account (name, value, saved) VALUES ('session', 'made up', ?)", s.now);
  await s.r().addAgent(ana, "An agent");
  s.now += MINUTE;
  s.keep();
  const time = s.now;
  s.now += MINUTE;
  for (const to of [time, "undo"]) {
    assert.equal(await s.restore(to), "normal");
    for (const name of ["sessions", "passkey_challenges", "passkey_unlocks", "dm_account", "agents", "waits"])
      assert.deepEqual(s.db().all(`SELECT * FROM ${name}`), [], name);
    assert.equal(s.db().get("SELECT 1 FROM sessions WHERE id = ?", createHash("sha256").update("a cookie").digest("hex")), undefined);
  }
  // It was closed for longer than a used sign-in token works.
  const { back_since, finished } = s.ledgerDb.get("SELECT * FROM restores ORDER BY restore DESC LIMIT 1");
  assert.ok(finished - back_since >= 5 * MINUTE);
});

test("every table has a rule", () => {
  const db = openDatabase();
  prepareSchema(db);
  const names = db.all("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map(({ name }) => name);
  assert.deepEqual(names.filter((name) => !Object.hasOwn(TABLES, name)), []);
  assert.deepEqual(Object.keys(TABLES).filter((name) => !names.includes(name)), ["passkey_challenges", "passkey_unlocks"]);
  db.close();
});

test("it stays closed if this isn't the right copy", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ana, true);
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += 5 * HOUR;
  await s.r().setDm(ben, true);
  s.keep();
  const wrong = async (why, { copy, change, to = time }) => {
    const other = setup(t);
    Object.assign(other, { now: START });
    await other.start();
    await other.turnOn();
    await other.r().setDm(ana, true);
    other.now += HOUR;
    other.keep();
    other.now += 5 * HOUR;
    await other.r().setDm(ben, true);
    other.keep();
    if (copy !== undefined) other.wrongCopy = other.copies[copy].point;
    if (change) {
      const db = openDatabase(other.copies[0].file);
      change(db);
      db.close();
    }
    assert.equal(await other.restore(to), "closed", why);
    assert.match(other.log.at(-1), why);
    assert.deepEqual([other.phase(), other.ledger.state().restoring, other.ledger.switches().sending.on], ["arming", true, false]);
  };
  await wrong(/newer than it should be/, { copy: 1 });
  await wrong(/isn't the ledger's office/, { change: (db) => db.run("UPDATE office SET id = 'another office'") });
  await wrong(/isn't a copy from before/, { change: (db) => db.run("UPDATE office SET restore = 2") });
  await wrong(/isn't a copy from before/, { change: (db) => db.run("UPDATE office SET accepted = 0") });
});

// What the checks can't tell. See the top of restore.js.
test("an even older copy of the same office isn't noticed, but its choices are still put back", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ana, true);
  s.now += HOUR;
  s.keep();
  s.now += HOUR;
  await s.r().setDm(ana, false);
  s.now += HOUR;
  s.keep();
  s.wrongCopy = s.copies[0].point;
  assert.equal(await s.restore(s.now++), "normal");
  assert.equal(s.r().settings(ana).dm, false);
});

test("without a recovery point, or one that's too old, it stays closed", async (t) => {
  for (const [why, before] of [
    [/no recovery point/, () => {}],
    [/too old now/, (s) => { s.keep(); }],
  ]) {
    const s = await ready(t);
    s.now += HOUR;
    before(s);
    const time = s.now;
    s.now += HOUR;
    if (s.copies.length) {
      s.lose = (name, when) => { if (name === "restoreAsking" && when === "before") throw new Error("Lost"); };
      assert.equal(await s.restore(time), "closed");
      assert.equal(s.phase(), "marked");
      s.lose = () => null;
      s.now += 30 * DAY;
      assert.equal(await s.carryOn(), "closed");
    } else assert.equal(await s.restore(time), "closed");
    assert.match(s.log.at(-1), why);
    assert.equal(s.ledger.state().restoring, true);
  }
});

test("times it can't go back to", async (t) => {
  const s = await ready(t);
  s.now += DAY;
  s.keep();
  const begin = (to) => () => s.ledger.beginRestore({ id: "this-is-an-id", to });
  for (const to of [s.now, s.now + 1, s.now - 30 * DAY - 1, NaN, "yesterday", null]) assert.throws(begin(to), /last 30 days/);
  assert.throws(begin("undo"), /nothing to undo/);
  for (const id of ["short", "has spaces in it", undefined]) assert.throws(() => s.ledger.beginRestore({ id, to: s.now - 1 }), /ID/);
  assert.equal(await s.restore(s.now++), "normal");
  const { started, finished } = s.ledgerDb.get("SELECT * FROM restores");
  s.now += HOUR;
  assert.throws(begin(started + 1), /going on then/);
  assert.throws(begin(finished), /going on then/);
});

test("an office that's still running can't count as restored", async (t) => {
  const s = await ready(t);
  s.now += HOUR;
  s.keep();
  s.keepsRunning = true;
  s.ledger.beginRestore({ id: "keeps-running", to: s.now++ });
  s.stop();
  await s.start();
  for (let i = 0; i < 5; i++) await s.office.restore.carryOn();
  assert.equal(s.phase(), "arming");
  // Even if its marker is gone.
  s.db().run("DELETE FROM times");
  await s.office.restore.carryOn();
  assert.match(s.log.at(-1), /marker is missing/);
  assert.equal(s.phase(), "arming");
});

test("a marker that can't be read isn't gone", async (t) => {
  const s = await ready(t);
  s.now += HOUR;
  s.keep();
  s.lose = (name, when) => name === "recovery" && when === "before";
  s.ledger.beginRestore({ id: "cannot-read-it", to: s.now++ });
  s.stop();
  await s.carryOn(3);
  assert.equal(s.phase(), "arming");
  s.lose = () => null;
  s.stop();
  await s.start();
  s.db().exec("ALTER TABLE times RENAME TO hidden");
  await s.office.restore.carryOn();
  assert.equal(s.phase(), "arming");
  s.db().exec("ALTER TABLE hidden RENAME TO times");
  assert.equal(await s.carryOn(), "normal");
});

test("the office opens closed if it can't tell, and changes nothing first", async (t) => {
  const s = await ready(t);
  s.now += HOUR;
  s.keep();
  const db = s.db();
  assert.equal(await howToOpen({ db, ledger: s.ledger }), "normal");
  assert.equal(await howToOpen({ db, ledger: { ask: async () => { throw new Error("No answer"); } } }), "closed");
  const other = openDatabase();
  assert.equal(await howToOpen({ db: other, ledger: s.ledger }), "normal"); // A new one.
  other.close();
  s.ledger.beginRestore({ id: "opens-closed", to: s.now++ });
  assert.equal(await howToOpen({ db, ledger: s.ledger }), "closed");
});

test("a copy from before the newest table is brought up to date", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ana, true);
  s.now += HOUR;
  s.keep();
  const time = s.now;
  const copy = openDatabase(s.copies[0].file);
  copy.exec(`DROP TABLE joined; DROP TABLE leaving; DELETE FROM schema_steps WHERE step = ${STEPS.length};`);
  copy.close();
  s.now += HOUR;
  await s.r().setDm(ana, false);
  assert.equal(await s.restore(time), "normal");
  assert.equal(s.r().settings(ana).dm, false);
  assert.equal(s.r().leaving(), 0);
});

test("a complaint about an email since then still counts", async (t) => {
  const s = await ready(t);
  await s.confirm(ana, "ana@example.com");
  await s.confirm(ben, "ben@example.com");
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += HOUR;
  const about = (recipient) => ({ type: "cf.email.sending.message.complained", source: { domain: "example.com" }, payload: { recipient }, metadata: { eventTimestamp: new Date(s.now).toISOString() } });
  await s.r().emailEvent(about("ana@example.com"));
  assert.equal(await s.restore(time), "normal");
  assert.equal(s.r().settings(ana).email, null);
  // One that comes while it's closed isn't used up.
  s.ledger.beginRestore({ id: "while-closed-1", to: s.now - 1 });
  await assert.rejects(s.r().emailEvent(about("ben@example.com")), { code: "TryLater" });
});

test("entries from a key that was replaced are found, and it can't be replaced again while it's needed", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ben, true);
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += HOUR;
  await s.r().setDm(ben, false);
  await s.r().setDm(ana, true);
  await s.sync(ana, KEY[0], FAR);
  await s.sync(ana, KEY[0], FAR, "off");
  const [first, second] = ["first", "second"].map((name) => `${name} made-up key `.repeat(4));
  // The one from the start is now the old one.
  s.keys = { key: first, oldKey: s.keys.key };
  s.openLedger();
  assert.equal(await s.restore(time), "normal");
  assert.equal(s.r().settings(ben).dm, false);
  s.now += 200 * DAY;
  s.ledger.tidy();
  const report = s.ledger.report();
  assert.deepEqual([report.kept, report.oldKeys.map(({ left, canGo }) => [left, canGo])], [1, [[1, false]]]);
  // Replacing it anyway stops everything that needs it.
  s.keys = { key: second, oldKey: first };
  s.openLedger();
  assert.equal(s.ledger.report().keyIsMissing, true);
  assert.throws(() => s.ledger.beginRestore({ id: "without-the-key", to: s.now - 1 }), /key/);
  await assert.rejects(s.r().setDm(ana, true));
  assert.deepEqual(people(s), [ben]);
});

test("a ledger with the new step still works with the version before it", () => {
  const db = openDatabase();
  prepareSchema(db, LEDGER_STEPS);
  // What that version writes.
  db.run("INSERT INTO entries (person, item, kind, restore, count, value, key, saved) VALUES ('a', '', 'dm', 1, 1, '\"on\"', 'k', 1)");
  db.run("UPDATE state SET key = 'k', office = 'o'");
  assert.deepEqual({ ...db.get("SELECT restore, restoring, sending_from FROM state") }, { restore: 1, restoring: 0, sending_from: 0 });
  prepareSchema(db, LEDGER_STEPS.slice(0, -1)); // It sees a newer number, and leaves it.
  assert.equal(db.get("SELECT max(step) AS n FROM schema_steps").n, LEDGER_STEPS.length);
  db.close();
});

test("what the ledger checks by itself", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ana, true);
  const time = s.now;
  s.now += HOUR;
  const l = s.ledger;
  l.beginRestore({ id: "only-the-ledger", to: time });
  assert.throws(() => l.restoreTarget(2, "point-1"), /what comes next/);
  l.restorePending(2, []);
  l.restoreNumber(2);
  assert.throws(() => l.restoreTarget(2, undefined), /no recovery point/);
  assert.equal(l.restoreTarget(2, "point-2"), "point-2");
  assert.equal(l.restoreTarget(2, "point-1"), "point-2"); // Only chosen once.
  for (const point of ["point-2", "point-1", "", undefined]) assert.throws(() => l.restoreMarked(2, point), { stopped: true });
  l.restoreMarked(2, "point-3");
  assert.throws(() => l.restoreIsBack(2, "one"), /what comes next/);
  l.restoreAsking(2, "one");
  assert.throws(() => l.restoreAsking(2, "one"), /already asked/);
  assert.throws(() => l.restoreIsBack(2, "one"), /still the office from before/);
  l.restoreAsking(2, "two");
  l.restoreIsBack(2, "three");
  l.restoreEmptied(2);
  l.restoreAllApplied(2);
  assert.throws(() => l.restoreFinish(2), /too soon/);
  s.now += 5 * MINUTE;
  l.restoreFinish(2);
  // Asking for "on" too early doesn't count later, and neither does a switch that's on.
  l.setSwitch("sending", true);
  s.now += DAY;
  assert.equal(l.switches().sending.on, false);
  l.setSwitch("sending", true);
  assert.equal(l.switches().sending.on, true);
  s.now -= 2 * HOUR;
  assert.equal(l.switches().sending.on, false);
  // Without a key it can't say that there's nothing.
  s.keys = { key: "another made-up key ".repeat(3) };
  s.openLedger();
  assert.throws(() => s.ledger.lookAgain({ did: ben }), /key is missing/);
});

test("anything that changed on the way stops it", async (t) => {
  // `when` is the question after which something changes, in the office that asks.
  const ruin = async (when, change, why, phase) => {
    const s = await ready(t);
    await s.r().setDm(ana, true);
    await s.sync(ana, KEY[0], SOON);
    s.now += HOUR;
    s.keep();
    const time = s.now;
    s.now += HOUR;
    await s.r().setDm(ana, true);
    let done = false;
    s.held = (name) => { if (name === when && !done) { done = true; change(s.db(), s); } };
    assert.equal(await s.restore(time), "closed", String(why));
    assert.match(s.log.at(-1), why);
    assert.equal(s.phase(), phase);
  };
  await ruin("restorePending", (db) => db.run("INSERT INTO leaving (did, restore, count, saved) VALUES (?, 1, 99, 1)", ben), /have changed/, "draining");
  await ruin("restoreNumber", (db) => db.run("INSERT INTO times (name, at) VALUES ('restore 2', 1)"), /here too early/, "numbered");
  await ruin("restoreMarked", (db) => db.run("DELETE FROM times"), /marker is missing/, "marked");
  await ruin("restoreAllApplied", (db) => db.run("INSERT INTO sessions (id, did, ends) VALUES ('a', 'b', 1)"), /wasn't emptied/, "checking");
  await ruin("restoreAllApplied", (db) => db.run("INSERT INTO leaving (did, restore, count, saved) VALUES (?, 1, 1, 1)", ana), /a deletion wasn't/, "checking");
  await ruin("restoreAllApplied", (db) => db.run("DELETE FROM choices WHERE kind = 'dm'"), /a choice wasn't/, "checking");
  await ruin("restoreAllApplied", (db) => db.run("UPDATE choices SET count = count + 1 WHERE kind = 'dm'"), /a choice wasn't/, "checking");
  await ruin("restoreEmptied", (_, s) => s.ledgerDb.run("UPDATE entries SET count = 0"), /missing something newer/, "applying");
});

test("a marker that wasn't really saved stops it", async (t) => {
  const s = await ready(t);
  s.now += HOUR;
  s.keep();
  s.lose = (name) => { if (name === "current") s.db().run("DELETE FROM times"); };
  assert.equal(await s.restore(s.now++), "closed");
  assert.match(s.log.at(-1), /marker wasn't saved/);
  assert.equal(s.phase(), "numbered");
});

test("copies with something in them that can't be right", async (t) => {
  for (const [change, why] of [
    [(db) => db.run("INSERT INTO leaving (did, restore, count, saved) VALUES (?, 1, 99, 1)", ben), /the ledger doesn't know/],
    [(db) => db.exec("CREATE TABLE something_else (x TEXT)"), /table without a rule/],
  ]) {
    const s = await ready(t);
    s.now += HOUR;
    s.keep();
    const copy = openDatabase(s.copies[0].file);
    change(copy);
    copy.close();
    assert.equal(await s.restore(s.now++), "closed");
    assert.match(s.log.at(-1), why);
  }
});

test("an undo has to get the office from before that restore", async (t) => {
  const s = await ready(t);
  s.now += HOUR;
  s.keep();
  assert.equal(await s.restore(s.now++), "normal");
  s.wrongCopy = s.copies[0].point;
  assert.equal(await s.restore("undo"), "closed");
  assert.match(s.log.at(-1), /before the last restore/);
});

test("an office with another restore number doesn't open", async (t) => {
  const s = await ready(t);
  s.ledgerDb.run("UPDATE state SET restore = 5");
  assert.equal(await howToOpen({ db: s.db(), ledger: s.ledger }), "closed");
});

test("what ran before the copy was made is due again", async (t) => {
  const s = await ready(t);
  s.db().run("INSERT INTO times (name, at) VALUES ('tidied', ?)", s.now);
  s.now += HOUR;
  s.keep();
  assert.equal(await s.restore(s.now++), "normal");
  assert.deepEqual(s.db().all("SELECT name FROM times"), []);
});

test("turning on DMs and removing the address keeps the letters", async (t) => {
  const s = await ready(t);
  await s.confirm(ana, "ana@example.com");
  await s.sync(ana, KEY[0], SOON);
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += HOUR;
  await s.r().setDm(ana, true);
  await s.r().removeEmail(ana);
  assert.equal(await s.restore(time), "normal");
  assert.deepEqual({ ...s.reminder(ana, KEY[0]) }, { day: SOON.opensOn, done: 0 });
});

test("a page from before the restore has to read the letter again", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ana, true);
  await s.sync(ana, KEY[0], SOON);
  await s.sync(ana, KEY[0], LATER);
  const { restore, count } = s.db().get("SELECT restore, count FROM choices WHERE item = ? AND kind = 'date'", KEY[0]);
  s.now += HOUR;
  s.keep();
  assert.equal(await s.restore(s.now++), "normal");
  await assert.rejects(s.r().set(ana, KEY[0], SOON, `${restore}.${count}`), { code: "LetterChanged" });
  await s.sync(ana, KEY[0], LATER);
  assert.equal(s.reminder(ana, KEY[0]).day, LATER.opensOn);
});

test("a letter that went out isn't sent again on a new day", async (t) => {
  for (const known of [true, false]) {
    const s = await ready(t);
    await s.r().setDm(ana, true);
    s.now += HOUR;
    if (!known) s.keep();
    let time = s.now;
    s.now += MINUTE;
    await s.sync(ana, KEY[0], on("2027-02-02"));
    s.now = noon("2027-02-02");
    await s.r().tick();
    assert.equal(s.sent.length, 1);
    if (known) {
      await s.sync(ana, KEY[0], SOON, "off");
      s.now += HOUR;
      s.keep();
      time = s.now;
      s.now += HOUR;
      await s.sync(ana, KEY[0], SOON, "on");
    }
    s.now += HOUR;
    assert.equal(await s.restore(time), "normal");
    await sendAgain(s);
    await s.sync(ana, KEY[0], SOON);
    assert.deepEqual({ ...s.reminder(ana, KEY[0]) }, { day: "", done: 1 });
    await everything(s, noon("2027-02-22"));
    assert.equal(s.sent.length, 1, String(known));
    assert.deepEqual(s.statuses(ana, KEY[0]), ["dm sent"]);
  }
});

test("a DM that went out doesn't end the email that didn't", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ana, true);
  await s.confirm(ana, "ana@example.com");
  await s.sync(ana, KEY[0], on("2027-02-02"));
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now = noon("2027-02-02");
  s.afterSending = () => s.r().setSwitch("sending", false); // So the email has to wait.
  await s.r().tick();
  s.afterSending = null;
  assert.equal(s.sent.length, 1);
  assert.equal(await s.restore(time), "normal");
  await sendAgain(s);
  await everything(s, s.now + 2 * DAY);
  assert.deepEqual(s.sent.sort(), [`dm ${ana}/${KEY[0]}/dm`, `email ${ana}/${KEY[0]}/email`]);
});

test("adding a letter that was turned off: twice at once, and by someone with no reminders", async (t) => {
  const s = await ready(t);
  for (const did of [ana, ben]) await s.r().setDm(did, true);
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += HOUR;
  for (const did of [ana, ben]) {
    await s.sync(did, KEY[0], FAR);
    await s.sync(did, KEY[0], FAR, "off");
  }
  await s.r().setDm(ben, false);
  assert.equal(await s.restore(time), "normal");
  await Promise.all([s.sync(ana, KEY[0], FAR), s.sync(ana, KEY[0], FAR)]);
  await s.sync(ben, KEY[0], FAR);
  assert.equal(s.reminder(ana, KEY[0]).done, 1);
  assert.equal(s.reminder(ben, KEY[0]), undefined); // We have no reason to know about it.
  assert.equal(s.ledger.report().kept, 1);
});

test("someone who joined, deleted their account and came back, all since the copy", async (t) => {
  const s = await ready(t);
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += HOUR;
  await s.r().setDm(ana, true);
  await s.sync(ana, KEY[0], SOON);
  await s.r().forget(ana);
  assert.equal(await s.restore(time), "normal");
  await sendAgain(s);
  await s.r().setDm(ana, true);
  // A page from before that can't add the letter without reading it again.
  await assert.rejects(s.r().set(ana, KEY[0], SOON, null), { code: "LetterChanged" });
});

test("an older \"off\" in the ledger doesn't replace an \"on\" it never heard of", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ana, true);
  await s.r().setDm(ana, false);
  s.lose = (name, when) => { if (name === "record" && when === "before") throw new Error("Lost"); };
  await assert.rejects(s.r().setDm(ana, true));
  s.lose = () => null;
  const row = () => ({ ...s.db().get("SELECT restore, count, noted FROM choices WHERE did = ? AND kind = 'dm'", ana) });
  const before = row();
  s.now += HOUR;
  s.keep();
  assert.equal(await s.restore(s.now++), "normal");
  assert.deepEqual(row(), before);
  s.now += HOUR;
  await s.r().settleChanges();
  assert.equal(s.r().settings(ana).dm, false);
});

test("someone with more letters than fit in one question", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ana, true);
  const keys = Array.from({ length: 450 }, (_, n) => keyAt(START - DAY, n));
  for (const key of keys) await s.r().set(ana, key, FAR, null);
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += HOUR;
  for (const key of [keys[0], keys[449]]) await s.sync(ana, key, FAR, "off");
  assert.equal(await s.restore(time), "normal");
  assert.deepEqual(s.db().all("SELECT letter FROM reminders WHERE done = 1 ORDER BY letter").map(({ letter }) => letter), [keys[0], keys[449]]);
});

test("a letter that went out so long ago that the ledger forgot", async (t) => {
  const s = await ready(t);
  await s.r().setDm(ana, true);
  await s.sync(ana, KEY[0], on("2027-02-02"));
  await everything(s, noon("2027-03-20"));
  assert.equal(s.sent.length, 1);
  assert.equal(s.ledgerDb.get("SELECT count(*) AS n FROM sends").n, 0);
  await s.sync(ana, KEY[0], FAR, "off");
  s.now += HOUR;
  s.keep();
  const time = s.now;
  s.now += HOUR;
  await s.sync(ana, KEY[0], FAR, "on");
  assert.equal(await s.restore(time), "normal");
  assert.equal(s.reminder(ana, KEY[0]).done, 1);
  await sendAgain(s);
  await everything(s, noon("2027-05-20"));
  assert.equal(s.sent.length, 1);
});

test("a result that isn't right at the end stops it", async (t) => {
  const s = await ready(t);
  const time = await busy(s);
  s.held = (name) => { if (name === "restoreAllApplied") s.db().run("UPDATE deliveries SET status = 'failed' WHERE status = 'sent'"); };
  assert.equal(await s.restore(time), "closed");
  assert.match(s.log.at(-1), /a result wasn't/);
});

test("an answer from before someone deleted their account brings nothing back", { timeout: 60_000 }, async (t) => {
  for (const about of ["person", "letter"])
    for (const then of ["pending", "done", "back again", "found by the daily job"]) {
      if (about === "person" && then === "found by the daily job") continue; // There's nobody here for it to find.
      const what = `${about}, ${then}`;
      const s = await ready(t);
      if (about === "letter") await s.r().setDm(ana, true);
      s.now += HOUR;
      s.keep();
      const time = s.now;
      s.now += HOUR;
      await s.r().setDm(ana, true);
      await s.sync(ana, KEY[0], FAR);
      await s.sync(ana, KEY[0], FAR, "off");
      assert.equal(await s.restore(time), "normal");
      await sendAgain(s);
      let release;
      let asked;
      const isAsked = new Promise((resolve) => { asked = resolve; });
      s.held = (name) => {
        if (name !== "lookAgain") return;
        s.held = null;
        asked();
        return new Promise((resolve) => { release = resolve; });
      };
      const waiting = (about === "person" ? s.r().finishLeaving(ana, true) : s.r().set(ana, KEY[0], FAR, null)).then(() => "fine", (error) => error.status);
      await isAsked;
      if (about === "person") await s.r().finishLeaving(ana, true); // Another tab.
      const rows = () => plain(["people", "reminders", "choices", "leaving"].map((table) => s.db().all(`SELECT * FROM ${table} WHERE did = ?`, ana)));
      if (then === "pending") {
        s.lose = (name, when) => { if (name === "record" && when === "before") throw new Error("Lost"); };
        await assert.rejects(s.r().forget(ana), { code: "Leaving" });
      } else if (then === "found by the daily job") {
        s.ledger.record({ did: ana, kind: "account", value: "deleted", version: [2, 900] });
        await s.r().settleChanges();
      } else await s.r().forget(ana);
      if (then === "back again") await s.r().setDelivery(ana, false);
      const before = rows();
      release();
      await waiting;
      assert.deepEqual(rows(), before, what);
      if (then !== "pending") assert.equal(s.r().settings(ana).dm, false, what);
      s.lose = () => null;
      await s.start();
      await s.r().settleChanges();
      if (then !== "back again") assert.deepEqual(rows(), [[], [], [], []], what);
      else assert.deepEqual([s.r().settings(ana).dm, s.r().settings(ana).delivery, s.reminder(ana, KEY[0])], [false, false, undefined], what);
    }
});

test("the ledger never has anyone's account ID, wherever a restore stops", async (t) => {
  // Which answer is lost. The last two are only asked once.
  for (const [at, nth] of Object.entries({ lookAll: 2, lookSends: 2, confirm: 2, restoreAllApplied: 1, restoreFinish: 1 })) {
    const s = await ready(t);
    const time = await busy(s);
    let n = 0;
    let stopped = false;
    s.lose = (name, when) => name === at && when === "after" && ++n === nth && (stopped = true);
    s.ledger.beginRestore({ id: "stops-partway", to: time });
    s.stop();
    for (let i = 0; i < 12 && s.ledger.state().restoring; i++) {
      await s.start();
      await s.office.restore?.carryOn();
      s.stop();
      s.now += MINUTE;
      const all = s.ledgerDb.all("SELECT name FROM sqlite_schema WHERE type = 'table'").map(({ name }) => JSON.stringify(s.ledgerDb.all(`SELECT * FROM ${name}`))).join();
      assert.doesNotMatch(all, /did:|3n[a-z2-7]{11}/, at);
    }
    assert.ok(stopped, at);
    await s.start();
    assert.deepEqual(s.db().all("SELECT name FROM times"), [], at); // Nor is it left here.
  }
});

test("every person is checked, even if the one before this stopped partway", async (t) => {
  const s = await ready(t);
  const time = await busy(s);
  let stopped = false;
  // Once everything is put back, and then while checking the second person.
  let checks = 0;
  s.lose = (name, when) => s.phase() === "checking" && name === "lookSends" && when === "after" && ++checks === 2 && !stopped && (stopped = true);
  const checked = [];
  s.held = (name, [list]) => { if (s.phase() === "checking" && name === "lookAll") checked.push(list[0].did); };
  assert.equal(await s.restore(time), "normal");
  assert.ok(stopped);
  assert.deepEqual([...new Set(checked)].sort(), [ana, ben, cat, eli]);
});

test("reminders turned on while we wait don't skip asking about a letter", { timeout: 60_000 }, async (t) => {
  for (const how of ["set", "on", "off"])
    for (const at of ["lookAgain", "confirm", "together"]) {
      const what = `${how}, ${at}`;
      const s = await ready(t);
      s.keep();
      const time = s.now;
      s.now += HOUR;
      await s.r().setDm(ana, true);
      await s.sync(ana, KEY[0], SOON);
      await s.sync(ana, KEY[0], SOON, "off");
      await s.r().setDm(ana, false);
      assert.equal(await s.restore(time), "normal");
      await sendAgain(s);
      const go = () => (how === "set" ? s.r().set(ana, KEY[0], SOON, null) : s.r().turn(ana, KEY[0], { on: how === "on", ...SOON }, null));
      const isRefused = (error) => error.status === 409;
      if (at === "together") await Promise.allSettled([go(), s.r().setDm(ana, true)]);
      else {
        // The letter's request is held at a question, until DMs are on.
        let release;
        let isHeld;
        const held = new Promise((resolve) => { isHeld = resolve; });
        s.held = (name) => {
          if (name !== at) return;
          s.held = null;
          isHeld();
          return new Promise((resolve) => { release = resolve; });
        };
        const waiting = go().then(() => null, (error) => error);
        const first = await Promise.race([held.then(() => "held"), waiting.then(() => "done")]);
        await s.r().setDm(ana, true);
        if (first === "held") release();
        s.held = null;
        const error = await waiting;
        // Held after we chose not to ask, so it's refused. Held before that, it asks.
        assert.equal(first, "held", what);
        assert.equal(/changed while we were checking/.test(error?.message), at === "confirm", `${what}: ${error}`);
        assert.ok(error === null || isRefused(error), `${what}: ${error}`);
      }
      assert.ok(s.r().settings(ana).dm, what);
      const isOn = () => { const row = s.reminder(ana, KEY[0]); return !!row && !row.done; };
      if (how !== "on") assert.ok(!isOn(), what);
      // Again, now that nothing changes meanwhile.
      await s.r().set(ana, KEY[0], SOON, null).catch((error) => assert.ok(isRefused(error), what));
      if (how !== "on") assert.ok(!isOn() && s.reminder(ana, KEY[0])?.done, what);
    }
});

test("signing in while a deletion isn't finished brings nothing back", async (t) => {
  const s = await ready(t);
  s.keep();
  const time = s.now;
  s.now += HOUR;
  await s.r().setDm(ana, true);
  assert.equal(await s.restore(time), "normal");
  // The ledger never hears about the deletion, but does answer questions.
  s.lose = (name, when) => { if (name === "record" && when === "before") throw new Error("Lost"); };
  await assert.rejects(s.r().forget(ana), { code: "Leaving" });
  const rows = () => plain(["people", "choices", "leaving"].map((table) => s.db().all(`SELECT * FROM ${table} WHERE did = ?`, ana)));
  const before = rows();
  await assert.rejects(s.r().finishLeaving(ana, true), { code: "Leaving" });
  assert.deepEqual(rows(), before);
});

test("after stopping partway, a restore goes on from the next person", async (t) => {
  for (const phase of ["applying", "checking"]) {
    const s = await ready(t);
    const time = await busy(s);
    // Stops at the third person, before anything about them is saved.
    const asked = [];
    let stopped = false;
    s.lose = (name, when) => s.phase() === phase && name === "lookSends" && when === "before" && !stopped && new Set(asked).size === 3 && (stopped = true);
    s.held = (name, [list]) => { if (s.phase() === phase && name === "lookAll") asked.push(list[0].did); };
    assert.equal(await s.restore(time), "normal");
    assert.ok(stopped, phase);
    for (const did of [...new Set(asked)].slice(0, 2)) assert.equal(asked.lastIndexOf(did) < asked.indexOf([...new Set(asked)][2]), true, `${phase}: ${did} again`);
  }
});
