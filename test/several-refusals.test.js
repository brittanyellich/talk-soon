import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";

// A 403 for a DM may be about one person or about our own account. If three
// different people in a row get one, it's probably our account.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NINE = Date.parse("2027-06-30T16:00:00Z");
const when = { opensOn: "2027-06-30", timeZone: "America/Los_Angeles" };
const person = (name) => `did:example:${name}`;
const letter = (n) => `3kabcdefghij${"abcdefgh"[n]}`;
const hash = (label, value) => createHash("sha256").update(`${label} ${value}`).digest("hex");
const refusal = (more = {}) => Object.assign(new Error("Refused"), { refused: true, maybeUs: true, code: "Http403", ...more });

function setup() {
  const s = { now: Date.parse("2026-12-31T20:00:00Z"), db: openDatabase(), refuse: {}, asked: [], ledgerDown: false };
  const now = () => s.now;
  const fakes = createFakeSenders({ people: "abcdefgh".split("").map((name) => ({ did: person(name), dms: "all" })), now });
  const { ledger } = openLocalLedger({ now });
  // `ledgerDown` is for after a claim: the result can't be saved there.
  const flaky = new Proxy(ledger, { get: (_, name, all) => name === "ask" ? async (...input) => ledger.ask.call(all, ...input) : async (...input) => {
    if (s.ledgerDown && name === "finish") throw new Error("No answer");
    return ledger[name](...input);
  } });
  const dm = {
    ...fakes.dm,
    async canSend(did) {
      if (s.cannotCheck) throw s.cannotCheck;
      return fakes.dm.canSend(did);
    },
    async send(message) {
      const name = message.to.split(":").at(-1);
      s.asked.push(name);
      const problem = s.refuse[name] ?? s.refuse.everyone;
      if (!problem) return fakes.dm.send(message);
      if (!problem.early) await message.askLedger();
      throw problem;
    },
  };
  s.start = () => (s.reminders = createReminders({ startOn: true, db: s.db, now, ledger: flaky, senders: { dm, email: fakes.email }, appUrl: "http://localhost:1", keyed: hash }));
  s.start();
  return Object.assign(s, {
    async add(name, { n = 0, day = when } = {}) {
      await s.reminders.setDm(person(name), true);
      await s.reminders.set(person(name), letter(n), day);
    },
    async at(time) {
      s.now = time;
      for (let i = 0; i < 20 && s.reminders.nextDue() !== null && s.reminders.nextDue() <= s.now; i++) await s.reminders.tick();
    },
    // Each time anything is due, until `end`.
    async through(end) {
      for (let i = 0; i < 500; i++) {
        const next = s.reminders.nextDue();
        if (next === null || next > end) break;
        await s.at(Math.max(s.now, next));
      }
      s.now = end;
    },
    row: (name, n = 0) => ({ ...s.db.get("SELECT status, reason, tries FROM deliveries WHERE did = ? AND letter = ? AND channel = 'dm'", person(name), letter(n)) }),
    sent: () => fakes.outbox().filter((m) => m.channel === "dm").map((m) => m.to.split(":").at(-1)),
  });
}
const wait = (until) => [{ channel: "dm", until, reason: "SeveralRefused" }];

test("three different people refused in a row: DMs wait an hour and the tries come back", async () => {
  for (const early of [true, false]) {
    const s = setup();
    for (const name of "abcde") await s.add(name);
    await s.reminders.setEmail(person("a"), "a@example.com");
    s.refuse.everyone = refusal({ early });
    await s.at(NINE);
    assert.equal(s.asked.length, 3, "nobody else is tried");
    assert.deepEqual(s.reminders.waits(), wait(NINE + HOUR));
    for (const name of s.asked) assert.deepEqual(s.row(name), { status: "pending", reason: "Http403", tries: 0 });
    assert.equal(s.reminders.nextDue(), NINE + HOUR);
    assert.equal(s.reminders.oldestWaiting(), NINE, "still late");

    s.refuse = {};
    await s.at(NINE + HOUR);
    assert.deepEqual(s.sent().sort(), [..."abcde"]);
    assert.deepEqual(s.reminders.waits(), []);
  }
});

test("while it's really our account, no reminder is lost, however long it takes", async () => {
  const s = setup();
  for (const name of "abcd") await s.add(name);
  s.refuse.everyone = refusal();
  await s.at(NINE);
  await s.at(NINE + HOUR);
  assert.equal(s.asked.length, 6, "three more are tried each time");
  for (const name of "abcd") assert.equal(s.row(name).tries, 0, name);
  await s.through(NINE + 72 * HOUR);
  for (const name of "abcd") assert.equal(s.row(name).status, "pending", name);
  assert.ok(s.asked.length <= 3 * 73, "three an hour at most");
  s.refuse = {};
  await s.through(NINE + 80 * HOUR);
  assert.deepEqual(s.sent().sort(), [..."abcd"]);
});

