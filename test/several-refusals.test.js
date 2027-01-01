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

function setup({ dmsPerDay } = {}) {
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
      if (s.asked.filter((n) => n === name).length === 5) await s.during?.[name]?.();
      throw problem;
    },
  };
  // What's found when we look for a message with no clear answer.
  dm.find = async (key) => s.find?.includes(key.split("/")[0].split(":").at(-1)) || fakes.dm.find(key);
  const email = {
    ...fakes.email,
    async send(message) {
      if (!s.emailUnclear || message.key.startsWith("confirm/")) return fakes.email.send(message);
      await message.askLedger();
      if (s.emailUnclear === "failed") throw Object.assign(new Error("Refused"), { final: true, code: "E_MADE_UP" });
      throw new Error("No clear answer");
    },
  };
  s.start = () => (s.reminders = createReminders({ startOn: true, db: s.db, now, ledger: flaky, senders: { dm, email }, appUrl: "http://localhost:1", keyed: hash, dmsPerDay, sendingDomain: "talksoon.at" }));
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
    outbox: fakes.outbox,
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
  const times = s.asked.filter((name) => name === "d").length;
  assert.equal(times, 5, "no tries came back");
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
  const { next_try } = s.db.get("SELECT next_try FROM deliveries WHERE did = ?", person("a"));
  assert.ok(next_try > NINE + 25 * HOUR - 10 && next_try <= NINE + 25 * HOUR, "after what was already due");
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

// Two people's reminders have failed, and the next refusal makes three.
const laterDay = (day) => ({ ...when, opensOn: `2027-07-0${day}` });
async function twoFailed() {
  const s = setup();
  await s.add("a");
  await s.add("b");
  for (const name of "cd") await s.add(name, { day: laterDay(1) });
  s.refuse.everyone = refusal();
  await s.through(NINE + 20 * HOUR);
  assert.deepEqual([s.row("a").status, s.row("b").status], ["failed", "failed"]);
  return s;
}

test("one that failed doesn't come back if it's no longer wanted", async () => {
  const a = person("a");
  const changes = {
    read: (s) => s.reminders.read(a, letter(0)),
    deleted: (s) => s.reminders.remove(a, letter(0)),
    "turned off": (s) => s.reminders.turn(a, letter(0), { on: false, ...when }),
    "DMs off": (s) => s.reminders.setDm(a, false),
    "delivery off": (s) => s.reminders.setDelivery(a, false),
    "account deleted": (s) => s.reminders.forget(a),
  };
  for (const [name, change] of Object.entries(changes)) {
    const s = await twoFailed();
    await change(s);
    await s.through(NINE + 24 * HOUR);
    assert.equal(s.reminders.waits().length, 1, name);
    assert.equal(s.row("b").status, "pending", name);
    assert.ok([undefined, "failed", "off"].includes(s.row("a").status), name);
    s.refuse = {};
    await s.through(NINE + 72 * HOUR);
    assert.deepEqual(s.sent().sort(), [..."bcd"], name);
  }
});

test("one that was turned off doesn't come back, even if it's turned on again", async () => {
  const a = person("a");
  const changes = {
    DMs: [(s) => s.reminders.setDm(a, false), (s) => s.reminders.setDm(a, true)],
    delivery: [(s) => s.reminders.setDelivery(a, false), (s) => s.reminders.setDelivery(a, true)],
  };
  for (const [name, [off, on]] of Object.entries(changes)) {
    const s = await twoFailed();
    await off(s);
    await on(s);
    // It still counts as one of the three, because that's about our account.
    await s.through(NINE + 24 * HOUR);
    assert.equal(s.reminders.waits().length, 1, name);
    assert.deepEqual([s.row("a").status, s.row("b").status], ["failed", "pending"], name);
    assert.equal(s.db.get("SELECT next_try FROM deliveries WHERE did = ?", a).next_try, 0, "when it failed is gone");
    s.refuse = {};
    await s.through(NINE + 72 * HOUR);
    assert.deepEqual(s.sent().sort(), [..."bcd"], name);
  }
});

