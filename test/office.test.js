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
  const senders = createFakeSenders({ people: PEOPLE, now: () => s.now });
  // `lose` says what goes wrong, by function: "question" never arrives,
  // "answer" arrives and works but we don't hear. A function runs before the
  // question arrives, and `{ after }` before the answer comes back.
  const lose = {};
  const unreliable = new Proxy(ledger, {
    get: (_, name, all) => name === "ask" ? async (...input) => ledger.ask.call(all, ...input) : async (...input) => {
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
      s.reminders = createReminders({ startOn: true, db: openDatabase(s.file), now: () => s.now, ledger: unreliable, senders, appUrl: "http://localhost:1" });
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
const LEAVING = { status: 503, code: "Leaving" };

// Without the note that an account was deleted, which has only a hash.
const CHOICES = "choices WHERE NOT (kind = 'reread' AND item = '')";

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
  for (const table of ["people", CHOICES, "reminders", "deliveries"]) assert.deepEqual(s.office(`SELECT * FROM ${table}`), [], table);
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
    // Once a deletion is saved here, they're told we'll finish it.
    await assert.rejects(change(s.reminders), name === "the account deleted" ? LEAVING : TRY_LATER, name);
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
    await assert.rejects(change(other.reminders), name === "the account deleted" ? LEAVING : TRY_LATER, name);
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

test("a deletion from before we saved who was leaving, settled late, leaves what they chose since", async (t) => {
  const s = setup(t);
  await s.ready();
  s.lose.record = "answer";
  await assert.rejects(s.reminders.forget(robin), LEAVING);
  s.fine();
  s.office("DELETE FROM leaving");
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
    for (const one of off) await s.reminders.setSwitch(one, false);
    s.now = NINE;
    await s.day();
    assert.deepEqual([s.sent(), s.status()], [0, ["pending"]], name);
    assert.equal(s.office("SELECT tries FROM deliveries")[0].tries, 0);
    await s.reminders.tick();
    assert.equal(s.reminders.nextDue(), null, "nothing to do until it's on again");
    for (const one of off) await s.reminders.setSwitch(one, true);
    assert.ok(s.reminders.nextDue() <= s.now);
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

test("a deleted letter's changed date is forgotten with it, and no other letter's is", async (t) => {
  const s = setup(t);
  await s.ready();
  const [kept, unreadable, newer, back, recent] = ["3kabcdefghij3", "3kabcdefghij4", "3kabcdefghij5", "3kabcdefghij6", "3kabcdefghij7"];
  const moved = { ...when, opensOn: "2027-06-29" };
  for (const letter of [KEY, kept, unreadable, newer, back, recent]) {
    await s.reminders.set(robin, letter, when);
    await s.reminders.set(robin, letter, moved);
  }
  const here = (letter) => s.office("SELECT kind FROM choices WHERE item = ? ORDER BY kind", letter).map(({ kind }) => kind);
  for (const letter of [KEY, newer, back]) await s.reminders.remove(robin, letter);
  await s.reminders.removeWaiting(robin, unreadable, moved);
  assert.deepEqual([KEY, kept, unreadable].map(here), [["date", "reminder"], ["date"], ["date", "reread"]]);

  // Until then, a tab that still has the letter can't bring it back.
  s.now += 61 * DAY;
  await s.reminders.settleChanges();
  await assert.rejects(s.reminders.set(robin, KEY, when, null), { code: "LetterChanged" });
  assert.deepEqual(here(KEY), ["date", "reminder"]);

  // Two that shouldn't happen: a date newer than the deletion, and a reminder that's back.
  s.office("UPDATE choices SET saved = ? WHERE item = ? AND kind = 'date' RETURNING 1", s.now, newer);
  s.office("INSERT INTO reminders (did, letter, opens_on, time_zone, send_at) SELECT did, ?, opens_on, time_zone, send_at FROM reminders WHERE letter = ? RETURNING 1", back, kept);
  await s.reminders.remove(robin, recent);
  s.now += 2 * DAY;
  await s.reminders.settleChanges();
  assert.deepEqual([KEY, kept, unreadable, newer, back].map(here), [[], ["date"], ["date"], ["date"], ["date"]]);
  assert.deepEqual(here(recent), ["date", "reminder"]);
});

test("a changed date stays if it, or the deletion, isn't settled, or someone else deleted that letter", async (t) => {
  for (const unsettled of ["date", "reminder", "someone else's"]) {
    const s = setup(t);
    await s.ready();
    await s.reminders.set(robin, KEY, { ...when, opensOn: "2027-06-29" });
    await s.reminders.removeWaiting(robin, KEY, { ...when, opensOn: "2027-06-29" });
    await s.reminders.remove(unsettled === "someone else's" ? sam : robin, KEY);
    s.now += 63 * DAY;
    // The daily job settles what's old before it tidies, so this is the last moment.
    s.lose.report = () => s.office("UPDATE choices SET noted = 0 WHERE item = ? AND kind = ? RETURNING 1", KEY, unsettled);
    await s.reminders.settleChanges();
    assert.equal(s.office("SELECT 1 FROM choices WHERE did = ? AND item = ? AND kind = 'date'", robin, KEY).length, 1, unsettled);
  }
});

test("a confirmation email needs sending to be on", async (t) => {
  const s = setup(t);
  await s.reminders.setSwitch("sending", false);
  await assert.rejects(s.reminders.setEmail(robin, "robin@example.com"), { status: 503 });
  assert.equal(s.senders.outbox().length, 0);
  await s.reminders.setSwitch("sending", true);
  await s.reminders.setEmail(robin, "robin@example.com");
  assert.equal(s.senders.outbox().length, 1);
});

test("a test letter asks the ledger too, and deleting it is nobody's choice", async (t) => {
  const s = setup(t);
  await s.reminders.setDm(robin, true);
  await s.reminders.addTest(robin, KEY, "UTC");
  await s.reminders.setSwitch("sending", false);
  s.now += TEST_DELAY;
  await s.reminders.tick();
  assert.equal(s.sent(), 0);
  await s.reminders.setSwitch("sending", true);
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
  assert.deepEqual(s.office(`SELECT * FROM ${CHOICES}`), []);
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

test("a new date settled after the old day: it waits for the new day, unless one went out", async (t) => {
  for (const outcome of ["pending", "sent", "unsure"]) {
    const s = setup(t);
    await s.ready();
    await s.email(robin, "robin@example.com");
    s.now = NINE - MINUTE;
    s.lose.record = "answer";
    // They asked just before it was due, and the ledger's answer was lost.
    await assert.rejects(s.reminders.set(robin, KEY, later), TRY_LATER);
    s.fine();
    s.now = NINE;
    s.restart();
    await s.reminders.tick();
    assert.deepEqual(s.status(), ["pending", "pending"]);
    s.reminders.close();
    const db = openDatabase(s.file);
    db.run("UPDATE deliveries SET status = 'reporting', outcome = ?, attempt = 'a', retry_at = ? WHERE channel = 'dm'", outcome, s.now);
    db.close();
    s.reminders = null;
    s.restart();
    await s.reminders.settleChanges();
    assert.equal(s.reminders.list(robin)[0].done, outcome !== "pending");
    await s.day();
    assert.equal(s.sent(), 0, outcome);
    await s.day();
    await s.day();
    // Not sent means the new day gets both. Otherwise, that was the reminder.
    assert.deepEqual([s.sent(), s.status()], outcome === "pending" ? [2, ["sent", "sent"]] : [0, [outcome, "off"]]);
  }
});

// Holds the ledger's next answer to `name` while `work` runs.
async function during(s, name, start, work) {
  let open;
  s.lose[name] = { after: () => { if (open) return; return new Promise((yes) => (open = yes)); } };
  const first = start();
  while (!open) await new Promise(setImmediate);
  await work();
  open();
  await first.catch((error) => assert.equal(error.status, 503));
  s.fine();
}
const later = { ...when, opensOn: "2027-07-02" };

test("a new date while a reminder is on its way out: it waits for the new day", async (t) => {
  for (const point of ["claim", "finish"]) {
    const s = setup(t);
    await s.ready();
    s.now = NINE;
    // The attempt stops before handing anything over.
    if (point === "finish") s.lose.claim = "answer";
    await during(s, point, () => s.reminders.tick(), async () => {
      // The reminder is done here, so this is a change that was asked for before.
      const [row] = s.office("SELECT * FROM office");
      const version = [row.restore, row.count + 1];
      s.ledger.record({ did: robin, item: KEY, kind: "date", value: later, version });
      await s.reminders.settleChanges();
    });
    await s.reminders.settleChanges();
    await s.day();
    assert.equal(s.sent(), 0, point);
    assert.equal(s.reminders.list(robin)[0].opensOn, later.opensOn);
    await s.day();
    await s.day();
    assert.deepEqual([s.sent(), s.status()], [1, ["sent"]], point);
  }
});

test("a late date change doesn't bring back what was turned off or taken away", async (t) => {
  const changes = {
    "its reminder turned off": (r) => r.turn(robin, KEY, { on: false, ...later }),
    "its reminder turned off, with no answer about the last try": (r) => r.turn(robin, KEY, { on: false, ...later }),
    "DMs turned off, then on": async (r) => { await r.setDm(robin, false); await r.setDm(robin, true); },
  };
  for (const [name, off] of Object.entries(changes)) {
    const s = setup(t);
    await s.ready();
    s.now = NINE - MINUTE;
    await during(s, "record", () => s.reminders.set(robin, KEY, later), async () => {
      s.now = NINE;
      const unanswered = name.includes("no answer");
      if (unanswered) { s.lose.claim = "answer"; s.lose.finish = "question"; }
      await s.reminders.tick();
      assert.deepEqual(s.status(), [unanswered ? "reporting" : "pending"]);
      delete s.lose.record;
      await off(s.reminders);
    });
    assert.equal(s.reminders.list(robin)[0].done, true, name);
    await s.reminders.settleChanges();
    for (let i = 0; i < 4; i++) await s.day();
    assert.equal(s.sent(), 0, name);
    assert.equal(s.reminders.list(robin)[0].done, true, name);
  }
  // Taken away while it was still waiting.
  const s = setup(t);
  await s.ready();
  await during(s, "record", () => s.reminders.set(robin, KEY, later), () => s.reminders.removeWaiting(robin, KEY, when));
  assert.deepEqual(s.reminders.list(robin), []);
  // Added again, but every reminder was turned off before the ledger answered.
  await during(s, "record", () => s.reminders.set(robin, KEY, when), () => s.reminders.setDm(robin, false));
  assert.deepEqual(s.reminders.list(robin), []);
});

test("a new date after a send with no clear answer: if it went out, that was the reminder", async (t) => {
  const s = setup(t);
  await s.ready();
  const { send, find } = s.senders.dm;
  s.now = NINE - MINUTE;
  await during(s, "record", () => s.reminders.set(robin, KEY, later), async () => {
    // The ledger has the new date, so make it allow the old one, as if the
    // question had arrived first.
    const { claim } = s.ledger;
    s.ledger.claim = () => ({ ok: true });
    s.senders.dm.send = async (message) => { await send(message); throw new Error("No answer"); };
    s.senders.dm.find = async () => null;
    s.now = NINE;
    await s.reminders.tick();
    s.ledger.claim = claim;
    assert.deepEqual([s.sent(), s.status()], [1, ["sending"]]);
  });
  assert.deepEqual([s.status(), s.reminders.list(robin)[0].done], [["stopping"], false]);
  s.senders.dm.find = find;
  s.now += 60 * MINUTE;
  await s.reminders.tick();
  assert.deepEqual([s.status(), s.reminders.list(robin)[0].done], [["sent"], true]);
  for (let i = 0; i < 4; i++) await s.day();
  assert.equal(s.sent(), 1);
});

test("turned on for a new day after the old one came: only the new day counts", async (t) => {
  const s = setup(t);
  await s.ready();
  await s.reminders.setSwitch("sending", false);
  s.now = NINE;
  await s.reminders.tick();
  assert.deepEqual(s.status(), ["pending"]);
  await s.reminders.setSwitch("sending", true);
  await s.reminders.turn(robin, KEY, { on: true, ...later });
  await s.day();
  assert.equal(s.sent(), 0);
  await s.day();
  await s.day();
  assert.deepEqual([s.sent(), s.status()], [1, ["sent"]]);
});

test("the new day comes before the old attempt is settled: it waits, then goes once or not at all", async (t) => {
  const JULY = NINE + 2 * DAY;
  // Whether the old attempt went out, and whether the ledger is still quiet on the new day.
  for (const went of [false, true])
    for (const quiet of [false, true]) {
      const s = setup(t);
      await s.ready();
      s.now = NINE;
      s.lose.finish = "question";
      if (!went) s.lose.claim = "answer";
      await s.reminders.tick();
      assert.deepEqual([s.sent(), s.status()], [went ? 1 : 0, ["reporting"]]);
      s.fine();
      if (quiet) s.lose.finish = "question";
      await s.reminders.turn(robin, KEY, { on: true, ...later });
      // Nothing runs until the new day: the computer slept, or the alarm was late.
      s.now = JULY;
      await s.reminders.tick();
      if (quiet) {
        assert.deepEqual([s.sent(), s.status()], [went ? 1 : 0, ["reporting"]]);
        // It looks again later, not over and over.
        assert.equal(s.reminders.nextDue(), JULY + 10 * MINUTE);
        s.fine();
        s.now = s.reminders.nextDue();
        await s.reminders.tick();
      }
      // Due straight away if there's still one to send.
      assert.equal(s.reminders.nextDue(), went ? null : JULY);
      await s.reminders.tick();
      assert.deepEqual([s.sent(), s.status(), s.reminders.nextDue()], [1, ["sent"], null]);
      await s.day();
      assert.equal(s.sent(), 1);
      assert.equal(s.ledger.report().unconfirmed, 0);
    }
});

test("the new day comes while an old attempt has no clear answer: it waits, and nothing goes twice", async (t) => {
  const s = setup(t);
  await s.ready();
  const { send } = s.senders.dm;
  // The message may have gone out, and looking for it finds nothing.
  s.senders.dm.send = async (message) => { await message.askLedger(); throw new Error("No answer"); };
  s.senders.dm.find = async () => null;
  s.now = NINE - MINUTE;
  await during(s, "record", () => s.reminders.set(robin, KEY, later), async () => {
    const { claim } = s.ledger;
    s.ledger.claim = () => ({ ok: true });
    s.now = NINE;
    await s.reminders.tick();
    s.ledger.claim = claim;
  });
  s.senders.dm.send = send;
  assert.deepEqual(s.status(), ["stopping"]);
  s.now = NINE + 2 * DAY;
  await s.reminders.tick();
  assert.deepEqual([s.status(), s.reminders.list(robin)[0].done], [["stopping"], false]);
  for (let i = 0; i < 4; i++) { s.now += DAY; await s.reminders.tick(); }
  assert.deepEqual([s.sent(), s.status(), s.reminders.list(robin)[0].done], [0, ["unsure"], true]);
});

test("turned off while it's due and still waiting: it counts, here and in the ledger", async (t) => {
  for (const wait of ["paused", "no answer", "refused"]) {
    const s = setup(t);
    await s.ready();
    s.now = NINE;
    const { send } = s.senders.dm;
    if (wait === "paused") await s.reminders.setSwitch("sending", false);
    if (wait === "no answer") { s.lose.claim = "answer"; s.lose.finish = "question"; }
    if (wait === "refused") s.senders.dm.send = async (message) => { await message.askLedger(); throw Object.assign(new Error("Busy"), { refused: true }); };
    await s.reminders.tick();
    assert.deepEqual(s.status(), [wait === "no answer" ? "reporting" : "pending"]);
    s.fine();
    s.senders.dm.send = send;
    // From a page left open since before it was due.
    await s.reminders.turn(robin, KEY, { on: false, ...when });
    assert.equal(s.ledger.look({ did: robin, item: KEY, kind: "reminder" }).value, "off");
    // Straight away, without asking the ledger about it again.
    assert.deepEqual(s.office("SELECT status, outcome FROM deliveries").map((d) => d.outcome ?? d.status), ["off"], wait);
    await s.reminders.setSwitch("sending", true);
    await s.day();
    assert.deepEqual([s.sent(), s.status(), s.reminders.nextDue()], [0, ["off"], null], wait);
    assert.equal(s.ledger.report().unconfirmed, 0);
  }
  // On can't be turned on once it's due, and off doesn't make a reminder of nothing.
  const due = setup(t);
  await due.ready();
  due.now = NINE;
  await due.reminders.turn(robin, KEY, { on: true, ...when });
  assert.equal(due.ledger.look({ did: robin, item: KEY, kind: "reminder" }), null);
  const s = setup(t);
  await s.reminders.setDm(robin, true);
  s.now = NINE;
  for (const on of [true, false]) await s.reminders.turn(robin, KEY, { on, ...when });
  assert.deepEqual([s.reminders.list(robin), s.ledger.look({ did: robin, item: KEY, kind: "reminder" })], [[], null]);
});

test("turned off while the ledger is being asked: that attempt stops", async (t) => {
  const s = setup(t);
  await s.ready();
  s.now = NINE;
  await during(s, "claim", () => s.reminders.tick(), () => s.reminders.turn(robin, KEY, { on: false, ...when }));
  await s.day();
  assert.deepEqual([s.sent(), s.status()], [0, ["off"]]);
});

test("turned off while the ledger is being asked, and the ledger never hears: that attempt still stops", async (t) => {
  const s = setup(t);
  await s.ready();
  s.now = NINE;
  await during(s, "claim", () => s.reminders.tick(), async () => {
    s.lose.record = "question";
    await assert.rejects(s.reminders.turn(robin, KEY, { on: false, ...when }), TRY_LATER);
  });
  assert.equal(s.sent(), 0);
});

test("turned off before it was ever added: it stays off, and doesn't come back if it's taken away", async (t) => {
  const s = setup(t);
  await s.reminders.setDm(robin, true);
  await s.reminders.turn(robin, KEY, { on: false, ...when });
  await s.reminders.set(robin, KEY, when);
  s.now = NINE;
  await s.day();
  assert.equal(s.sent(), 0);
  const gone = setup(t);
  await gone.ready();
  await during(gone, "record", () => gone.reminders.turn(robin, KEY, { on: false, ...when }), () => gone.reminders.removeWaiting(robin, KEY, when));
  assert.deepEqual(gone.reminders.list(robin), []);
});

test("a new day after one way failed for good: both ways start fresh", async (t) => {
  const s = setup(t);
  await s.ready();
  await s.email(robin, "robin@example.com");
  const { send } = s.senders.dm;
  s.now = NINE - MINUTE;
  await during(s, "record", () => s.reminders.set(robin, KEY, later), async () => {
    s.now = NINE;
    s.senders.dm.send = async () => { throw Object.assign(new Error("No"), { final: true, code: "Blocked" }); };
    await s.reminders.tick();
    assert.deepEqual(s.status(), ["failed", "pending"]);
  });
  s.senders.dm.send = send;
  for (let i = 0; i < 4; i++) await s.day();
  assert.deepEqual([s.sent(), s.status()], [2, ["sent", "sent"]]);
  // With DMs only, whether the ledger had the new date before the old one failed.
  for (const first of ["the date", "the failure"]) {
    const only = setup(t);
    await only.ready();
    const working = only.senders.dm.send;
    only.now = NINE - 1;
    let open;
    const held = new Promise((yes) => (open = yes));
    only.lose.record = first === "the date" ? { after: () => held } : () => held;
    const moving = only.reminders.set(robin, KEY, later);
    await new Promise(setImmediate);
    only.now = NINE;
    only.senders.dm.send = async (message) => {
      if (first === "the failure") await message.askLedger();
      throw Object.assign(new Error("No"), { final: true, code: "Blocked" });
    };
    await only.reminders.tick();
    assert.deepEqual(only.status(), ["failed"], first);
    open();
    await moving;
    only.fine();
    only.senders.dm.send = working;
    assert.deepEqual([only.status(), only.reminders.list(robin)[0].opensOn], [[], later.opensOn], first);
    await only.reminders.settleChanges();
    await only.day();
    assert.equal(only.sent(), 0);
    only.now = NINE + 2 * DAY;
    await only.reminders.tick();
    assert.deepEqual([only.sent(), only.status()], [1, ["sent"]], first);
  }
  // The same if the ledger only hears that it failed after the day moved.
  const slow = setup(t);
  await slow.ready();
  const { dm } = slow.senders;
  const real = dm.send;
  dm.send = async (message) => { await message.askLedger(); throw Object.assign(new Error("No"), { final: true, code: "Blocked" }); };
  slow.now = NINE;
  slow.lose.finish = "question";
  await slow.reminders.tick();
  assert.deepEqual(slow.status(), ["reporting"]);
  dm.send = real;
  await slow.reminders.turn(robin, KEY, { on: true, ...later });
  slow.fine();
  for (let i = 0; i < 4; i++) await slow.day();
  assert.deepEqual([slow.sent(), slow.status()], [1, ["sent"]]);
});

test("DM and email both on: one that's waiting doesn't hold up or repeat the other", async (t) => {
  const s = setup(t);
  await s.ready();
  await s.email(robin, "robin@example.com");
  const { send } = s.senders.dm;
  s.senders.dm.send = async (message) => { await message.askLedger(); throw Object.assign(new Error("Busy"), { refused: true }); };
  s.now = NINE;
  await s.reminders.tick();
  assert.deepEqual([s.sent(), s.status()], [1, ["pending", "sent"]]);
  s.senders.dm.send = send;
  await s.day();
  assert.deepEqual([s.sent(), s.status()], [2, ["sent", "sent"]]);
});

test("DM and email both on, and the day moved: both wait for the old DM, then go once or not at all", async (t) => {
  for (const went of [false, true]) {
    const s = setup(t);
    await s.ready();
    await s.email(robin, "robin@example.com");
    const { dm, email } = s.senders;
    const sends = { dm: dm.send, email: email.send };
    s.now = NINE;
    // The DM's result doesn't get through. The email is refused for now.
    email.send = async (message) => { await message.askLedger(); throw Object.assign(new Error("Busy"), { refused: true }); };
    if (!went) dm.send = async (message) => { await message.askLedger(); throw Object.assign(new Error("Busy"), { refused: true }); };
    const { finish } = s.ledger;
    s.ledger.finish = (input) => { if (input.channel === "dm") throw new Error("Lost"); return finish(input); };
    await s.reminders.tick();
    Object.assign(dm, { send: sends.dm });
    Object.assign(email, { send: sends.email });
    assert.deepEqual([s.sent(), s.status()], [went ? 1 : 0, ["reporting", "pending"]]);
    await s.reminders.turn(robin, KEY, { on: true, ...later });
    s.now = NINE + 2 * DAY;
    await s.reminders.tick();
    // If the DM went out, that was the reminder. We can't know yet.
    assert.equal(s.sent(), went ? 1 : 0);
    assert.ok(s.reminders.nextDue() === null ? went : s.reminders.nextDue() > s.now);
    s.ledger.finish = finish;
    await s.day();
    assert.deepEqual([s.sent(), s.status()], went ? [1, ["sent", "off"]] : [2, ["sent", "sent"]]);
  }
});

test("a choice made while the daily job turns off what has no version is kept", async (t) => {
  const s = setup(t);
  s.reminders.close();
  const db = openDatabase(s.file);
  for (const did of [robin, sam]) db.run("INSERT INTO people (did, delivery) VALUES (?, 0)", did);
  db.close();
  s.reminders = null;
  s.restart();
  const [first, second] = s.office("SELECT did FROM people WHERE delivery = 0").map((p) => p.did);
  await during(s, "record", () => s.reminders.settleChanges(), () => s.reminders.setDelivery(second, true));
  assert.deepEqual([first, second].map((did) => s.reminders.settings(did).delivery), [false, true]);
});

test("deleted between the two halves of turning a reminder on: nothing is left", async (t) => {
  const starts = {
    "turned on": [(s) => s.reminders.turn(robin, KEY, { on: false, ...when }), (s) => s.reminders.turn(robin, KEY, { on: true, ...when })],
    "added again": [(s) => s.reminders.remove(robin, KEY), (s) => s.reminders.set(robin, KEY, when)],
  };
  const deletions = { account: (s) => s.reminders.forget(robin), letter: (s) => s.reminders.remove(robin, KEY) };
  for (const [start, [before, on]] of Object.entries(starts))
    for (const [what, remove] of Object.entries(deletions))
      // While the first half is saved, while it's confirmed, and during the second.
      for (const [name, skip] of [["record", 0], ["confirm", 0], ["record", 1]]) {
        const s = setup(t);
        await s.ready();
        await before(s);
        let seen = 0;
        let open;
        s.lose[name] = { after: () => { if (seen++ === skip) return new Promise((yes) => (open = yes)); } };
        const first = on(s);
        while (!open) await new Promise(setImmediate);
        await remove(s);
        seen = 0;
        s.lose.record = () => { seen++; };
        open();
        await first;
        // The second half doesn't even start.
        if (!skip) assert.equal(seen, 0);
        s.fine();
        const where = `${start}, ${what}, ${name} ${skip}`;
        const empty = (again) => {
          assert.deepEqual(s.reminders.list(robin), [], where + again);
          if (what === "account")
            for (const table of [CHOICES, "reminders", "people"]) assert.deepEqual(s.office(`SELECT * FROM ${table}`), [], where + again);
        };
        empty("");
        s.now += 100 * DAY;
        await s.reminders.settleChanges();
        empty(" later");
        s.now = NINE;
        await s.reminders.tick();
        assert.equal(s.sent(), 0, where);
      }
});

test("a newer choice between the two halves of turning a reminder on wins", async (t) => {
  for (const name of ["record", "confirm"])
    for (const [newer, sent] of [[(r) => r.set(robin, KEY, later), 1], [(r) => r.turn(robin, KEY, { on: true, ...later }), 1], [(r) => r.turn(robin, KEY, { on: false, ...later }), 0]]) {
      const s = setup(t);
      await s.ready();
      await s.reminders.turn(robin, KEY, { on: false, ...when });
      await during(s, name, () => s.reminders.turn(robin, KEY, { on: true, ...when }), () => newer(s.reminders));
      await s.reminders.settleChanges();
      s.now = NINE;
      await s.day();
      assert.equal(s.sent(), 0, name);
      await s.day();
      await s.day();
      assert.equal(s.sent(), sent, name);
    }
});

test("settling an old deletion again leaves the agents connected since", async (t) => {
  const s = setup(t);
  await s.reminders.addAgent(robin, "Before");
  await s.reminders.forget(robin);
  assert.deepEqual(s.reminders.agents(robin), []);
  await s.reminders.setDm(robin, true);
  await s.reminders.addAgent(robin, "Since");
  // Someone else's change that only the ledger has.
  await s.reminders.setDelivery(sam, true);
  s.lose.record = "answer";
  await assert.rejects(s.reminders.setDelivery(sam, false), TRY_LATER);
  s.fine();
  for (let i = 0; i < 2; i++) await s.reminders.settleChanges();
  assert.equal(s.reminders.settings(sam).delivery, false);
  assert.deepEqual(s.reminders.agents(robin).map((a) => a.name), ["Since"]);
  assert.equal(s.reminders.settings(robin).dm, true);
});

test("a fresh \"on\" while the daily job looks at an old one is kept", async (t) => {
  const s = setup(t);
  s.lose.record = "question";
  await assert.rejects(s.reminders.setDm(robin, true), TRY_LATER);
  s.fine();
  s.now += 60 * MINUTE;
  await during(s, "look", () => s.reminders.settleChanges(), () => s.reminders.setDm(robin, true));
  assert.equal(s.reminders.settings(robin).dm, true);
  assert.equal(s.ledger.look({ did: robin, kind: "dm" }).value, "on");
});

test("a result is saved together with the note to confirm it, or not at all", async (t) => {
  const s = setup(t);
  await s.ready();
  s.now = NINE;
  s.reminders.close();
  const broken = openDatabase(s.file);
  broken.exec("CREATE TRIGGER broken BEFORE INSERT ON to_confirm WHEN NEW.name = 'confirmResult' BEGIN SELECT RAISE(ABORT, 'Stopped'); END;");
  broken.close();
  s.reminders = null;
  s.restart();
  await assert.rejects(s.reminders.tick());
  assert.deepEqual([s.sent(), s.status()], [1, ["reporting"]]);
  s.reminders.close();
  const mended = openDatabase(s.file);
  mended.exec("DROP TRIGGER broken");
  mended.close();
  s.reminders = null;
  s.restart();
  await s.reminders.tick();
  assert.deepEqual([s.sent(), s.status(), s.ledger.report().unconfirmed], [1, ["sent"], 0]);
});
