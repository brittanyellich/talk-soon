import assert from "node:assert/strict";
import test from "node:test";
import { createLedger, HOLD_FOR } from "../src/ledger.js";
import { openDatabase } from "../src/node-database.js";
import { PEOPLE } from "../src/people.js";
import { createReminders } from "../src/reminders.js";
import { isUnused, prepareSchema } from "../src/schema.js";
import { createFakeSenders } from "../src/senders.js";
import { createPretendSignIn } from "../src/pretend.js";
import { startApp } from "../src/server.js";
import { askForReminder } from "../src/shared/letters.js";

// The main database (the office) is lost for good, and we name a new, empty one
// to take its place. The ledger still has what people turned off and what was
// sent, so none of that may be undone.
const robin = PEOPLE[0].did;
const zone = "America/Los_Angeles";
const day = (opensOn, timeZone = zone) => ({ opensOn, timeZone });
const [june, july, august] = [day("2027-06-30"), day("2027-07-31"), day("2027-08-31")];
const nine = ({ opensOn }) => Date.parse(`${opensOn}T16:00:00Z`);
const DAY = 24 * 60 * 60_000;
const [LETTER, OTHER] = ["3kabcdefghij2", "3kabcdefghij3"];
const CLOSED = { status: 503, message: /closed while we fix something/ };
const CHANGED = { code: "LetterChanged" };
const TABLES = ["entries", "sends", "closed", "switches", "state"];

function setup(t) {
  const s = { now: Date.parse("2027-01-04T20:00:00Z"), logs: [], open: [], names: {}, force: undefined, reopen: undefined };
  const now = () => s.now;
  s.senders = createFakeSenders({ people: PEOPLE, now });
  const ledgerDb = openDatabase();
  s.open.push(ledgerDb);
  s.ledger = createLedger({ db: ledgerDb, now, key: "made-up key ".repeat(4), forceOff: () => s.force, reopenWith: () => s.reopen });
  s.ledgerDb = ledgerDb;
  s.saved = () => TABLES.map((table) => ledgerDb.all(`SELECT * FROM ${table}`));
  // `lose` can lose a question on its way, or the answer on its way back.
  const call = (name) => async (...input) => {
    const about = name === "ask" ? input[1] : name;
    if (s.lose?.(about, "question")) throw new Error("Lost");
    const answer = structuredClone(s.ledger[name](...input));
    if (s.lose?.(about, "answer")) throw new Error("Lost");
    await s.slow?.(about);
    return answer;
  };
  s.office = (db = openDatabase()) => {
    s.open.push(db);
    const reminders = createReminders({ db, now, ledger: { meet: call("meet"), ask: call("ask") }, senders: s.senders, forceOff: () => s.force, appUrl: "http://localhost:1", log: (line) => s.logs.push(line) });
    return { db, reminders, id: () => db.get("SELECT id FROM office").id };
  };
  s.turnOn = async ({ reminders }) => {
    for (const name of ["sending", "dms"]) assert.equal((await reminders.setSwitch(name, true)).on, true, name);
  };
  // What we do by hand, apart from finding out that the old one is really gone.
  s.replace = async () => {
    const office = s.office();
    s.force = "sending";
    await assert.rejects(office.reminders.ready(), CLOSED);
    s.reopen = office.id();
    await office.reminders.ready();
    s.reopen = s.force = undefined;
    return office;
  };
  // Then a day goes by, and we turn sending on.
  s.carryOn = async (office) => {
    s.now += HOLD_FOR;
    await s.turnOn(office);
  };
  // What the app does when the person is back: it signs in, they choose DMs
  // again, and it adds the letters it finds. `read` is the letter as it is now.
  s.back = async ({ reminders }) => {
    await reminders.remember(robin);
    await reminders.setDm(robin, true);
  };
  s.add = ({ reminders }, when, { letter = LETTER, read = async () => when, name = "set" } = {}) =>
    askForReminder(when, { read, ask: ({ version = null, ...rest }) =>
      name === "set" ? reminders.set(robin, letter, rest, version) : reminders.turn(robin, letter, { on: true, ...rest }, version) });
  s.list = ({ reminders }) => reminders.list(robin).map(({ letter, opensOn, done }) => [letter, done ? "off" : opensOn]);
  s.deliveries = ({ db }) => db.all("SELECT status FROM deliveries ORDER BY letter").map(({ status }) => status);
  s.goTo = async (office, when, tries = 3) => {
    s.now = Math.max(s.now, nine(when));
    for (let i = 0; i < tries; i++) {
      await office.reminders.tick();
      await office.reminders.settleChanges();
      s.now += DAY;
    }
  };
  s.sent = () => s.senders.outbox().length;
  t.after(() => { for (const db of new Set(s.open)) db.close(); });
  return s;
}
// Holds the ledger's next answer to this, until `go`. `lookAll` is about what it
// still has.
function holdAnswer(s, question = "lookAll") {
  const held = {};
  held.started = new Promise((started) => {
    s.slow = (about) => {
      if (about !== question) return;
      s.slow = undefined;
      started();
      return new Promise((go) => (held.go = go));
    };
  });
  return held;
}
// Everything saved that says who someone is.
const about = (did, { db }) => db.all("SELECT name FROM sqlite_schema WHERE type = 'table'").flatMap(({ name }) =>
  db.all(`SELECT * FROM "${name}"`).filter((row) => Object.values(row).some((value) => String(value).includes(did))).map((row) => ({ table: name, ...row })));