test("the same if it was turned off and on before the ledger heard that it failed, or during its last try", async () => {
  const a = person("a");
  for (const during of [false, true])
    for (const choice of ["setDm", "setDelivery"]) {
      const s = setup();
      await s.add("a");
      for (const name of "bcd") await s.add(name, { day: laterDay(1) });
      s.refuse.everyone = refusal();
      await s.through(NINE + 7 * HOUR);
      const offAndOn = async () => { for (const on of [false, true]) await s.reminders[choice](a, on); };
      s.ledgerDown = true;
      if (during) s.during = { a: offAndOn };
      await s.through(NINE + 23 * HOUR);
      assert.deepEqual(s.row("a"), { status: "reporting", reason: "Http403", tries: 5 });
      if (!during) await offAndOn();
      // The third refusal comes either before the ledger hears about it, or after.
      await s.through(NINE + 24 * HOUR);
      s.ledgerDown = false;
      await s.through(NINE + 24.5 * HOUR);
      assert.equal(s.reminders.waits().length, 1);
      assert.equal(s.row("a").status, "failed", `${choice} ${during}`);
      assert.equal(s.db.get("SELECT next_try FROM deliveries WHERE did = ?", a).next_try, 0);
      s.refuse = {};
      await s.through(NINE + 72 * HOUR);
      assert.deepEqual(s.sent().sort(), [..."bcd"]);
    }
});

test("one that was read while the ledger wasn't answering doesn't come back", async () => {
  const s = setup();
  await s.add("a");
  for (const name of "bcd") await s.add(name, { day: laterDay(1) });
  s.refuse.everyone = refusal();
  await s.through(NINE + 7 * HOUR);
  s.ledgerDown = true;
  await s.through(NINE + 23 * HOUR);
  assert.deepEqual(s.row("a"), { status: "reporting", reason: "Http403", tries: 5 });
  s.reminders.read(person("a"), letter(0));
  await s.through(NINE + 24 * HOUR);
  assert.equal(s.reminders.waits().length, 1);
  s.ledgerDown = false;
  s.refuse = {};
  await s.through(NINE + 72 * HOUR);
  assert.deepEqual(s.sent().sort(), [..."bcd"]);
});

test("one that already went by email, or may have, doesn't come back", async () => {
  for (const [unclear, ledgerDown] of [[false, false], [true, false], [false, true]]) {
    const s = setup();
    await s.add("a");
    await s.add("b");
    for (const name of "cd") await s.add(name, { day: laterDay(1) });
    await s.reminders.setEmail(person("a"), "a@example.com");
    s.reminders.confirmEmail(s.outbox().at(-1).text.split("/#/confirm/")[1]);
    s.refuse.everyone = refusal();
    s.emailUnclear = unclear;
    await s.through(NINE + 7 * HOUR);
    s.ledgerDown = ledgerDown; // For the last try.
    await s.through(NINE + 24 * HOUR);
    assert.equal(s.reminders.waits().length, 1);
    s.ledgerDown = false;
    await s.through(NINE + 24.5 * HOUR);
    assert.deepEqual([s.row("a").status, s.row("b").status], ["failed", "pending"]);
    s.refuse = {};
    await s.through(NINE + 72 * HOUR);
    assert.deepEqual(s.sent().sort(), [..."bcd"]);
  }
});

test("after an address bounces and a restart, only a DM that's still wanted and wasn't emailed comes back", async () => {
  const a = person("a");
  const bounce = (s) => s.reminders.emailEvent({
    type: "cf.email.sending.message.bounced",
    source: { type: "email.sending", zoneId: "made-up", domain: "talksoon.at" },
    payload: { recipient: "a@example.com", terminal: true, bounce: { type: "hard" }, delivery: { smtpEnhancedStatusCode: "5.1.1" } },
    metadata: { eventTimestamp: new Date(s.now).toISOString() },
  });
  for (const [name, { before, turned, unclear, back }] of Object.entries({
    "nothing else happened": { before: true, back: true },
    "DMs turned off and on": { before: true, turned: true },
    "already emailed": {},
    "may have been emailed": { unclear: true },
    "the email failed": { unclear: "failed", back: true },
  })) {
    const s = setup();
    await s.add("a");
    await s.add("b");
    for (const other of "cd") await s.add(other, { day: laterDay(1) });
    await s.reminders.setEmail(a, "a@example.com");
    s.reminders.confirmEmail(s.outbox().at(-1).text.split("/#/confirm/")[1]);
    s.refuse.everyone = refusal();
    s.emailUnclear = unclear;
    if (before) await s.at(NINE - HOUR);
    else await s.through(NINE + 23 * HOUR);
    await bounce(s);
    assert.equal(s.reminders.settings(a).email, null, name);
    await s.through(NINE + 23 * HOUR);
    assert.equal(s.row("a").status, "failed", name);
    if (turned) for (const on of [false, true]) await s.reminders.setDm(a, on);

    s.start();
    await s.reminders.ready?.();
    await s.through(NINE + 24 * HOUR);
    assert.equal(s.reminders.waits().length, 1, name);
    assert.equal(s.row("a").status, back ? "pending" : "failed", name);
    s.refuse = {};
    await s.through(NINE + 72 * HOUR);
    assert.deepEqual(s.sent().sort(), [...(back ? "abcd" : "bcd")], name);
    const emailed = s.outbox().filter((m) => m.channel === "email" && !m.key?.startsWith("confirm/") && !/confirm/.test(m.text)).length;
    assert.equal(emailed, name === "already emailed" ? 1 : 0, name);
  }
});