test("one person counts once, however many letters or tries", async () => {
  const s = setup();
  for (let n = 0; n < 5; n++) await s.add("a", { n });
  await s.add("b");
  s.refuse.everyone = refusal();
  await s.through(NINE + 24 * HOUR);
  assert.equal(s.asked.length, 6 * 5);
  assert.deepEqual(s.reminders.waits(), []);
  assert.deepEqual([s.row("a").status, s.row("b").status], ["failed", "failed"]);
});

test("a DM that goes out in between starts the count again", async () => {
  const s = setup();
  s.refuse = { a: refusal(), b: refusal(), d: refusal() };
  await s.add("a");
  await s.add("b");
  await s.at(NINE);
  await s.add("c", { day: { ...when, opensOn: "2027-07-01" } });
  await s.add("d", { day: { ...when, opensOn: "2027-07-02" } });
  await s.through(NINE + 72 * HOUR);
  assert.deepEqual(s.sent(), ["c"]);
  assert.deepEqual(s.reminders.waits(), []);
  for (const name of "abd") assert.equal(s.row(name).status, "failed", name);
});

test("only refusals that may be about us count", async () => {
  for (const more of [{ maybeUs: undefined }, { final: true }, { refused: false }]) {
    const s = setup();
    for (const name of "abcd") await s.add(name);
    s.refuse.everyone = refusal(more);
    await s.at(NINE);
    assert.equal(s.asked.length, 4, JSON.stringify(more));
    assert.deepEqual(s.reminders.waits(), []);
  }
});

test("checking someone's chat settings never counts", async () => {
  const s = setup();
  s.cannotCheck = refusal();
  for (const name of "abcd") await assert.rejects(s.reminders.setDm(person(name), true), { status: 503 });
  s.cannotCheck = null;
  await s.add("e");
  await s.add("f");
  s.refuse.everyone = refusal();
  await s.at(NINE);
  assert.deepEqual(s.reminders.waits(), []);
});

test("the count is kept after a restart, and forgets someone who deletes their account", async () => {
  for (const leaves of [false, true]) {
    const s = setup();
    await s.add("a");
    await s.add("b");
    await s.add("c", { day: { ...when, opensOn: "2027-07-01" } });
    s.refuse.everyone = refusal();
    await s.at(NINE);
    s.start();
    if (leaves) await s.reminders.forget(person("a"));
    await s.through(NINE + 24 * HOUR);
    assert.equal(s.reminders.waits().length, leaves ? 0 : 1);
  }
});

test("one that had used its last try gets it back, and can still go out", async () => {
  const s = setup();
  await s.add("a");
  await s.add("b");
  for (const name of "cd") await s.add(name, { day: { ...when, opensOn: "2027-07-01" } });
  s.refuse.everyone = refusal();
  await s.through(NINE + 23 * HOUR);
  assert.deepEqual(s.row("a"), { status: "failed", reason: "Http403", tries: 5 });
  await s.at(NINE + 24 * HOUR);
  assert.deepEqual(s.reminders.waits(), wait(NINE + 25 * HOUR));
  for (const name of "abc") assert.deepEqual(s.row(name), { status: "pending", reason: "Http403", tries: 0 });
  assert.equal(s.db.get("SELECT due FROM deliveries WHERE did = ?", person("a")).due, NINE + 24 * HOUR, "it can be late again");
  s.refuse = {};
  await s.at(NINE + 25 * HOUR);
  assert.deepEqual(s.sent().sort(), [..."abcd"]);
});

test("one that was turned off since doesn't come back", async () => {
  const s = setup();
  for (const name of "abd") await s.add(name);
  for (const name of "ce") await s.add(name, { day: { ...when, opensOn: "2027-07-01" } });
  s.refuse = { a: refusal(), b: refusal(), d: refusal({ maybeUs: undefined }) };
  await s.through(NINE + 23 * HOUR);
  assert.equal(s.row("a").status, "failed");
  await s.reminders.setDm(person("a"), false);
  await s.reminders.turn(person("b"), letter(0), { on: false, ...when });
  s.refuse = { everyone: refusal() };
  await s.at(NINE + 24 * HOUR);
  assert.equal(s.reminders.waits().length, 1);
  s.refuse = {};
  await s.through(NINE + 48 * HOUR);
  assert.deepEqual(s.sent().sort(), ["c", "e"]);
});