// One that's been in use, with everything on.
async function inUse(t) {
  const s = setup(t);
  const first = s.office();
  await first.reminders.ready();
  await s.turnOn(first);
  await s.back(first);
  return { s, first };
}

test("naming the new office opens the site, with everything off", async (t) => {
  const { s, first } = await inUse(t);
  await first.reminders.set(robin, LETTER, june);
  await first.reminders.turn(robin, LETTER, { on: false, ...june });
  const before = s.saved();
  const second = await s.replace();
  const [entries, sends, closed, switches, [state]] = s.saved();
  assert.deepEqual([entries, sends, closed], before.slice(0, 3), "nothing was deleted");
  assert.ok(switches.every(({ is_on }) => is_on === 0));
  for (const [i, { name, number }] of switches.entries()) assert.ok(number > (before[3][i]?.number ?? 0), name);
  assert.deepEqual([state.office, state.restore, state.reopened], [second.id(), 2, s.now]);
  assert.deepEqual({ ...second.db.get("SELECT accepted, restore FROM office") }, { accepted: 1, restore: 2 });
  await assert.rejects(first.reminders.setDm(robin, true), CLOSED);
});

test("if anything isn't right, the ledger changes nothing", async (t) => {
  const { s } = await inUse(t);
  const second = s.office();
  s.force = "sending";
  await assert.rejects(second.reminders.ready(), CLOSED);
  const id = second.id();
  s.ledger.switches(); // FORCE_OFF is saved as a pause by now.
  const before = s.saved();
  const good = { force: "sending", reopen: id, empty: true };
  const meet = ({ force, reopen, empty, restoring = 0 }) => {
    Object.assign(s, { force, reopen });
    s.ledgerDb.run("UPDATE state SET restoring = ?", restoring);
    const answer = s.ledger.meet(id, empty === undefined ? undefined : { empty });
    s.ledgerDb.run("UPDATE state SET restoring = 0");
    return answer;
  };
  for (const wrong of [
    { reopen: undefined }, { reopen: "" }, { reopen: " " }, { reopen: ` ${id}` }, { reopen: `${id}\n` }, { reopen: id.toUpperCase() }, { reopen: "yes" }, { reopen: "*" },
    { force: undefined }, { force: "dms" }, { force: "dms,agents" }, { restoring: 1 },
    { empty: false }, { empty: undefined }, { empty: "yes" }, { empty: 1 },
  ]) {
    assert.equal(meet({ ...good, ...wrong }), false, JSON.stringify(wrong));
    assert.deepEqual(s.saved(), before, JSON.stringify(wrong));
  }
  assert.equal(meet(good), true);
});

test("a binding that's wrong by mistake changes nothing, and putting it back is enough", async (t) => {
  const { s, first } = await inUse(t);
  await first.reminders.set(robin, LETTER, june);
  const before = s.saved();
  const empty = s.office();
  for (let i = 0; i < 3; i++) {
    await assert.rejects(empty.reminders.ready(), CLOSED);
    await assert.rejects(empty.reminders.tick(), CLOSED);
    await assert.rejects(empty.reminders.settleChanges(), CLOSED);
    await assert.rejects(empty.reminders.remember(robin), CLOSED);
  }
  assert.deepEqual(s.saved(), before);
  const again = s.office(first.db);
  await again.reminders.ready();
  assert.deepEqual(s.list(again), [[LETTER, "2027-06-30"]]);
  await s.goTo(again, june);
  assert.equal(s.sent(), 1);
});