test("one that failed can come back for a day, and then we forget when it failed", async () => {
  const s = setup();
  await s.add("a");
  await s.add("b");
  for (const name of "cd") await s.add(name, { day: laterDay(3) });
  s.refuse.everyone = refusal();
  await s.through(NINE + 20 * HOUR);
  const failedAt = () => s.db.get("SELECT next_try FROM deliveries WHERE did = ?", person("a")).next_try;
  assert.ok(failedAt() > NINE);
  await s.through(NINE + 72 * HOUR);
  assert.equal(s.reminders.waits().length, 1);
  assert.deepEqual([s.row("a").status, s.row("b").status, s.row("c").status], ["failed", "failed", "pending"]);
  assert.equal(failedAt(), 0);
  s.refuse = {};
  await s.through(NINE + 96 * HOUR);
  assert.deepEqual(s.sent().sort(), ["c", "d"]);
});

test("one with no clear answer, or a final one, never comes back", async () => {
  for (const [problem, status] of [[{ refused: false, maybeUs: undefined }, "unsure"], [{ final: true, code: "BlockedActor" }, "failed"]]) {
    const s = setup();
    await s.add("a");
    for (const name of "bcde") await s.add(name, { day: laterDay(1) });
    s.refuse.everyone = refusal();
    await s.at(NINE);
    s.refuse.a = refusal(problem);
    await s.through(NINE + 24 * HOUR);
    assert.equal(s.reminders.waits().length, 1);
    assert.equal(s.row("a").status, status);
    const tried = s.asked.filter((name) => name === "a").length;
    s.refuse = {};
    await s.through(NINE + 72 * HOUR);
    assert.equal(s.row("a").status, status);
    assert.equal(s.asked.filter((name) => name === "a").length, tried);
    assert.deepEqual(s.sent().sort(), [..."bcde"]);
  }
  // A block says it's about them, so it stops counting as one of the three.
  const s = setup();
  await s.add("a");
  for (const name of "bc") await s.add(name, { day: laterDay(1) });
  s.refuse.everyone = refusal();
  await s.at(NINE);
  s.refuse.a = refusal({ final: true });
  await s.through(NINE + 24 * HOUR);
  assert.deepEqual(s.reminders.waits(), []);
  // Nor is it the third.
  const third = setup();
  for (const name of "abc") await third.add(name);
  third.refuse = { a: refusal(), b: refusal(), c: refusal({ final: true }) };
  await third.at(NINE);
  assert.deepEqual(third.reminders.waits(), []);
});

test("with more than three refused, everyone gets a turn", async () => {
  const s = setup();
  for (const name of "abcde") await s.add(name);
  s.refuse.everyone = refusal();
  await s.through(NINE + 30 * HOUR);
  const turns = [..."abcde"].map((name) => s.asked.filter((n) => n === name).length);
  assert.ok(Math.max(...turns) - Math.min(...turns) <= 1, turns.join());
});