test("people who really can't be reached don't hold up everyone else", async () => {
  const s = setup();
  for (const name of "abcd") await s.add(name);
  s.refuse = { a: refusal(), b: refusal(), c: refusal() };
  await s.at(NINE);
  assert.deepEqual([s.sent(), s.reminders.waits()], [[], wait(NINE + HOUR)]);
  s.asked = [];
  await s.at(NINE + HOUR);
  assert.equal(s.asked[0], "d", "the others go first");
  assert.deepEqual([s.sent(), s.reminders.waits()], [["d"], []]);
  // From then on, theirs use up tries, and never make anyone wait.
  await s.through(NINE + 24 * HOUR);
  for (const name of "abc") assert.deepEqual(s.row(name), { status: "failed", reason: "Http403", tries: 5 });
  for (const name of "ef") await s.add(name, { day: { ...when, opensOn: "2027-07-02" } });
  await s.at(NINE + 48 * HOUR);
  assert.deepEqual(s.sent(), ["d", "e", "f"]);
});

test("they go after everyone else's, even one that's only waiting to be tried again", async () => {
  for (const ledgerDown of [false, true]) {
    const s = setup();
    for (const name of "dabc") await s.add(name);
    s.refuse = { a: refusal(), b: refusal(), c: refusal(), d: refusal({ maybeUs: undefined }) };
    s.ledgerDown = ledgerDown;
    await s.at(NINE);
    assert.equal(s.asked[0], "d");
    assert.deepEqual(s.reminders.waits(), wait(NINE + HOUR));
    s.ledgerDown = false;
    await s.at(NINE + 10 * MINUTE);
    s.asked = [];
    delete s.refuse.d;
    await s.at(NINE + HOUR);
    assert.equal(s.asked[0], "d");
    assert.deepEqual([s.sent(), s.reminders.waits()], [["d"], []]);
  }
});

test("the tries come back even if the ledger hasn't heard yet", async () => {
  const s = setup();
  for (const name of "abc") await s.add(name);
  s.refuse.everyone = refusal();
  s.ledgerDown = true;
  await s.at(NINE);
  assert.deepEqual(s.reminders.waits(), wait(NINE + HOUR));
  assert.deepEqual([..."abc"].map((name) => s.row(name).status), ["reporting", "reporting", "reporting"]);
  s.ledgerDown = false;
  await s.at(NINE + 10 * MINUTE);
  for (const name of "abc") assert.deepEqual(s.row(name), { status: "pending", reason: "Http403", tries: 0 });
  assert.equal(s.reminders.nextDue(), NINE + HOUR);
  s.refuse = {};
  await s.at(NINE + HOUR);
  assert.deepEqual(s.sent().sort(), [..."abc"]);
});

test("the same for one whose last try the ledger hasn't heard about", async () => {
  const s = setup();
  await s.add("a");
  for (const name of "bc") await s.add(name, { day: { ...when, opensOn: "2027-07-01" } });
  s.refuse.everyone = refusal();
  await s.through(NINE + 7 * HOUR);
  assert.deepEqual([s.row("a").tries, s.row("a").status], [4, "pending"]);
  s.ledgerDown = true;
  await s.through(NINE + 24 * HOUR);
  assert.deepEqual(s.reminders.waits(), wait(NINE + 25 * HOUR));
  assert.deepEqual(s.row("a"), { status: "reporting", reason: "Http403", tries: 0 });
  s.ledgerDown = false;
  await s.through(NINE + 24.5 * HOUR);
  assert.deepEqual(s.row("a"), { status: "pending", reason: "Http403", tries: 0 });
  s.refuse = {};
  await s.at(NINE + 25 * HOUR);
  assert.deepEqual(s.sent().sort(), [..."abc"]);
});

test("it doesn't cut a longer wait short", async () => {
  const s = setup();
  for (const name of "abc") await s.add(name);
  let count = 0;
  s.refuse.everyone = refusal();
  // Someone's settings check is asked to slow down while the third is on its way.
  const find = s.asked.push.bind(s.asked);
  s.asked.push = (name) => {
    if (++count === 3) s.db.run("INSERT INTO waits (channel, until, reason) VALUES ('dm', ?, 'SlowDown')", NINE + 5 * HOUR);
    return find(name);
  };
  s.refuse.everyone.early = true;
  await s.at(NINE);
  assert.deepEqual(s.reminders.waits(), [{ channel: "dm", until: NINE + 5 * HOUR, reason: "SlowDown" }]);
  assert.equal(s.reminders.nextDue(), NINE + 5 * HOUR);
});