test("once it's in, the setting does nothing, and nobody else gets in", async (t) => {
  const { s, first } = await inUse(t);
  const second = await s.replace();
  Object.assign(s, { reopen: second.id(), force: "sending" });
  const before = s.saved();
  await s.office(second.db).reminders.ready(); // Started again, with both still set.
  assert.equal(s.ledger.meet(second.id(), { empty: true }), true);
  assert.deepEqual(s.saved(), before);
  const third = s.office();
  await assert.rejects(third.reminders.ready(), CLOSED);
  // The old one comes back. It isn't empty, so naming it doesn't help either.
  s.reopen = first.id();
  await assert.rejects(s.office(first.db).reminders.ready(), CLOSED);
  assert.deepEqual(s.saved(), before);
  // If the second is lost too, it all works once more.
  s.reopen = third.id();
  await third.reminders.ready();
  assert.equal(s.saved()[4][0].restore, 3);
  await assert.rejects(s.office(second.db).reminders.setDm(robin, true), CLOSED);
});

test("stopping anywhere along the way: it tries again, and it only counts once", async (t) => {
  for (const about of ["meet", "state", "switches"]) for (const part of ["question", "answer"]) {
    const { s } = await inUse(t);
    const second = s.office();
    s.force = "sending";
    await assert.rejects(second.reminders.ready(), CLOSED);
    s.reopen = second.id();
    s.lose = (name, lost) => name === about && lost === part;
    await assert.rejects(second.reminders.ready(), { status: 503 }, `${about} ${part}`);
    s.lose = undefined;
    const again = s.office(second.db);
    await again.reminders.ready();
    assert.equal(s.saved()[4][0].restore, 2, `${about} ${part}`);
    assert.equal(second.db.get("SELECT restore FROM office").restore, 2);
  }
});

test("the new office says which one it is, once a day", async (t) => {
  const { s } = await inUse(t);
  assert.deepEqual(s.logs, []);
  const second = s.office();
  for (let i = 0; i < 5; i++) await assert.rejects(second.reminders.ready(), CLOSED);
  const line = `This ledger belongs to another office. This one is new and empty: ${second.id()}`;
  assert.deepEqual(s.logs, [line]);
  s.now += DAY + 1;
  await assert.rejects(s.office(second.db).reminders.ready(), CLOSED);
  assert.deepEqual(s.logs, [line, line]);
});

// It looks at the tables that are there, so a new one counts without anyone
// remembering to add it. Only these three are left out.
test("one row in any table means the office isn't new", (t) => {
  const fresh = () => {
    const db = openDatabase();
    t.after(() => db.close());
    prepareSchema(db);
    return db;
  };
  const tables = fresh().all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map(({ name }) => name);
  assert.ok(tables.length > 10);
  const fill = (db, table) => {
    const columns = db.all(`SELECT name, type, pk, "notnull" AS needed FROM pragma_table_info('${table}')`).filter(({ needed, pk }) => needed || pk);
    db.run(`INSERT INTO "${table}" (${columns.map(({ name }) => name).join()}) VALUES (${columns.map(() => "?").join()})`,
      ...columns.map(({ type }) => (type === "TEXT" ? "x" : 1000)));
  };
  const ignored = [];
  for (const table of tables) {
    const db = fresh();
    assert.equal(isUnused(db), true);
    if (table === "office") continue;
    fill(db, table);
    if (isUnused(db)) ignored.push(table);
  }
  assert.deepEqual(ignored.sort(), ["schema_steps", "times"]);
  for (const column of ["restore", "count", "accepted"]) {
    const db = fresh();
    db.run(`UPDATE office SET ${column} = 1`);
    assert.equal(isUnused(db), false, column);
  }
  const db = fresh();
  db.exec("CREATE TABLE added_later (x INTEGER) STRICT;");
  assert.equal(isUnused(db), true);
  db.run("INSERT INTO added_later (x) VALUES (1)");
  assert.equal(isUnused(db), false);
});

