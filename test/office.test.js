import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLedger } from "../src/ledger.js";
import { openDatabase } from "../src/node-database.js";
import { PEOPLE } from "../src/people.js";
import { createReminders, TEST_DELAY } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";

// The main database (the office) and the ledger together, when one of them
// stops or an answer gets lost.
const [robin, sam] = PEOPLE.map((p) => p.did);
const KEY = "3kabcdefghij2";
const when = { opensOn: "2027-06-30", timeZone: "America/Los_Angeles" };
const NINE = Date.parse("2027-06-30T16:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
  const s = { now: Date.parse("2026-12-31T20:00:00Z"), file: join(dir, "office.db") };
  const ledgerDb = openDatabase(join(dir, "ledger.db"));
  const ledger = createLedger({ db: ledgerDb, now: () => s.now, key: "made-up key ".repeat(4) });
  for (const name of ["sending", "dms"]) ledger.setSwitch(name, true);
  const senders = createFakeSenders({ people: PEOPLE, now: () => s.now });
  // `lose` says what goes wrong, by function: "question" never arrives,
  // "answer" arrives and works but we don't hear. A function runs before the
  // question arrives, and `{ after }` before the answer comes back.
  const lose = {};
  const unreliable = new Proxy(ledger, {
    get: (_, name) => async (...input) => {
      const wrong = lose[name] ?? lose.all;
      if (typeof wrong === "function") await wrong(...input);
      if (wrong === "question") throw new Error("Lost");
      const answer = ledger[name](...input);
      if (wrong === "answer") throw new Error("Lost");
      await wrong?.after?.(...input);
      return structuredClone(answer);
    },
  });
  Object.assign(s, {
    ledger, ledgerDb, senders, lose,
    fine: () => { for (const name of Object.keys(lose)) delete lose[name]; },
    // Starts again with what was saved, as after a crash.
    restart() {
      s.reminders?.close();
      s.reminders = createReminders({ db: openDatabase(s.file), now: () => s.now, ledger: unreliable, senders, appUrl: "http://localhost:1" });
    },
    office(sql, ...values) {
      const db = openDatabase(s.file);
      try { return db.all(sql, ...values); } finally { db.close(); }
    },
    sent: () => senders.outbox().filter((m) => !m.key.startsWith("confirm/")).length,
    status: (did = robin) => s.reminders.list(did)[0]?.deliveries.map((d) => d.status),
    async ready() {
      await s.reminders.setDm(robin, true);
      await s.reminders.set(robin, KEY, when);
    },
    // Runs whatever is due, for a day.
    async day() {
      for (let i = 0; i < 24; i++) { await s.reminders.tick().catch(() => {}); s.now += 60 * MINUTE; }
    },
    async email(did, address) {
      await s.reminders.setEmail(did, address);
      s.reminders.confirmEmail(senders.outbox().at(-1).text.split("/#/confirm/")[1]);
    },
  });
  s.restart();
  t.after(() => { s.reminders.close(); ledgerDb.close(); rmSync(dir, { recursive: true }); });
  return s;
}
const TRY_LATER = { status: 503, code: "TryLater" };

test("when all goes well, both agree and nothing is left to confirm", async (t) => {
  const s = setup(t);
  await s.ready();
  await s.email(robin, "robin@example.com");
  await s.reminders.set(robin, KEY, { ...when, opensOn: "2027-07-01" });
  await s.reminders.set(robin, KEY, when);
  await s.reminders.turn(robin, KEY, { on: false, ...when });
  await s.reminders.turn(robin, KEY, { on: true, ...when });
  await s.reminders.setDelivery(robin, false);
  await s.reminders.setDelivery(robin, true);
  await s.reminders.set(robin, KEY, when);
  s.now = NINE;
  await s.reminders.tick();
  assert.deepEqual(s.status(), ["sent", "sent"]);
  await s.reminders.forget(robin);
  assert.equal(s.ledger.report().unconfirmed, 0);
  assert.deepEqual(s.office("SELECT * FROM to_confirm"), []);
  for (const table of ["people", "choices", "reminders", "deliveries"]) assert.deepEqual(s.office(`SELECT * FROM ${table}`), [], table);
});

