import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLedger } from "../src/ledger.js";
import { openDatabase } from "../src/node-database.js";
import { PEOPLE } from "../src/people.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";

// When a service can't send anything for a while, such as at its daily limit.
const [robin, sam] = PEOPLE.map((p) => p.did);
const when = { opensOn: "2027-06-30", timeZone: "America/Los_Angeles" };
const NINE = Date.parse("2027-06-30T16:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const key = (n) => `3kabcdefghi${"abcdefghijklmnopqrstuvwxyz234567"[n >> 5]}${"abcdefghijklmnopqrstuvwxyz234567"[n & 31]}`;
const limit = (wait = 6 * HOUR, more = {}) => Object.assign(new Error("No"), { refused: true, wait, code: "DailyLimit", ...more });

async function setup(t, { letters = 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
  const s = { now: Date.parse("2026-12-31T20:00:00Z"), asked: { dm: 0, email: 0 }, broken: {}, during: {} };
  const ledgerDb = openDatabase(join(dir, "ledger.db"));
  const ledger = createLedger({ db: ledgerDb, now: () => s.now, key: "made-up key ".repeat(4) });
  // `during` can hold up an answer the ledger has already given.
  const slow = new Proxy(ledger, { get: (_, name, all) => name === "ask" ? async (...input) => ledger.ask.call(all, ...input) : async (...input) => {
    const answer = ledger[name](...input);
    await s.during[name]?.(...input);
    return answer;
  } });
  const fakes = createFakeSenders({ people: [...PEOPLE, ...[1, 2, 3, 4].map((n) => ({ did: `did:example:p${n}`, dms: "all" }))], now: () => s.now });
  const sender = (channel) => ({
    ...fakes[channel],
    async canSend(did) {
      s.checked?.();
      if (s.cannotCheck) throw s.cannotCheck;
      return fakes.dm.canSend(did);
    },
    async send(message) {
      s.asked[channel]++;
      const problem = s.broken[channel];
      if (!problem) return fakes[channel].send(message);
      if (!problem.early) await message.askLedger();
      throw problem;
    },
  });
  const senders = { dm: sender("dm"), email: sender("email") };
  Object.assign(s, {
    ledger, fakes,
    restart() {
      s.reminders?.close();
      s.db = openDatabase(join(dir, "office.db"));
      s.reminders = createReminders({ startOn: true, db: s.db, now: () => s.now, ledger: slow, senders, appUrl: "http://localhost:1" });
    },
    sent: (channel) => fakes.outbox().filter((m) => m.channel === channel && !m.key.startsWith("confirm/")).length,
    of: (channel, n = 0) => {
      const { status, reason } = s.reminders.list(robin).find((r) => r.letter === key(n)).deliveries.find((d) => d.channel === channel);
      return [status, reason];
    },
    tries: () => s.db.all("SELECT DISTINCT tries FROM deliveries").map((r) => r.tries),
  });
  s.restart();
  // Ten letters each, so a DM and an email for all of them fit in one day.
  for (let n = 0; n < letters; n++) {
    const did = n < 10 ? robin : `did:example:p${Math.floor(n / 10)}`;
    if (n % 10 === 0) {
      await s.reminders.setDm(did, true);
      await s.reminders.setEmail(did, did === robin ? "robin@example.com" : `p${n}@example.com`);
      s.reminders.confirmEmail(fakes.outbox().at(-1).text.split("/#/confirm/")[1]);
    }
    await s.reminders.set(did, key(n), when);
  }
  s.asked = { dm: 0, email: 0 };
  s.now = NINE;
  t.after(() => { s.reminders.close(); ledgerDb.close(); rmSync(dir, { recursive: true }); });
  return s;
}

test("the whole channel waits after one refusal, and the other carries on", async (t) => {
  // More than one run's worth, so waiting emails can't crowd out the DMs.
  const s = await setup(t, { letters: 50 });
  s.broken.email = limit();
  for (let i = 0; i < 4; i++) await s.reminders.tick();
  assert.deepEqual(s.asked, { dm: 50, email: 1 });
  assert.equal(s.sent("dm"), 50);
  assert.deepEqual(s.reminders.waits(), [{ channel: "email", until: NINE + 6 * HOUR, reason: "DailyLimit" }]);
  // Nothing to wake up for until then.
  assert.equal(s.reminders.nextDue(), NINE + 6 * HOUR);

  s.restart();
  s.now = NINE + 6 * HOUR - 1;
  await s.reminders.tick();
  assert.equal(s.asked.email, 1, "kept after a restart");

  s.now++;
  s.broken = {};
  for (let i = 0; i < 2; i++) await s.reminders.tick();
  assert.equal(s.sent("email"), 50);
  assert.deepEqual(s.reminders.waits(), []);
  assert.equal(s.ledger.report().unconfirmed, 0);
});

test("waiting never uses up the tries, before or after the ledger was asked", async (t) => {
  for (const early of [true, false]) {
    const s = await setup(t);
    s.broken.email = limit(6 * HOUR, { early });
    for (let day = 0; day < 10; day++) {
      await s.reminders.tick();
      assert.deepEqual(s.of("email"), ["pending", "DailyLimit"]);
      s.now += 24 * HOUR;
    }
    assert.equal(s.asked.email, 10);
    assert.deepEqual(s.tries().sort(), [0, 1]);
    s.broken = {};
    await s.reminders.tick();
    assert.deepEqual([s.of("email"), s.sent("email"), s.sent("dm")], [["sent", null], 1, 1]);
  }
});

test("only a sensible wait counts, and it's at most a day", async (t) => {
  for (const wait of [0, -1, NaN, Infinity, "60000", null]) {
    const s = await setup(t);
    s.broken.dm = limit(wait);
    await s.reminders.tick();
    assert.deepEqual(s.reminders.waits(), [], String(wait));
    assert.equal(s.reminders.nextDue(), NINE + MINUTE, "tried again like any other refusal");
  }
  for (const [wait, until] of [[1, MINUTE], [90 * 24 * HOUR, 24 * HOUR]]) {
    const s = await setup(t);
    s.broken.dm = limit(wait);
    await s.reminders.tick();
    assert.equal(s.reminders.waits()[0].until, NINE + until);
  }
});

test("a wait doesn't change what final, stopped and unclear mean", async (t) => {
  const cases = [[{ final: true }, "failed"], [{ refused: false }, "sending"], [{ refused: false, stopped: true }, "pending"]];
  for (const [more, status] of cases) {
    const s = await setup(t);
    s.broken.dm = limit(HOUR, more);
    await s.reminders.tick();
    assert.equal(s.of("dm")[0], status);
    assert.deepEqual(s.reminders.waits(), []);
  }
});

test("turning it off or deleting while the channel waits still counts", async (t) => {
  const s = await setup(t, { letters: 3 });
  s.broken.dm = s.broken.email = limit();
  await s.reminders.tick();
  await s.reminders.setDm(robin, false);
  await s.reminders.turn(robin, key(0), { on: false, ...when });
  await s.reminders.remove(robin, key(1));
  s.broken = {};
  s.now += 6 * HOUR;
  await s.reminders.tick();
  assert.deepEqual([s.sent("dm"), s.sent("email")], [0, 1]);

  const gone = await setup(t);
  gone.broken.dm = gone.broken.email = limit();
  await gone.reminders.tick();
  await gone.reminders.forget(robin);
  assert.equal(gone.reminders.nextDue(), null);
  gone.broken = {};
  gone.now += 6 * HOUR;
  await gone.reminders.tick();
  assert.deepEqual([gone.sent("dm"), gone.sent("email"), gone.reminders.list(robin)], [0, 0, []]);
});

test("confirmation emails wait too, and people keep the address they have", async (t) => {
  const s = await setup(t);
  const later = { status: 503, message: "We can't send emails right now. Try again later." };
  // An unclear answer isn't a wait: this one may have gone out.
  s.broken.email = limit(HOUR, { refused: false });
  await assert.rejects(s.reminders.setEmail(sam, "sam@example.com"), { status: 503, message: /^We're not sure/ });
  assert.deepEqual(s.reminders.waits(), []);
  // A confirmation can be the first to find out.
  s.broken.email = limit();
  await assert.rejects(s.reminders.setEmail(sam, "sam@example.com"), later);
  assert.equal(s.reminders.waits()[0].reason, "DailyLimit");
  await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), later);
  await assert.rejects(s.reminders.setEmail(sam, "sam@example.com"), later);
  assert.equal(s.asked.email, 2);
  const { email, emailConfirmed } = s.reminders.settings(robin);
  assert.deepEqual([email, emailConfirmed], ["robin@example.com", true]);
  await s.reminders.tick();
  assert.deepEqual([s.asked.email, s.sent("dm")], [2, 1]);
  s.broken = {};
  s.now += 6 * HOUR;
  await s.reminders.setEmail(sam, "sam@example.com");
  await s.reminders.tick();
  assert.equal(s.sent("email"), 1);
});

test("if telling the old address finds the limit, the new one isn't tried", async (t) => {
  const s = await setup(t);
  s.broken.email = limit();
  await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), { status: 503 });
  assert.deepEqual([s.asked.email, s.reminders.waits().length], [1, 1]);
});