test("an office that holds anything can't take over, even if we name it", async (t) => {
  const { s } = await inUse(t);
  const second = s.office();
  second.db.run("INSERT INTO sessions (id, did, ends) VALUES ('x', ?, 1)", robin);
  s.force = "sending";
  await assert.rejects(second.reminders.ready(), CLOSED);
  assert.deepEqual(s.logs, [], "so it isn't suggested");
  s.reopen = second.id();
  await assert.rejects(second.reminders.ready(), CLOSED);
  assert.notEqual(s.saved()[4][0].office, second.id());
});

test("sending stays off for a day, because the lost office had the counts", async (t) => {
  const { s } = await inUse(t);
  const second = await s.replace();
  const until = s.now + HOLD_FOR;
  await s.back(second);
  await s.add(second, june);
  for (const wait of [0, HOLD_FOR - 1]) {
    s.now = until - HOLD_FOR + wait;
    assert.equal((await second.reminders.setSwitch("sending", true)).on, false);
    assert.equal(s.ledger.switches().sending.until, until);
    // One that was sent before the loss, and arrives late.
    assert.equal(s.ledger.setSwitch("sending", true, 1).on, false);
    await assert.rejects(second.reminders.setEmail(robin, "robin@example.com"), { status: 503 });
  }
  // Even if it was somehow saved as on, or the office asks with a high number.
  assert.equal(s.ledger.setSwitch("sending", true, 50).on, false);
  assert.equal(s.ledgerDb.get("SELECT is_on FROM switches WHERE name = 'sending'").is_on, 0);
  s.ledgerDb.run("UPDATE switches SET is_on = 1 WHERE name = 'sending'");
  assert.equal(s.ledger.switches().sending.on, false);
  s.ledgerDb.run("UPDATE switches SET is_on = 0 WHERE name = 'sending'");
  assert.equal(s.ledger.setSwitch("sending", true, 51).on, false);
  await second.reminders.setSwitch("sending", false);
  s.now = until;
  assert.equal(s.ledger.switches().sending.until, null);
  assert.equal(s.ledger.switches().sending.on, false, "it doesn't turn itself on");
  await s.turnOn(second);
  await s.goTo(second, june);
  assert.equal(s.sent(), 1);
});

test("a reminder that went out before isn't sent again", async (t) => {
  for (const [name, next] of Object.entries({ "the same day": june, "another time zone": day("2027-06-30", "Pacific/Honolulu"), "a new day": july })) {
    const { s, first } = await inUse(t);
    await first.reminders.set(robin, LETTER, june);
    await first.reminders.set(robin, OTHER, june);
    s.now = nine(june);
    await first.reminders.tick();
    assert.equal(s.sent(), 2);
    const second = await s.replace();
    // For the first two, a clock that's behind: the letter still looks sealed.
    s.now = nine(june) - 2 * DAY;
    s.ledgerDb.run("UPDATE state SET reopened = ?", s.now);
    await s.carryOn(second);
    await s.back(second);
    await s.add(second, next);
    assert.deepEqual(s.list(second), [[LETTER, next.opensOn]]);
    await s.goTo(second, next);
    assert.equal(s.sent(), 2, name);
    assert.deepEqual(s.deliveries(second), ["sent"], name);
  }
});

test("one that was on its way out when the office was lost ends as not sure", async (t) => {
  const { s, first } = await inUse(t);
  await first.reminders.set(robin, LETTER, june);
  // It was handed over, and everything stopped before we heard back.
  const send = s.senders.dm.send;
  let handedOver;
  const reached = new Promise((resolve) => { handedOver = resolve; });
  s.senders.dm.send = async ({ askLedger }) => { await askLedger(); handedOver(); return new Promise(() => {}); };
  s.now = nine(june);
  first.reminders.tick();
  await reached;
  s.senders.dm.send = send;
  const second = await s.replace();
  await s.carryOn(second);
  await s.back(second);
  await s.add(second, july);
  await s.goTo(second, july);
  assert.equal(s.sent(), 0);
  assert.deepEqual(s.deliveries(second), ["unsure"]);
});

test("delivery that was off stays off, until the person turns it on", async (t) => {
  const { s, first } = await inUse(t);
  await first.reminders.setDelivery(robin, false);
  const second = await s.replace();
  await s.carryOn(second);
  await s.back(second);
  assert.equal(second.reminders.settings(robin).delivery, false);
  await s.add(second, june);
  await s.goTo(second, june);
  assert.equal(s.sent(), 0);
  await second.reminders.setDelivery(robin, true);
  await s.add(second, july, { letter: OTHER });
  await s.goTo(second, july);
  assert.equal(s.sent(), 1);
});