test("half a change: the person is told, nothing is sent, and the daily job settles it", async (t) => {
  const later = { ...when, opensOn: "2027-07-02" };
  const changes = {
    "delivery off": [(r) => r.setDelivery(robin, false), (r) => assert.equal(r.settings(robin).delivery, false)],
    "DMs off": [(r) => r.setDm(robin, false), (r) => assert.equal(r.settings(robin).dm, false)],
    "a letter's reminder off": [(r) => r.turn(robin, KEY, { on: false, ...when }), (r) => assert.equal(r.list(robin)[0].done, true)],
    "a letter deleted": [(r) => r.remove(robin, KEY), (r) => assert.deepEqual(r.list(robin), [])],
    "a new date": [(r) => r.set(robin, KEY, later), (r) => assert.equal(r.list(robin)[0].opensOn, later.opensOn)],
    "the account deleted": [(r) => r.forget(robin), (r) => assert.deepEqual([r.settings(robin).chosen, r.list(robin)], [false, []])],
  };
  for (const [name, [change, settled]] of Object.entries(changes)) {
    // The ledger has it, but the office never heard.
    const s = setup(t);
    await s.ready();
    s.lose.record = "answer";
    await assert.rejects(change(s.reminders), TRY_LATER, name);
    s.fine();
    s.restart();
    s.now = NINE;
    await s.reminders.tick();
    assert.equal(s.sent(), 0, name);
    await s.reminders.settleChanges();
    settled(s.reminders);
    await s.reminders.settleChanges();
    assert.equal(s.ledger.report().unconfirmed, 0, name);
    await s.day();
    assert.equal(s.sent(), 0, name);

    // It never reached the ledger. The person was told, so it's as if they hadn't.
    const other = setup(t);
    await other.ready();
    other.lose.record = "question";
    await assert.rejects(change(other.reminders), TRY_LATER, name);
    other.fine();
    assert.deepEqual([other.reminders.settings(robin).dm, other.reminders.list(robin)[0].opensOn], [true, when.opensOn], name);
    await change(other.reminders);
    settled(other.reminders);
  }
});

test("half an \"on\" sends nothing, and the daily job turns it off unless both have it", async (t) => {
  const changes = {
    dm: [async () => {}, (r) => r.setDm(robin, true), (r) => r.settings(robin).dm],
    delivery: [async (s) => { await s.ready(); await s.reminders.setDelivery(robin, false); }, (r) => r.setDelivery(robin, true), (r) => r.settings(robin).delivery],
    reminder: [async (s) => { await s.ready(); await s.reminders.turn(robin, KEY, { on: false, ...when }); },
      (r) => r.turn(robin, KEY, { on: true, ...when }), (r) => !r.list(robin)[0].done],
  };
  for (const [name, [before, on, isOn]] of Object.entries(changes))
    for (const lost of ["question", "answer"]) {
      const s = setup(t);
      await before(s);
      s.lose.record = lost;
      await assert.rejects(on(s.reminders), TRY_LATER, name);
      s.fine();
      assert.equal(isOn(s.reminders), true, name);
      if (name !== "reminder") await s.reminders.set(robin, KEY, when);
      s.restart();
      s.now = NINE;
      await s.reminders.tick();
      // If only the answer was lost, they do agree.
      const agree = lost === "answer";
      assert.equal(s.sent(), agree ? 1 : 0, `${name}, ${lost}`);
      await s.reminders.settleChanges();
      if (name !== "reminder") assert.equal(isOn(s.reminders), agree, name); // That one is done by now.
      await s.day();
      assert.equal(s.sent(), agree ? 1 : 0, name);
      assert.equal(s.ledger.report().unconfirmed, 0);

      // Trying again works.
      const again = setup(t);
      await before(again);
      again.lose.record = lost;
      await assert.rejects(on(again.reminders), TRY_LATER);
      again.fine();
      await on(again.reminders);
      await again.reminders.set(robin, KEY, when);
      again.now = NINE;
      await again.reminders.tick();
      assert.equal(again.sent(), 1, name);
    }
});

test("half a new email address: the old one isn't used, and the person is asked again", async (t) => {
  const s = setup(t);
  await s.email(robin, "robin@example.com");
  await s.reminders.set(robin, KEY, when);
  s.lose.record = "answer";
  await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), TRY_LATER);
  s.fine();
  s.now = NINE;
  await s.reminders.tick();
  assert.equal(s.sent(), 0);
  await s.reminders.settleChanges();
  assert.equal(s.reminders.settings(robin).email, null);
  await s.day();
  assert.equal(s.sent(), 0);
});