test("if we can't check someone's chat settings, they're told, and DMs wait if they have to", async (t) => {
  const s = await setup(t);
  const later = { status: 503, message: "We can't check your Bluesky chat settings right now. Try again later." };
  s.cannotCheck = new TypeError("fetch failed");
  await assert.rejects(s.reminders.setDm(sam, true), later);
  assert.deepEqual([s.reminders.waits(), s.reminders.settings(sam).dm], [[], false]);
  s.cannotCheck = limit(HOUR, { code: "SlowDown" });
  await assert.rejects(s.reminders.setDm(sam, true), later);
  assert.deepEqual(s.reminders.waits().map((w) => w.reason), ["SlowDown"]);
  // Turning them off never needs to check.
  await s.reminders.setDm(robin, false);
  assert.equal(s.reminders.settings(robin).dm, false);
});

test("one person checking their settings can't start or extend a wait for everyone", async (t) => {
  const s = await setup(t);
  const check = () => assert.rejects(s.reminders.setDm(sam, true), { status: 503 });
  let checks = 0;
  s.checked = () => checks++;
  for (const code of ["Http403", "NoAnswer", "NotConnected", "CantOpen", undefined]) {
    s.cannotCheck = limit(HOUR, { code });
    await check();
    assert.deepEqual(s.reminders.waits(), [], code);
  }
  // Robin's DM still goes.
  await s.reminders.tick();
  assert.equal(s.fakes.outbox().filter((m) => m.channel === "dm").length, 1);

  s.cannotCheck = limit(HOUR, { code: "SlowDown" });
  await check();
  const [{ until }] = s.reminders.waits();
  const before = checks;
  for (let i = 0; i < 5; i++) {
    s.now += 10 * MINUTE;
    await check();
  }
  assert.equal(checks, before, "nothing is asked while DMs wait");
  assert.equal(s.reminders.waits()[0].until, until);
  s.now = until;
  s.cannotCheck = null;
  assert.equal((await s.reminders.setDm(robin, true)).dm, true);
  assert.ok(checks > before);
});