test("nobody gets DMs or emails until they choose them again", async (t) => {
  const { s, first } = await inUse(t);
  await first.reminders.set(robin, LETTER, june);
  const second = await s.replace();
  const reopened = s.now;
  await s.carryOn(second);
  await second.reminders.remember(robin);
  assert.deepEqual(second.reminders.settings(robin), { chosen: false, delivery: true, dm: false, email: null, emailConfirmed: false, reopened });
  await s.add(second, june);
  assert.deepEqual(s.list(second), []);
  await s.goTo(second, june);
  assert.equal(s.sent(), 0);
});

test("a letter whose reminder was off stays off, until the person turns it on", async (t) => {
  const { s, first } = await inUse(t);
  await first.reminders.set(robin, LETTER, june);
  await first.reminders.turn(robin, LETTER, { on: false, ...june });
  const second = await s.replace();
  await s.carryOn(second);
  await s.back(second);
  await s.add(second, june);
  assert.deepEqual(s.list(second), [[LETTER, "off"]]);
  await second.reminders.settleChanges();
  assert.deepEqual(s.list(second), [[LETTER, "off"]]);
  await s.add(second, june, { name: "turn" });
  assert.deepEqual(s.list(second), [[LETTER, "2027-06-30"]]);
  await s.goTo(second, june);
  assert.equal(s.sent(), 1);
});

test("an old tab or an agent can't bring back a deleted letter's reminder", async (t) => {
  for (const name of ["set", "turn"]) {
    const { s, first } = await inUse(t);
    await first.reminders.set(robin, LETTER, june);
    await first.reminders.remove(robin, LETTER);
    const second = await s.replace();
    await s.carryOn(second);
    await s.back(second);
    const gone = async () => { throw Object.assign(new Error("Not here"), { code: "RecordNotFound" }); };
    assert.equal(await s.add(second, june, { read: gone, name }), null);
    // One with the old code has no number to send.
    if (name === "set") await assert.rejects(second.reminders.set(robin, LETTER, june, null), CHANGED);
    else await assert.rejects(second.reminders.turn(robin, LETTER, { on: true, ...june }, null), CHANGED);
    // Turning it off leaves nothing behind either.
    await second.reminders.turn(robin, LETTER, { on: false, ...june });
    assert.deepEqual(s.list(second), [], name);
    // It really is there, for example after a host move.
    await s.add(second, june, { name });
    assert.deepEqual(s.list(second), [[LETTER, "2027-06-30"]]);
    await s.goTo(second, june);
    assert.equal(s.sent(), 1, name);
  }
});

test("a letter that was moved gets its reminder on the new day, and an old tab can't undo that", async (t) => {
  for (const name of ["set", "turn"]) {
    const { s, first } = await inUse(t);
    await first.reminders.set(robin, LETTER, june);
    await first.reminders.set(robin, LETTER, july);
    const second = await s.replace();
    await s.carryOn(second);
    await s.back(second);
    // The old tab comes first, and then again once the new day is here.
    for (let i = 0; i < 2; i++) {
      if (name === "set") await assert.rejects(second.reminders.set(robin, LETTER, june, null), CHANGED);
      else await assert.rejects(second.reminders.turn(robin, LETTER, { on: true, ...june }, null), CHANGED);
      await s.add(second, june, { read: async () => july, name });
      assert.deepEqual(s.list(second), [[LETTER, "2027-07-31"]], name);
    }
    await s.goTo(second, july);
    assert.equal(s.sent(), 1);
    assert.deepEqual(s.deliveries(second), ["sent"]);
  }
});

test("a deleted account doesn't come back by itself", async (t) => {
  const { s, first } = await inUse(t);
  await first.reminders.set(robin, LETTER, june);
  await first.reminders.setDelivery(robin, false);
  await first.reminders.forget(robin);
  const second = await s.replace();
  await s.carryOn(second);
  await second.reminders.settleChanges();
  await second.reminders.remember(robin);
  assert.equal(second.reminders.settings(robin).chosen, false);
  assert.deepEqual(s.list(second), []);
  for (const table of ["people", "reminders", "choices", "agents"]) assert.deepEqual(second.db.all(`SELECT * FROM ${table}`), [], table);
  // If they choose to start again, it works as for anyone new.
  await s.back(second);
  await s.add(second, june);
  await s.goTo(second, june);
  assert.equal(s.sent(), 1);
});