test("a deletion that's settled late leaves what they chose since", async (t) => {
  const s = setup(t);
  await s.ready();
  s.lose.record = "answer";
  await assert.rejects(s.reminders.forget(robin), TRY_LATER);
  s.fine();
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, "3kabcdefghij3", when);
  await s.reminders.settleChanges();
  assert.equal(s.reminders.settings(robin).dm, true);
  assert.deepEqual(s.reminders.list(robin).map((r) => r.letter), ["3kabcdefghij3"]);
  s.now = NINE;
  await s.reminders.tick();
  assert.deepEqual(s.senders.outbox().map((m) => m.key), [`${robin}/3kabcdefghij3/dm`]);
});

test("the order people ask in counts, even if the ledger answers in another", async (t) => {
  const s = setup(t);
  await s.ready();
  const gates = [];
  s.lose.record = () => new Promise((open) => gates.push(open));
  const changes = [s.reminders.setDelivery(robin, false), s.reminders.setDelivery(robin, true), s.reminders.setDelivery(robin, false)];
  while (gates.length < 3) await new Promise(setImmediate);
  for (const open of gates.reverse()) { open(); await new Promise(setImmediate); }
  await Promise.all(changes);
  s.fine();
  assert.equal(s.reminders.settings(robin).delivery, false);
  assert.equal(s.ledger.look({ did: robin, kind: "delivery" }).value, "off");

  // A new date that's still on its way can't bring back a deleted letter.
  await s.reminders.setDelivery(robin, true);
  await s.reminders.set(robin, KEY, when);
  s.lose.record = ({ kind }) => kind === "date" && new Promise((open) => gates.push(open));
  gates.length = 0;
  const moved = s.reminders.set(robin, KEY, { ...when, opensOn: "2027-07-02" });
  while (!gates.length) await new Promise(setImmediate);
  await s.reminders.remove(robin, KEY);
  gates[0]();
  await moved;
  assert.deepEqual(s.reminders.list(robin), []);
});

test("when a claim's question or answer is lost, it's closed first, then sent once", async (t) => {
  for (const claim of ["question", "answer"])
    for (const finish of [undefined, "question", "answer"])
      for (const crash of [false, true]) {
        const s = setup(t);
        await s.ready();
        s.now = NINE;
        Object.assign(s.lose, { claim, finish });
        await s.reminders.tick();
        assert.deepEqual([s.sent(), s.status()], [0, [finish ? "reporting" : "pending"]]);
        assert.ok(s.reminders.nextDue() > s.now, "it waits before trying again");
        // No new attempt starts before the ledger has closed this one.
        delete s.lose.claim;
        if (crash) s.restart();
        s.now += 30 * MINUTE;
        await s.reminders.tick();
        assert.equal(s.sent(), finish ? 0 : 1);
        s.fine();
        await s.day();
        assert.deepEqual([s.sent(), s.status()], [1, ["sent"]], `${claim}, ${finish}, ${crash}`);
        assert.equal(s.ledger.report().unconfirmed, 0);
      }
});

test("a question that reaches the ledger late can't start anything", async (t) => {
  const s = setup(t);
  await s.ready();
  s.now = NINE;
  let asked;
  s.lose.claim = (input) => { asked = input; throw new Error("Slow"); };
  await s.reminders.tick();
  s.fine();
  assert.deepEqual(s.ledger.claim(asked), { ok: false, why: "closed" });
  await s.day();
  assert.equal(s.sent(), 1);
});

test("a result isn't lost or sent again when the ledger or the office stops", async (t) => {
  for (const finish of ["question", "answer"])
    for (const crash of [false, true]) {
      const s = setup(t);
      await s.ready();
      s.now = NINE;
      s.lose.finish = finish;
      await s.reminders.tick();
      assert.deepEqual([s.sent(), s.status()], [1, ["reporting"]]);
      // The service forgets it too, so only what we saved can tell.
      s.senders.clear();
      if (crash) s.restart();
      s.fine();
      await s.day();
      assert.deepEqual([s.sent(), s.status(), s.reminders.totals().sent_dm], [0, ["sent"], 1]);
      assert.equal(s.ledger.result({ did: robin, item: KEY, channel: "dm" }).status, "sent");
      assert.equal(s.ledger.report().unconfirmed, 0);
    }
});