test("with new reminders all the time, neither group waits forever", async () => {
  const s = setup();
  for (const name of "abcde") await s.add(name);
  for (let n = 0; n < 8; n++) await s.add("f", { n, day: laterDay(n + 1) });
  s.refuse = Object.fromEntries([..."abcde"].map((name) => [name, refusal()]));
  for (let day = 1; day <= 8; day++) {
    await s.through(NINE + day * 24 * HOUR + 2 * HOUR);
    assert.equal(s.sent().length, day, "never more than two hours late");
  }
  for (const name of "abcde") assert.equal(s.row(name).status, "failed", name);

  // Only one DM fits in a day, and there's a new one every day.
  const full = setup({ dmsPerDay: 1 });
  await full.add("a");
  await full.add("b");
  for (let n = 0; n < 5; n++) await full.add("c", { n, day: laterDay(n + 1) });
  full.refuse.a = refusal();
  await full.at(NINE);
  assert.deepEqual([full.asked[0], full.sent()], ["a", ["b"]]);
  full.refuse = {};
  await full.through(NINE + 30 * HOUR);
  assert.deepEqual(full.sent(), ["b", "a"]);
});

test("what we know about a reminder is kept after a restart, and ends if they can be reached", async () => {
  const s = setup();
  // Both of Alex's are refused before the others are due.
  for (const n of [0, 1]) await s.add("a", { n });
  for (const name of "bcd") await s.add(name, { day: { ...when, timeZone: "Pacific/Honolulu" } });
  const start = NINE + 3 * HOUR;
  s.refuse = { a: refusal(), b: refusal(), c: refusal() };
  await s.through(start);
  assert.deepEqual(s.reminders.waits(), wait(start + HOUR));
  await s.through(start + HOUR);
  assert.deepEqual(s.sent(), ["d"]);
  const excused = (name, n = 0) => s.db.get("SELECT excused FROM deliveries WHERE did = ? AND letter = ?", person(name), letter(n)).excused;
  s.start();
  assert.deepEqual([excused("a"), excused("a", 1), excused("b"), excused("c")], [2, 2, 2, 2]);
  await s.through(start + HOUR + 30 * MINUTE);
  assert.deepEqual(s.reminders.waits(), []);
  // One of Alex's goes out, so the other starts afresh.
  s.db.run("UPDATE deliveries SET next_try = next_try + ? WHERE did = ? AND letter = ?", 5 * HOUR, person("a"), letter(1));
  s.refuse = { b: refusal(), c: refusal() };
  await s.through(start + 3 * HOUR);
  assert.deepEqual(s.sent(), ["d", "a"]);
  assert.deepEqual([excused("a", 1), excused("b")], [0, 2]);
});

test("if our account is blocked and only those reminders are left, they fail as usual, and new ones are kept", async () => {
  const s = setup();
  for (const name of "abcd") await s.add(name);
  s.refuse = { a: refusal(), b: refusal(), c: refusal() };
  await s.at(NINE);
  await s.at(NINE + HOUR);
  assert.deepEqual(s.sent(), ["d"]);
  s.refuse = { everyone: refusal() };
  await s.through(NINE + 20 * HOUR);
  for (const name of "abc") assert.equal(s.row(name).status, "failed", name);
  assert.deepEqual(s.reminders.waits(), []);
  // The same people's next letters count again.
  for (const name of "abc") await s.add(name, { n: 1, day: laterDay(2) });
  await s.through(NINE + 60 * HOUR);
  assert.equal(s.reminders.waits().length, 1);
  for (const name of "abc") assert.deepEqual(s.row(name, 1), { status: "pending", reason: "Http403", tries: 0 });
});

// Casey's goes out, but the answer is lost.
const lost = refusal({ refused: false, maybeUs: undefined });
const refusedCount = (s, name) => s.db.get("SELECT refused FROM deliveries WHERE did = ?", person(name)).refused;

test("a DM that we only find later ends the count too", async () => {
  const s = await twoFailed();
  await s.add("e", { day: laterDay(2) });
  s.refuse.c = lost;
  s.refuse.d = refusal({ final: true }); // So Casey's is the only one in between.
  await s.at(NINE + 24 * HOUR);
  assert.deepEqual([s.row("c").status, refusedCount(s, "a"), refusedCount(s, "b")], ["sending", 5, 5]);
  s.find = ["c"];
  await s.at(NINE + 24 * HOUR + 10 * MINUTE);
  assert.deepEqual([s.row("c").status, refusedCount(s, "a"), refusedCount(s, "b")], ["sent", 0, 0]);
  await s.at(NINE + 48 * HOUR);
  assert.deepEqual([s.row("e").status, s.reminders.waits()], ["pending", []]);
});