test("a tab from before an account was deleted can't bring anything back, even after a restart", async (t) => {
  const { s, first } = await inUse(t);
  await s.add(first, june); // Then the letter was deleted too.
  await first.reminders.forget(robin);
  const second = await s.replace();
  const old = (office) => office.reminders.set(robin, LETTER, june, null);
  await s.back(second);
  await assert.rejects(old(second), CHANGED);
  await assert.rejects(second.reminders.turn(robin, LETTER, { on: true, ...june }, null), CHANGED);
  const again = s.office(second.db);
  await assert.rejects(old(again), CHANGED, "without the page asking who they are first");
  assert.deepEqual(s.list(again), []);
  // A letter that's still there is read again, and then it's fine.
  await s.add(again, july, { letter: OTHER });
  assert.deepEqual(s.list(again), [[OTHER, july.opensOn]]);
});

test("if the ledger doesn't say whether an account was deleted, nothing is added, even after a restart", async (t) => {
  const { s, first } = await inUse(t);
  await s.add(first, june);
  await first.reminders.forget(robin);
  let office = await s.replace();
  await office.reminders.setDm(robin, true);
  const old = () => office.reminders.set(robin, LETTER, june, null);
  for (const when of ["at first", "after a restart"]) {
    for (const part of ["question", "answer"]) {
      s.lose = (name, lost) => name === "lookAll" && lost === part;
      for (const ask of [() => office.reminders.remember(robin), old, () => office.reminders.turn(robin, LETTER, { on: true, ...june }, null)])
        await assert.rejects(ask(), { status: 503 }, `${when}, without the ${part}`);
      assert.deepEqual(s.list(office), []);
    }
    s.lose = undefined;
    await assert.rejects(old(), CHANGED, when);
    office = s.office(office.db);
  }
});

test("a newer request wins while an older one waits to hear what the ledger has", async (t) => {
  for (const again of [false, true])
    for (const [older, newer, left] of [
      [["PUT", "/api/dm", { on: true }], ["PUT", "/api/dm", { on: false }], 0],
      [["PUT", "/api/dm", { on: true }], ["PUT", "/api/delivery", { on: false }], 0],
      [["PUT", "/api/dm", { on: true }], ["DELETE", "/api/me"], undefined],
      [["PUT", "/api/delivery", { on: true }], ["DELETE", "/api/me"], undefined],
    ]) {
      const { s } = await inUse(t);
      let office = await s.replace();
      await s.carryOn(office);
      if (again) office = s.office(office.db);
      const server = await startApp({ reminders: office.reminders, signIn: createPretendSignIn(PEOPLE), admins: new Set(), clock: { now: () => s.now }, port: 0, hostUrl: "http://localhost:1" });
      t.after(() => server.close());
      const send = async ([method, path, input]) => (await fetch(`http://localhost:${server.address().port}${path}`, {
        method, headers: { authorization: `Pretend ${robin}`, "content-type": "application/json" }, body: input && JSON.stringify(input) })).status;
      const held = holdAnswer(s);
      const first = send(older);
      await held.started;
      const what = `${older[1]}, then ${newer[0]} ${newer[1]}`;
      assert.equal(await send(newer), 200, what);
      held.go();
      assert.equal(await first, 409, what);
      assert.equal(office.db.get("SELECT dm FROM people WHERE did = ?", robin)?.dm, left, what);
      if (newer[1] === "/api/me") assert.deepEqual(about(robin, office), [], what);
    }
});