test("a crash at any point during a send never leads to a second one", async (t) => {
  for (const point of ["before asking", "after the yes", "after sending"]) {
    const s = setup(t);
    await s.ready();
    s.now = NINE;
    const { send } = s.senders.dm;
    let reached;
    const there = new Promise((yes) => (reached = yes));
    const forever = new Promise(() => {});
    s.senders.dm.send = async (message) => {
      if (point === "after the yes") await message.askLedger();
      if (point === "after sending") await send(message);
      reached();
      await forever;
    };
    s.reminders.tick();
    await there;
    s.restart();
    s.senders.dm.send = send;
    await s.reminders.start();
    await s.day();
    assert.equal(s.sent(), point === "after sending" ? 1 : 0, point);
    assert.deepEqual(s.status(), [point === "after sending" ? "sent" : "unsure"], point);
    assert.equal(s.ledger.report().unconfirmed, 0, point);
  }
});

test("turned off and on again while the ledger answers: that attempt stops", async (t) => {
  for (const [name, flip] of Object.entries({
    dm: async (r) => { await r.setDm(robin, false); await r.setDm(robin, true); },
    delivery: async (r) => { await r.setDelivery(robin, false); await r.setDelivery(robin, true); },
    "the letter": (r) => r.remove(robin, KEY),
    "the account": async (r) => { await r.forget(robin); await r.setDm(robin, true); },
  })) {
    const s = setup(t);
    await s.ready();
    s.now = NINE;
    const { dm } = s.senders;
    const { send } = dm;
    // The ledger says yes, then the person changes their mind before we hear it.
    dm.send = (message) => send({ ...message, async askLedger() {
      const { claim } = s.ledger;
      s.ledger.claim = (...input) => { const answer = claim(...input); changing = flip(s.reminders); return answer; };
      let changing;
      try { await message.askLedger(); } finally { s.ledger.claim = claim; await changing; }
    } });
    await s.reminders.tick();
    dm.send = send;
    await s.day();
    assert.equal(s.sent(), 0, name);
    await s.reminders.settleChanges();
    assert.equal(s.ledger.report().unconfirmed, 0, name);
  }
});

test("while sending is paused, reminders wait without asking over and over, and aren't lost", async (t) => {
  for (const [name, off] of [["sending", ["sending"]], ["DMs", ["dms"]]]) {
    const s = setup(t);
    await s.ready();
    for (const one of off) s.ledger.setSwitch(one, false);
    s.now = NINE;
    await s.day();
    assert.deepEqual([s.sent(), s.status()], [0, ["pending"]], name);
    assert.equal(s.office("SELECT tries FROM deliveries")[0].tries, 0);
    await s.reminders.tick();
    assert.ok(s.reminders.nextDue() > s.now);
    for (const one of off) s.ledger.setSwitch(one, true);
    await s.day();
    assert.equal(s.sent(), 1, name);
  }
});

test("if the office has forgotten a send, the ledger's word is enough", async (t) => {
  for (const [known, expected] of [["sent", "sent"], ["unsure", "unsure"], ["trying", "unsure"]]) {
    const s = setup(t);
    await s.ready();
    s.now = NINE;
    await s.reminders.tick();
    s.reminders.close();
    const db = openDatabase(s.file);
    db.run("UPDATE deliveries SET status = 'pending', attempt = NULL, next_try = 0");
    db.close();
    s.ledgerDb.run("UPDATE sends SET status = ?, confirmed = NULL", known);
    s.reminders = null;
    s.restart();
    await s.day();
    assert.deepEqual([s.sent(), s.status()], [1, [expected]], known);
    assert.equal(s.ledger.report().unconfirmed, 0);
  }
});

