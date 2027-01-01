import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLedger, KEEP_FOR } from "../src/ledger.js";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { PEOPLE } from "../src/people.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";

// A ledger belongs to one office. If either is lost, nothing is sent.
const [robin, sam] = PEOPLE.map((p) => p.did);
const when = { opensOn: "2027-06-30", timeZone: "America/Los_Angeles" };
const NINE = Date.parse("2027-06-30T16:00:00Z");
const DAY = 24 * 60 * 60_000;
const KEYS = ["3kabcdefghij2", "3kabcdefghij3"];
const CLOSED = { status: 503, message: /closed while we fix something/ };
const contents = (db, tables) => tables.map((table) => db.all(`SELECT * FROM ${table}`));
const LEDGER = ["entries", "sends", "closed", "switches", "state"];

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
  const s = { now: Date.parse("2026-12-31T20:00:00Z"), lose: {}, open: [] };
  const now = () => s.now;
  s.senders = createFakeSenders({ people: PEOPLE, now });
  s.newLedger = (name) => {
    const db = openDatabase(join(dir, name));
    s.open.push(db);
    return { db, ledger: createLedger({ db, now, key: "made-up key ".repeat(4) }) };
  };
  // Each would send if it could, unless it says otherwise.
  s.office = (name, { ledger }, startOn = true) => {
    const db = openDatabase(join(dir, name));
    s.open.push(db);
    const over = { meet: async (id) => {
      if (s.lose.meet === "question") throw new Error("Lost");
      const answer = ledger.meet(id);
      if (s.lose.meet === "answer") throw new Error("Lost");
      return answer;
    } };
    const reminders = createReminders({ startOn, db, now, ledger: { ...ledger, ...over }, senders: s.senders, appUrl: "http://localhost:1" });
    return { db, reminders, id: () => db.get("SELECT id FROM office").id };
  };
  s.sent = () => s.senders.outbox().length;
  // What people and alarms would do over some months. Each on its own, so one
  // that's refused doesn't stop the rest.
  s.use = async (r) => {
    const results = [];
    const steps = [() => r.ready(), () => r.start(), () => r.setDm(robin, true), () => r.setDelivery(robin, true), () => r.setEmail(sam, "sam@example.com"),
      ...KEYS.map((key) => () => r.set(robin, key, when)), () => r.turn(robin, KEYS[0], { on: true, ...when }),
      () => r.addAgent(robin, "Agent"), () => r.settleChanges(),
      // While closed, the link in an email mustn't say it worked, or isn't known.
      () => r.unsubscribe("x".repeat(43))];
    for (const step of steps) results.push(await step().then(() => "fine", (error) => error));
    s.now = NINE;
    for (let i = 0; i < 3; i++) {
      results.push(await r.tick().then(() => "fine", (error) => error));
      await r.settleChanges().catch(() => {});
      s.now += DAY;
    }
    return results;
  };
  t.after(() => { for (const db of s.open) db.close(); rmSync(dir, { recursive: true }); });
  return s;
}
const isClosed = async (s, { reminders }) => {
  for (const result of await s.use(reminders)) assert.ok(result?.status === 503 && CLOSED.message.test(result.message), String(result));
};

test("the office is lost: a new empty one stays closed, whatever people and alarms do", async (t) => {
  for (const used of [true, false]) {
    const s = setup(t);
    const kept = s.newLedger("ledger.db");
    const first = s.office("first.db", kept);
    await first.reminders.start();
    for (const name of ["sending", "dms"]) kept.ledger.setSwitch(name, true);
    if (used) {
      await first.reminders.setDm(robin, true);
      await first.reminders.set(robin, KEYS[0], when);
    }
    const before = contents(kept.db, LEDGER);
    const second = s.office("second.db", kept);
    await isClosed(s, second);
    // Also after starting again, and after the ledger has forgotten the rest.
    s.now += KEEP_FOR + DAY;
    kept.ledger.tidy();
    await isClosed(s, s.office("second.db", kept));
    assert.equal(s.sent(), 0);
    assert.deepEqual(contents(kept.db, ["switches", "state"]), before.slice(3));
    assert.deepEqual(contents(second.db, ["people", "reminders", "deliveries", "choices", "agents"]), [[], [], [], [], []]);
  }
});

test("the ledger is lost: the office stays closed, and a new ledger doesn't take it in", async (t) => {
  for (const restarted of [true, false]) {
    const s = setup(t);
    const old = s.newLedger("old.db");
    let current = old.ledger;
    // Changes ledgers under an office that's still running.
    const link = { meet: (...x) => current.meet(...x), ask: (...x) => current.ask(...x) };
    let office = s.office("office.db", { ledger: link });
    for (const name of ["sending", "dms"]) old.ledger.setSwitch(name, true);
    await office.reminders.setDm(robin, true);
    await office.reminders.set(robin, KEYS[0], when);
    await office.reminders.setDm(robin, false);
    const fresh = s.newLedger("fresh.db");
    for (const name of ["sending", "dms"]) fresh.ledger.setSwitch(name, true);
    current = fresh.ledger;
    if (restarted) {
      office = s.office("office.db", { ledger: link });
      await isClosed(s, office);
    } else {
      await assert.rejects(office.reminders.setDm(robin, true), CLOSED);
      await assert.rejects(office.reminders.ready(), CLOSED);
      await isClosed(s, office);
    }
    assert.equal(s.sent(), 0);
    assert.equal(fresh.db.get("SELECT office FROM state").office, null);
    assert.deepEqual(contents(fresh.db, ["entries", "sends"]), [[], []]);
  }
});