test("an old answer from the ledger saves nothing about someone who deleted their account meanwhile", async (t) => {
  for (const again of [false, true])
    for (const when of ["while we ask", "already on its way when we ask"])
      for (const back of [false, true])
        for (const what of ["remember", "set", "turn on", "turn off"]) {
          const { s, first } = await inUse(t);
          await first.reminders.set(robin, LETTER, june);
          await first.reminders.turn(robin, LETTER, { on: false, ...june });
          await first.reminders.setDelivery(robin, false);
          let office = await s.replace();
          await s.carryOn(office);
          await office.reminders.setDelivery(robin, true);
          await s.back(office);
          // It only asks about a person once, so that one needs a new start too.
          if (again || what === "remember") office = s.office(office.db);
          const now = office.reminders;
          if (what !== "remember" && !again) await now.remember(robin);
          // The deletion may have started before we ask, and be saved after.
          const deletion = when === "while we ask" ? null : holdAnswer(s, "record");
          const deleting = deletion && now.forget(robin);
          await deletion?.started;
          const held = holdAnswer(s);
          const asking = { remember: () => now.remember(robin), set: () => now.set(robin, LETTER, june, null),
            "turn on": () => now.turn(robin, LETTER, { on: true, ...june }, null), "turn off": () => now.turn(robin, LETTER, { on: false, ...june }) }[what]();
          asking.catch(() => {});
          await held.started;
          deletion?.go();
          await (deleting ?? now.forget(robin));
          if (back) await now.setDm(robin, true);
          const before = about(robin, office);
          if (!back) assert.deepEqual(before, []);
          held.go();
          const name = `${what}, ${when}${back ? ", and they came back" : ""}${again ? ", after a restart" : ""}`;
          if (what === "remember") await asking;
          else await assert.rejects(asking, { status: 409 }, name);
          assert.deepEqual(about(robin, office), before, name);
        }
});

test("an old request can't stop a reminder that was added after the account was deleted", async (t) => {
  const { s } = await inUse(t);
  const first = await s.replace();
  await s.carryOn(first);
  await s.back(first);
  await s.add(first, june);
  const office = s.office(first.db);
  const held = holdAnswer(s);
  const off = office.reminders.turn(robin, LETTER, { on: false, ...june });
  off.catch(() => {});
  await held.started;
  await office.reminders.forget(robin);
  await s.back(office);
  await s.add(office, june);
  const before = about(robin, office);
  held.go();
  await assert.rejects(off, { status: 409 });
  assert.deepEqual(about(robin, office), before);
  assert.deepEqual(s.list(office), [[LETTER, june.opensOn]]);
});

test("everyone hears that the settings were lost, for as long as it's the new office", async (t) => {
  const { s, first } = await inUse(t);
  assert.ok(!("reopened" in first.reminders.settings(robin)));
  const second = await s.replace();
  const when = s.now;
  s.now += 400 * DAY;
  const again = s.office(second.db);
  for (const { reminders } of [second, again]) {
    await reminders.ready();
    for (const person of [robin, "did:example:someone-new"]) assert.equal(reminders.settings(person).reopened, when);
    assert.equal((await reminders.setDelivery(robin, true)).reopened, when);
  }
});

test("what was turned off more than 31 days before the loss isn't known, but nobody gets a message without choosing again", async (t) => {
  for (const [days, known] of [[30, true], [32, false]]) {
    const { s, first } = await inUse(t);
    await first.reminders.set(robin, LETTER, june);
    await first.reminders.turn(robin, LETTER, { on: false, ...june });
    await first.reminders.setDelivery(robin, false);
    for (let i = 0; i < days; i++) {
      s.now += DAY;
      await first.reminders.settleChanges();
    }
    const second = await s.replace();
    await s.carryOn(second);
    await second.reminders.remember(robin);
    assert.equal(second.reminders.settings(robin).delivery, !known, `${days} days`);
    await s.add(second, june);
    assert.deepEqual(s.list(second), [], "nothing is added before they choose");
    await second.reminders.setDelivery(robin, true);
    await s.back(second);
    await s.add(second, june);
    assert.deepEqual(s.list(second), [[LETTER, known ? "off" : june.opensOn]], `${days} days`);
  }
});

test("no agent is still connected, whether it was disconnected or not", async (t) => {
  const { s, first } = await inUse(t);
  const [gone, kept] = [await first.reminders.addAgent(robin, "Gone"), await first.reminders.addAgent(robin, "Kept")];
  await first.reminders.removeAgent(robin, first.reminders.agents(robin).find(({ name }) => name === "Gone").id);
  const second = await s.replace();
  await s.carryOn(second);
  await s.back(second);
  await second.reminders.settleChanges();
  assert.deepEqual(second.reminders.agents(robin), []);
  assert.deepEqual(second.db.all("SELECT * FROM agents"), []);
  assert.ok(gone && kept);
});