test("an office from before a restore answers nothing, changes nothing and sends nothing", async (t) => {
  for (const sql of ["UPDATE state SET restore = 2", "UPDATE state SET restoring = 1"])
    for (const restarted of [true, false]) {
      const s = setup(t);
      await s.ready();
      s.ledgerDb.run(sql);
      if (restarted) {
        s.restart();
        await assert.rejects(s.reminders.ready(), TRY_LATER);
        await assert.rejects(s.reminders.setDm(sam, true), TRY_LATER);
        await assert.rejects(s.reminders.settleChanges(), TRY_LATER);
        await assert.rejects(s.reminders.start(), TRY_LATER);
      }
      s.now = NINE;
      await s.day();
      assert.equal(s.sent(), 0);
    }
  // And one that can't reach the ledger at all.
  const s = setup(t);
  await s.ready();
  s.restart();
  s.lose.all = "question";
  await assert.rejects(s.reminders.ready(), TRY_LATER);
  s.now = NINE;
  await s.day();
  assert.equal(s.sent(), 0);
  s.fine();
  await s.day();
  assert.equal(s.sent(), 1);
});

test("a letter that was deleted or moved, then added again, gets one reminder on the right day", async (t) => {
  const s = setup(t);
  await s.ready();
  await s.reminders.set(robin, KEY, { ...when, opensOn: "2027-05-01" });
  await s.reminders.remove(robin, KEY);
  await s.reminders.set(robin, KEY, when);
  s.now = NINE - 1;
  await s.reminders.tick();
  assert.equal(s.sent(), 0);
  s.now = NINE;
  await s.day();
  assert.equal(s.sent(), 1);
});

test("day 90: choices the ledger has let go of still count", async (t) => {
  const s = setup(t);
  await s.ready();
  await s.reminders.set(robin, KEY, { ...when, opensOn: "2027-06-29" });
  await s.reminders.set(robin, KEY, when);
  s.now += 90 * DAY;
  await s.reminders.settleChanges();
  assert.equal(s.ledger.look({ did: robin, kind: "dm" }), null);
  s.now = NINE;
  await s.reminders.tick();
  assert.equal(s.sent(), 1);
});

test("a deleted letter's key is forgotten once the ledger has forgotten it", async (t) => {
  const s = setup(t);
  await s.ready();
  await s.reminders.remove(robin, KEY);
  const here = () => s.office("SELECT 1 FROM choices WHERE item = ?", KEY).length;
  await s.reminders.settleChanges();
  assert.equal(here(), 1);
  s.now += 62 * DAY;
  await s.reminders.settleChanges();
  assert.equal(here(), 0);
});

test("a confirmation email needs sending to be on", async (t) => {
  const s = setup(t);
  s.ledger.setSwitch("sending", false);
  await assert.rejects(s.reminders.setEmail(robin, "robin@example.com"), { status: 503 });
  assert.equal(s.senders.outbox().length, 0);
  s.ledger.setSwitch("sending", true);
  await s.reminders.setEmail(robin, "robin@example.com");
  assert.equal(s.senders.outbox().length, 1);
});

test("a test letter asks the ledger too, and deleting it is nobody's choice", async (t) => {
  const s = setup(t);
  await s.reminders.setDm(robin, true);
  await s.reminders.addTest(robin, KEY, "UTC");
  s.ledger.setSwitch("sending", false);
  s.now += TEST_DELAY;
  await s.reminders.tick();
  assert.equal(s.sent(), 0);
  s.ledger.setSwitch("sending", true);
  await s.day();
  assert.equal(s.sent(), 1);
  await s.reminders.remove(robin, KEY);
  assert.equal(s.ledger.look({ did: robin, item: KEY, kind: "reminder" }), null);
});

test("an older change that hears back late can't undo a newer one", async (t) => {
  const s = setup(t);
  await s.ready();
  let open;
  const late = async (work) => {
    s.lose.record = { after: ({ value }) => value === "off" && new Promise((yes) => (open = yes)) };
    const older = s.reminders.setDelivery(robin, false);
    while (!open) await new Promise(setImmediate);
    await work();
    open();
    open = undefined;
    await older;
  };
  await late(() => s.reminders.setDelivery(robin, true));
  assert.equal(s.reminders.settings(robin).delivery, true);
  await late(() => s.reminders.forget(robin));
  assert.equal(s.reminders.settings(robin).chosen, false);
  assert.deepEqual(s.office("SELECT * FROM choices"), []);
});