test("both are new: it opens, with sending off until someone turns it on", async (t) => {
  const s = setup(t);
  const both = s.newLedger("ledger.db");
  const { reminders } = s.office("office.db", both, false);
  await assert.rejects(reminders.setDm(robin, true), { code: "Paused" });
  // Chosen while it's on, then paused again.
  for (const on of [true, false]) {
    for (const name of ["sending", "dms"]) assert.equal((await reminders.setSwitch(name, on)).on, on);
    if (on) await reminders.setDm(robin, true);
  }
  await reminders.set(robin, KEYS[0], when);
  s.now = NINE;
  await reminders.tick();
  assert.equal(s.sent(), 0);
  for (const name of ["sending", "dms"]) assert.deepEqual(await reminders.setSwitch(name, true), { on: true, saved: true });
  s.now += DAY;
  await reminders.tick();
  assert.equal(s.sent(), 1);
});

test("two new offices at once: exactly one gets in", async (t) => {
  const s = setup(t);
  const shared = s.newLedger("ledger.db");
  const offices = [s.office("a.db", shared), s.office("b.db", shared)];
  const results = await Promise.allSettled(offices.map((o) => o.reminders.ready()));
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  const winner = offices[results.findIndex((r) => r.status === "fulfilled")];
  assert.equal(shared.db.get("SELECT office FROM state").office, winner.id());
  assert.notEqual(offices[0].id(), offices[1].id());
  const loser = offices.find((o) => o !== winner);
  assert.equal(loser.db.get("SELECT accepted FROM office").accepted, 0);
});

test("a crash or a lost answer while they meet: it tries again as the same office", async (t) => {
  for (const lost of ["question", "answer"]) {
    const s = setup(t);
    const ledger = s.newLedger("ledger.db");
    const first = s.office("office.db", ledger);
    s.lose.meet = lost;
    await assert.rejects(first.reminders.ready(), { status: 503 });
    const id = first.id();
    assert.ok(id, "saved before the ledger hears it");
    assert.equal(ledger.db.get("SELECT office FROM state").office, lost === "answer" ? id : null);
    s.lose = {};
    const again = s.office("office.db", ledger);
    await again.reminders.setDm(robin, true);
    assert.equal(again.id(), id);
    // The one from before the crash carries on too. It's the same office.
    await first.reminders.ready();
  }
});

test("an old office that's still running stops when the ledger belongs to another", async (t) => {
  const s = setup(t);
  const ledger = s.newLedger("ledger.db");
  const { reminders } = s.office("office.db", ledger);
  await reminders.setDm(robin, true);
  await reminders.set(robin, KEYS[0], when);
  ledger.db.run("UPDATE state SET office = 'another'");
  s.now = NINE;
  await reminders.tick().catch(() => {});
  assert.equal(s.sent(), 0);
  await assert.rejects(reminders.setDm(robin, true), CLOSED);
  s.now += DAY;
  await assert.rejects(reminders.tick(), CLOSED);
  assert.equal(s.sent(), 0);
});

test("a ledger that holds something but doesn't know whose it is accepts nobody", async (t) => {
  const fill = {
    entries: ({ ledger }) => ledger.record({ did: robin, kind: "dm", value: "off", version: [1, 1] }),
    closed: ({ ledger }) => ledger.finish({ did: robin, item: KEYS[0], channel: "dm", attempt: "a", restore: 1, status: "not sent" }),
  };
  for (const [table, add] of Object.entries(fill)) {
    const s = setup(t);
    const ledger = s.newLedger("ledger.db");
    add(ledger);
    assert.equal(contents(ledger.db, [table])[0].length, 1);
    await isClosed(s, s.office("office.db", ledger));
    assert.equal(ledger.db.get("SELECT office FROM state").office, null);
  }
});

test("the ledger only answers its own office, and only what an office can ask", (t) => {
  const s = setup(t);
  const { ledger } = s.newLedger("ledger.db");
  for (const nobody of [undefined, null, ""]) {
    assert.throws(() => ledger.meet(nobody));
    assert.deepEqual(ledger.ask(nobody, "state", []), { closed: true });
  }
  assert.equal(ledger.meet("one"), true);
  assert.equal(ledger.meet("one"), true);
  assert.equal(ledger.meet("two"), false);
  assert.deepEqual(ledger.ask("one", "state", []), { answer: { restore: 1, restoring: false } });
  assert.deepEqual(ledger.ask("two", "setSwitch", ["sending", true]), { closed: true });
  assert.equal(ledger.switches().sending.on, false);
  for (const name of ["meet", "ask", "constructor", "nothing"]) assert.throws(() => ledger.ask("one", name, []), /Not a question/);
});

test("on this computer, a ledger from before offices had IDs still works", async (t) => {
  const s = setup(t);
  const { ledger } = openLocalLedger({ now: () => s.now });
  ledger.record({ did: robin, kind: "dm", value: "off", version: [1, 1] });
  await s.office("office.db", { ledger }).reminders.ready();
});