test("if the ledger doesn't answer, nothing is added, and it works the next time", async (t) => {
  const { s, first } = await inUse(t);
  await first.reminders.set(robin, LETTER, june);
  await first.reminders.turn(robin, LETTER, { on: false, ...june });
  await first.reminders.setDelivery(robin, false);
  const second = await s.replace();
  await s.carryOn(second);
  s.lose = (name) => name === "lookAll";
  await assert.rejects(second.reminders.remember(robin), { status: 503 });
  s.lose = undefined;
  await s.back(second);
  assert.equal(second.reminders.settings(robin).delivery, false);
  await second.reminders.setDelivery(robin, true);
  s.lose = (name) => name === "lookAll";
  await assert.rejects(s.add(second, june), { status: 503 });
  assert.deepEqual(s.list(second), []);
  s.lose = undefined;
  await s.add(second, june);
  assert.deepEqual(s.list(second), [[LETTER, "off"]]);
});

test("it only asks once about each person, until it starts again", async (t) => {
  const { s } = await inUse(t);
  const second = await s.replace();
  let asked = 0;
  s.lose = (name, part) => void (asked += name === "lookAll" && part === "question");
  for (let i = 0; i < 3; i++) await second.reminders.remember(robin);
  assert.equal(asked, 1);
});

test("something newer wins over what the ledger had, even while we're asking", async (t) => {
  const { s, first } = await inUse(t);
  await first.reminders.set(robin, LETTER, june);
  await first.reminders.turn(robin, LETTER, { on: false, ...june });
  await first.reminders.setDelivery(robin, false);
  const second = await s.replace();
  await s.carryOn(second);
  const [back, on] = [second.reminders.remember(robin), second.reminders.setDelivery(robin, true)];
  await Promise.all([back, on]);
  assert.equal(second.reminders.settings(robin).delivery, true);
  await second.reminders.setDm(robin, true);
  const adding = second.reminders.set(robin, LETTER, june, null);
  const deleting = second.reminders.remove(robin, LETTER);
  await Promise.allSettled([adding, deleting]);
  assert.deepEqual(s.list(second), []);
  await second.reminders.settleChanges();
  assert.deepEqual(s.list(second), []);
});

test("an office that was never replaced doesn't ask the ledger for more", async (t) => {
  const { s, first } = await inUse(t);
  const asked = [];
  s.lose = (name) => void asked.push(name);
  await first.reminders.remember(robin);
  await first.reminders.set(robin, LETTER, june);
  assert.deepEqual(asked, []);
});

test("what nobody comes back for goes after a year", async (t) => {
  const { s, first } = await inUse(t);
  await first.reminders.set(robin, LETTER, june);
  await first.reminders.turn(robin, LETTER, { on: false, ...june });
  await first.reminders.set(robin, OTHER, june);
  await first.reminders.set(robin, OTHER, july);
  // The office was lost before it could confirm these.
  s.ledgerDb.run("UPDATE entries SET confirmed = NULL");
  s.ledgerDb.run("UPDATE sends SET confirmed = NULL");
  const second = await s.replace();
  const { reopened } = s.saved()[4][0];
  assert.equal(s.ledger.report().unconfirmed, 0, "it isn't a problem to look into");
  s.now += DAY;
  await second.reminders.setDm(robin, true);
  await s.add(second, june);
  // The other letter's date. Nobody has asked about that one.
  const old = () => s.ledgerDb.get("SELECT count(*) AS n FROM entries WHERE restore = 1 AND confirmed IS NULL").n;
  s.now = reopened + 365 * DAY - 1;
  await second.reminders.settleChanges();
  assert.equal(old(), 1);
  // One the new office hasn't confirmed yet stays.
  s.ledger.record({ did: PEOPLE[1].did, kind: "dm", value: "off", version: [2, 1] });
  s.now = reopened + 365 * DAY;
  await second.reminders.settleChanges();
  assert.equal(old(), 0);
  assert.equal(s.ledgerDb.get("SELECT count(*) AS n FROM entries WHERE confirmed IS NULL").n, 1);
  // What's been changed since stays as it is, and still works.
  assert.equal(second.reminders.settings(robin).dm, true);
  assert.deepEqual(s.list(second), [[LETTER, "off"]]);
  await s.add(second, day("2028-02-01"), { letter: "3kabcdefghij4" });
  await s.carryOn(second);
  await s.goTo(second, day("2028-02-01"));
  assert.equal(s.sent(), 1);
});