test("but not for anyone refused since it went out", async () => {
  for (const found of [10, 70]) {
    const s = setup();
    await s.add("a");
    await s.add("c", { day: laterDay(1) });
    await s.add("d", { day: laterDay(1) });
    for (const name of "ef") await s.add(name, { day: laterDay(2) });
    const sent = NINE + 24 * HOUR; // Casey's, and then Dana is refused.
    s.refuse = { everyone: refusal(), c: lost };
    await s.through(sent + (found - 1) * MINUTE);
    assert.deepEqual([s.row("c").status, refusedCount(s, "a")], ["sending", 5]);
    const before = refusedCount(s, "d");
    assert.ok(before > 0);
    s.find = ["c"];
    await s.at(sent + found * MINUTE);
    assert.deepEqual([s.row("c").status, refusedCount(s, "a"), refusedCount(s, "d")], ["sent", 0, before]);
    await s.through(NINE + 48 * HOUR);
    assert.equal(s.reminders.waits().length, 1, "Dana and the next two make three");
  }
});

test("the order counts, even if it all happened at the same moment", async () => {
  // Alex is refused before Casey's goes out, and Dana after.
  const s = setup();
  for (const name of "acd") await s.add(name);
  s.refuse = { everyone: refusal(), c: lost };
  s.find = ["c"];
  await s.at(NINE);
  assert.deepEqual(s.asked, [..."acd"]);
  assert.deepEqual([s.row("c").status, refusedCount(s, "a"), refusedCount(s, "d")], ["sent", 0, 1]);

  // With nobody refused before it, the two after it get all their tries back.
  const other = setup();
  for (const name of "cde") await other.add(name);
  await other.add("f", { day: laterDay(1) });
  other.refuse = { everyone: refusal(), c: lost };
  other.find = ["c"];
  await other.at(NINE);
  assert.deepEqual([other.asked.join(""), other.row("c").status, refusedCount(other, "d"), refusedCount(other, "e")], ["cde", "sent", 1, 1]);
  await other.through(NINE + 24 * HOUR);
  assert.equal(other.reminders.waits().length, 1);
  for (const name of "def") assert.equal(other.row(name).tries, 0, name);
});

test("a pause during the wait wins, and the end of the wait turns nothing on", async () => {
  for (const name of ["sending", "dms"]) {
    const s = setup();
    for (const who of "abcd") await s.add(who);
    s.refuse.everyone = refusal();
    await s.at(NINE);
    await s.at(NINE + 30 * MINUTE);
    await s.reminders.setSwitch(name, false);
    s.refuse = {};
    s.asked = [];
    for (const time of [HOUR, 2 * HOUR, 48 * HOUR]) {
      s.now = NINE + time;
      await s.reminders.tick();
      assert.deepEqual([s.asked, s.reminders.isOn("dm"), s.reminders.waits()], [[], false, []], name);
    }
    assert.equal((await s.reminders.switches())[name].on, false);
    await s.reminders.setSwitch(name, true);
    await s.at(NINE + 49 * HOUR);
    assert.deepEqual(s.sent().sort(), [..."abcd"]);
  }
});

test("a DM that failed keeps its place among the 500 waiting for as long as it can come back", async () => {
  const s = setup();
  await s.add("a");
  const keys = Array.from({ length: 500 }, (_, i) => `3kabcdefg${i.toString(5).padStart(4, "0").replace(/./g, (d) => "abcde"[d])}`);
  const later = { opensOn: "2027-12-31", timeZone: when.timeZone };
  s.refuse.a = refusal();
  await s.through(NINE + 12 * HOUR);
  assert.equal(s.row("a").status, "failed");
  for (const key of keys.slice(0, 499)) await s.reminders.set(person("a"), key, later);
  await assert.rejects(s.reminders.set(person("a"), keys[499], later), { code: "TooManyReminders" });
  // A day after it failed it can't come back, so there's room.
  await s.through(NINE + 48 * HOUR);
  await s.reminders.tick();
  await s.reminders.set(person("a"), keys[499], later);
});