test("starting over forgets the waits", async (t) => {
  const s = await setup(t);
  s.broken.dm = limit();
  await s.reminders.tick();
  s.reminders.clear();
  assert.deepEqual(s.reminders.waits(), []);
});

test("one that's already on its way stops if the channel starts waiting", async (t) => {
  // Sam's confirmation is asking the ledger when Robin's reminder hits the limit.
  const s = await setup(t);
  let go;
  const held = new Promise((resolve) => (go = resolve));
  s.during.switches = () => held;
  const sams = assert.rejects(s.reminders.setEmail(sam, "sam@example.com"), { status: 503, message: /can't send emails right now/ });
  for (let i = 0; i < 1000 && !s.asked.email; i++) await new Promise(setImmediate);
  assert.ok(s.asked.email);
  s.broken.email = limit();
  await s.reminders.tick();
  s.broken = {};
  const before = s.fakes.outbox().length;
  go();
  await sams;
  assert.equal(s.fakes.outbox().length, before);

  // The other way round: a reminder is asking when a confirmation hits it.
  const other = await setup(t);
  let claimed;
  const asking = new Promise((resolve) => (claimed = resolve));
  let answer;
  const answered = new Promise((resolve) => (answer = resolve));
  other.during.claim = ({ channel }) => channel === "email" && (claimed(), answered);
  const ticking = other.reminders.tick();
  await asking;
  other.broken.email = limit();
  await assert.rejects(other.reminders.setEmail(sam, "sam@example.com"), { status: 503 });
  other.broken = {};
  answer();
  await ticking;
  assert.deepEqual([other.sent("email"), other.of("email")[0], other.sent("dm")], [0, "pending", 1]);
  assert.ok(other.tries().includes(0), "it isn't counted");
  assert.equal(other.ledger.result({ did: robin, item: key(0), channel: "email" }).status, "not sent");
  other.during.claim = undefined;
  other.now += 6 * HOUR;
  await other.reminders.tick();
  assert.equal(other.sent("email"), 1);
});

test("a shorter wait never cuts a longer one short", async (t) => {
  const s = await setup(t);
  // Two confirmations on their way at once. The longer wait is saved first.
  let first;
  const held = new Promise((resolve) => (first = resolve));
  const problems = [limit(HOUR, { code: "Short" }), limit(5 * HOUR, { code: "Long" })];
  s.restart();
  const email = { find: async () => false, send: async () => { const p = problems.shift(); if (p.code === "Short") await held; throw p; } };
  const reminders = createReminders({ startOn: true, db: s.db, now: () => s.now, ledger: s.ledger, senders: { email }, appUrl: "http://localhost:1" });
  const short = assert.rejects(reminders.setEmail(sam, "sam@example.com"), { status: 503 });
  while (problems.length > 1) await new Promise(setImmediate);
  await assert.rejects(reminders.setEmail(robin, "r@example.com"), { status: 503 });
  first();
  await short;
  assert.deepEqual(reminders.waits(), [{ channel: "email", until: NINE + 5 * HOUR, reason: "Long" }]);
});