test("the daily job leaves alone what already agrees, and what was deleted or turned off since", async (t) => {
  const s = setup(t);
  await s.ready();
  await s.email(robin, "robin@example.com");
  const later = { ...when, opensOn: "2027-07-02" };
  const losingTheDate = async (change) => {
    s.lose.record = { after: ({ kind }) => { if (kind === "date") throw new Error("Lost"); } };
    await assert.rejects(change, TRY_LATER);
    s.fine();
  };
  await losingTheDate(s.reminders.set(robin, KEY, later));
  await s.reminders.remove(robin, KEY);
  const other = "3kabcdefghij3";
  await s.reminders.set(robin, other, when);
  await s.reminders.turn(robin, other, { on: false, ...when });
  await losingTheDate(s.reminders.turn(robin, other, { on: true, ...later }));
  await s.reminders.turn(robin, other, { on: false, ...when });
  await s.reminders.settleChanges();
  assert.deepEqual(s.reminders.list(robin).map((r) => [r.letter, r.done]), [[other, true]]);
  assert.equal(s.reminders.settings(robin).emailConfirmed, true);
});

test("turning a letter's reminder back on tells the ledger its date", async (t) => {
  const s = setup(t);
  await s.ready();
  const later = { ...when, opensOn: "2027-07-02" };
  await s.reminders.turn(robin, KEY, { on: false, ...when });
  await s.reminders.turn(robin, KEY, { on: true, ...later });
  assert.deepEqual(s.ledger.look({ did: robin, item: KEY, kind: "date" }).value, later);
});

// Someone the service turns away the first time, after the ledger said yes.
const refusedOnce = (s) => {
  const { send } = s.senders.dm;
  s.senders.dm.send = async (message) => {
    s.senders.dm.send = send;
    await message.askLedger();
    throw Object.assign(new Error(), { refused: true, code: "Busy" });
  };
};

test("a clear refusal is tried again, once the ledger has heard about it", async (t) => {
  const s = setup(t);
  await s.ready();
  s.now = NINE;
  refusedOnce(s);
  await s.reminders.tick();
  assert.equal(s.ledger.result({ did: robin, item: KEY, channel: "dm" }).status, "not sent");
  await s.day();
  assert.deepEqual([s.sent(), s.status()], [1, ["sent"]]);

  // Turned off and on again before the ledger heard: it isn't tried again.
  const off = setup(t);
  await off.ready();
  off.now = NINE;
  refusedOnce(off);
  off.lose.finish = "question";
  await off.reminders.tick();
  off.fine();
  await off.reminders.setDm(robin, false);
  await off.reminders.setDm(robin, true);
  await off.day();
  assert.deepEqual([off.sent(), off.status()], [0, ["off"]]);

  // A restore started meanwhile, so the ledger won't save it: no new attempt.
  const restored = setup(t);
  await restored.ready();
  restored.now = NINE;
  refusedOnce(restored);
  restored.lose.finish = () => { restored.ledgerDb.run("UPDATE state SET restore = 2"); };
  await restored.reminders.tick();
  assert.deepEqual(restored.status(), ["reporting"]);
});

test("saving the same choice again while the ledger answers only delays the reminder", async (t) => {
  const s = setup(t);
  await s.ready();
  s.now = NINE;
  s.lose.claim = { after: () => s.reminders.setDm(robin, true) };
  await s.reminders.tick();
  assert.deepEqual([s.sent(), s.status()], [0, ["pending"]]);
  s.fine();
  await s.day();
  assert.equal(s.sent(), 1);
});

test("a new date settled after the old day: nothing more goes out if one was tried", async (t) => {
  const s = setup(t);
  await s.ready();
  await s.email(robin, "robin@example.com");
  s.now = NINE - MINUTE;
  s.lose.record = "answer";
  // They asked just before it was due, and the ledger's answer was lost.
  await assert.rejects(s.reminders.set(robin, KEY, { ...when, opensOn: "2027-07-02" }), TRY_LATER);
  s.fine();
  s.now = NINE;
  s.restart();
  await s.reminders.tick();
  assert.deepEqual(s.status(), ["pending", "pending"]);
  s.reminders.close();
  const db = openDatabase(s.file);
  db.run("UPDATE deliveries SET status = 'reporting', outcome = 'pending', attempt = 'a', retry_at = ? WHERE channel = 'dm'", s.now);
  db.close();
  s.reminders = null;
  s.restart();
  await s.reminders.settleChanges();
  await s.day();
  assert.deepEqual([s.sent(), s.status()], [0, ["off", "off"]]);
});
