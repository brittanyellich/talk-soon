import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { runTool } from "../src/agent-tools.js";
import { createFakeHost } from "../src/fake-host.js";
import { createSendLimits } from "../src/limits.js";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { PEOPLE } from "../src/people.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";
import { createLetters } from "../src/shared/letters.js";

// How many reminders go out in a day, and how many letters can wait for one.
const robin = "did:example:robin";
const sam = "did:example:sam";
const when = { opensOn: "2027-06-30", timeZone: "America/Los_Angeles" };
const NINE = Date.parse("2027-06-30T16:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LETTERS = "abcdefghijklmnopqrstuvwxyz234567";
const key = (n) => `3kabcdefgh${LETTERS[n >> 10]}${LETTERS[(n >> 5) & 31]}${LETTERS[n & 31]}`;
const hash = (label, value) => createHash("sha256").update(`${label} ${value}`).digest("hex");

function setup({ dmsPerDay, emailsPerDay } = {}) {
  const s = { now: Date.parse("2026-12-31T20:00:00Z"), db: openDatabase(), problem: null, unlisted: new Set() };
  const now = () => s.now;
  const fakes = createFakeSenders({ people: [robin, sam].map((did) => ({ did, dms: "all" })), now });
  const sender = (channel) => ({
    ...fakes[channel],
    async send(message) {
      if (!s.problem) return fakes[channel].send(message);
      if (!s.problem.early) await message.askLedger();
      throw s.problem;
    },
    find: async (...input) => !s.lost && fakes[channel].find(...input),
  });
  const { ledger } = openLocalLedger({ now });
  const senders = { dm: sender("dm"), email: sender("email") };
  // Running it again is the same as a restart.
  s.start = () => (s.reminders = createReminders({ startOn: true, db: s.db, now, ledger, senders, appUrl: "http://localhost:1", keyed: hash, dmsPerDay, emailsPerDay,
    canReach: (channel, to) => !s.unlisted.has(to) }));
  s.start();
  const went = (to) => fakes.outbox().filter((m) => !/^(confirm|changed)\//.test(m.key) && (!to || m.key.startsWith(`${to}/`)));
  return Object.assign(s, {
    ledger, went, outbox: fakes.outbox,
    sent: (to) => went(to).length,
    async email(did, address) {
      await s.reminders.setEmail(did, address);
      s.reminders.confirmEmail(fakes.outbox().at(-1).text.split("/#/confirm/")[1]);
    },
    async add(did, from, to, day = when) {
      for (let n = from; n < to; n++) await s.reminders.set(did, key(n), day);
    },
    async at(time) {
      s.now = time;
      for (let i = 0; i < 30 && s.reminders.nextDue() <= s.now && s.reminders.nextDue() !== null; i++) await s.reminders.tick();
    },
    tries: () => s.db.all("SELECT DISTINCT tries FROM deliveries WHERE status = 'pending'").map((r) => r.tries),
  });
}
const refused = (more) => Object.assign(new Error("No"), { refused: true, code: "Busy", ...more });

test("one person gets at most 20 in a day, DMs and emails together, and the rest wait", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.email(robin, "robin@example.com");
  await s.add(robin, 0, 25);
  await s.at(NINE);
  assert.equal(s.sent(), 20);
  assert.deepEqual(s.tries(), [0]);
  assert.equal(s.reminders.nextDue(), NINE + DAY);

  s.start();
  await s.at(NINE + DAY - 1);
  assert.equal(s.sent(), 20, "still counted after a restart");
  await s.at(NINE + DAY);
  assert.equal(s.sent(), 40);
  await s.at(NINE + 2 * DAY);
  assert.equal(s.sent(), 50);
  assert.equal(new Set(s.went().map((m) => m.key)).size, 50);
  assert.equal(s.reminders.nextDue(), null);
});

test("someone over their limit doesn't keep anyone else waiting", async () => {
  const s = setup();
  for (const did of [robin, sam]) await s.reminders.setDm(did, true);
  await s.add(robin, 0, 300);
  await s.add(sam, 300, 301);
  s.now = NINE;
  await s.reminders.tick(); // Just one run.
  assert.deepEqual([s.sent(robin), s.sent(sam)], [20, 1]);
  assert.deepEqual(s.reminders.waits(), []);
});

test("paused DMs don't use up the limit, and can't go over it afterwards", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.email(robin, "robin@example.com");
  await s.add(robin, 0, 15);
  await s.reminders.setSwitch("dms", false);
  await s.at(NINE);
  assert.deepEqual([...new Set(s.went().map((m) => m.channel))], ["email"]);
  assert.equal(s.sent(), 15);
  await s.reminders.setSwitch("dms", true);
  await s.at(NINE + MINUTE);
  assert.equal(s.sent(), 20);
  await s.at(NINE + DAY);
  assert.equal(s.sent(), 30);
});

test("one that's stopped by a pause doesn't count", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.add(robin, 0, 1);
  const { claim } = s.ledger;
  s.ledger.claim = async (input) => {
    const answer = claim(input);
    await s.reminders.setSwitch("sending", false);
    return answer;
  };
  s.now = NINE;
  await s.reminders.tick();
  assert.equal(s.sent(), 0);
  assert.equal(s.db.get("SELECT count(*) AS n FROM sent_reminders").n, 0);
});

test("there's room again a day after each one, not all at midnight", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.add(robin, 0, 15);
  await s.add(robin, 15, 30, { ...when, timeZone: "Pacific/Honolulu" }); // Three hours later.
  await s.at(NINE);
  await s.at(NINE + 3 * HOUR);
  assert.equal(s.sent(), 20);
  await s.at(NINE + DAY - 1);
  assert.equal(s.sent(), 20);
  await s.at(NINE + DAY);
  assert.equal(s.sent(), 30);
});

test("one that may have gone out counts, and one that clearly didn't doesn't", async () => {
  const counted = (s) => s.db.get("SELECT count(*) AS n FROM sent_reminders").n;
  for (const [problem, n] of [[new Error("No clear answer"), 1], [refused(), 0], [refused({ early: true }), 0],
    [refused({ refused: false, final: true }), 0], [refused({ refused: false, stopped: true }), 0], [refused({ wait: HOUR }), 0]]) {
    const s = setup();
    await s.reminders.setDm(robin, true);
    await s.add(robin, 0, 1);
    s.now = NINE;
    Object.assign(s, { problem, lost: true });
    await s.reminders.tick();
    assert.equal(counted(s), n, JSON.stringify(problem));
  }
  // It counts from before it's handed over, in case everything stops there.
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.add(robin, 0, 1);
  s.now = NINE;
  let during;
  const { claim } = s.ledger;
  s.ledger.claim = (input) => {
    during = counted(s);
    return claim(input);
  };
  await s.reminders.tick();
  assert.equal(during, 1);
});

test("the whole site's DMs stop at the limit, and emails carry on", async () => {
  const s = setup({ dmsPerDay: 3 });
  for (const did of [robin, sam]) await s.reminders.setDm(did, true);
  await s.email(sam, "sam@example.com");
  await s.add(robin, 0, 4);
  await s.add(sam, 4, 6);
  await s.at(NINE);
  const by = (channel) => s.went().filter((m) => m.channel === channel).length;
  assert.deepEqual([by("dm"), by("email")], [3, 2]);
  assert.deepEqual(s.reminders.waits(), [{ channel: "dm", until: NINE + DAY, reason: "OurDailyLimit" }]);
  assert.equal(s.reminders.nextDue(), NINE + DAY);
  assert.deepEqual(s.tries(), [0]);
  s.start();
  await s.at(NINE + DAY - 1);
  assert.equal(by("dm"), 3);
  await s.at(NINE + DAY);
  assert.deepEqual([by("dm"), s.reminders.nextDue()], [6, null]);
});

test("without a sensible limit for DMs, it's 300", () => {
  for (const [dmsPerDay, most] of [[1, 1], [500, 500], ...[undefined, null, 0, -1, 1.5, NaN, Infinity, "500", ""].map((v) => [v, 300])]) {
    const db = openDatabase();
    createReminders({ db, now: () => NINE, ledger: {}, appUrl: "http://localhost:1" });
    const limits = createSendLimits({ db, now: () => NINE, hash, dmsPerDay });
    for (let n = 0; n < most; n++) {
      assert.equal(limits.channelFree("dm"), 0, `${dmsPerDay}`);
      limits.count({ did: `did:example:p${n}`, channel: "dm", attempt: `${n}` });
      limits.count({ did: `did:example:p${n}`, channel: "email", attempt: `email ${n}` });
    }
    assert.equal(limits.channelFree("dm"), NINE + DAY, `${dmsPerDay}`);
    assert.equal(limits.channelFree("email"), 0);
  }
});

test("deleting the account doesn't reset the limit, and nothing says whose it was", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.add(robin, 0, 20);
  await s.at(NINE);
  await s.reminders.forget(robin);
  assert.equal(JSON.stringify(s.db.all("SELECT * FROM sent_reminders")).includes("robin"), false);
  s.now += MINUTE;
  await s.reminders.setDm(robin, true);
  await s.add(robin, 20, 21, { ...when, opensOn: "2027-07-01" });
  await s.at(NINE + DAY - 1);
  assert.equal(s.sent(), 20);
  await s.at(NINE + DAY);
  assert.equal(s.sent(), 21);
  s.now += DAY;
  await s.reminders.tick();
  assert.deepEqual(s.db.all("SELECT * FROM sent_reminders"), [], "deleted after a day");
  await s.add(robin, 21, 22, { ...when, opensOn: "2027-07-08" });
  await s.at(NINE + 8 * DAY);
  assert.equal(s.db.all("SELECT * FROM sent_reminders").length, 1);
  s.reminders.clear();
  assert.deepEqual(s.db.all("SELECT * FROM sent_reminders"), []);
});

test("500 letters can wait for a reminder, and the next is refused", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.reminders.setDm(sam, true);
  assert.equal(s.reminders.room(robin), 500);
  await s.add(robin, 0, 499);
  const full = { status: 409, code: "TooManyReminders", message: /500 letters waiting/ };
  // Both at once, and there's only room for one.
  const both = await Promise.allSettled([499, 500].map((n) => s.reminders.set(robin, key(n), when)));
  assert.deepEqual(both.map((r) => r.status), ["fulfilled", "rejected"]);
  assert.equal(s.reminders.room(robin), 0);
  await assert.rejects(s.reminders.set(robin, key(500), when), full);
  await assert.rejects(s.reminders.turn(robin, key(500), { on: true, ...when }), full);

  // Everything that doesn't need more room still works.
  const later = { ...when, opensOn: "2027-08-01" };
  await s.reminders.set(robin, key(0), later);
  assert.equal(s.reminders.list(robin).find((r) => r.letter === key(0)).opensOn, "2027-08-01");
  await s.reminders.turn(robin, key(0), { on: true, ...later });
  await s.reminders.set(robin, key(600), { ...when, opensOn: "2026-01-01" });
  await s.reminders.turn(robin, key(500), { on: false, ...when });
  await s.reminders.set(sam, key(700), when);
  assert.equal(s.reminders.room(robin), 0);

  await s.reminders.turn(robin, key(1), { on: false, ...when });
  await s.reminders.turn(robin, key(500), { on: true, ...when });
  await assert.rejects(s.reminders.turn(robin, key(1), { on: true, ...when }), full);
  await s.reminders.remove(robin, key(2));
  await s.reminders.set(robin, key(501), when);
  assert.equal(s.reminders.room(robin), 0);
});

test("the list has each letter's own deliveries, in order", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.reminders.setDm(sam, true);
  await s.add(robin, 0, 3);
  await s.add(sam, 0, 1);
  s.db.run("DELETE FROM deliveries");
  for (const [did, n, channel, status, reason] of [
    [robin, 1, "email", "failed", "Gone"], [robin, 0, "email", "sent", null], [sam, 0, "dm", "failed", "Hers"], [robin, 1, "dm", "sent", null],
  ]) s.db.run("INSERT INTO deliveries (did, letter, channel, status, next_try, reason) VALUES (?, ?, ?, ?, 0, ?)", did, key(n), channel, status, reason);
  const list = s.reminders.list(robin);
  assert.deepEqual(list.map((r) => [r.letter, r.deliveries]).sort(([a], [b]) => a.localeCompare(b)), [
    [key(0), [{ channel: "email", status: "sent", reason: null }]],
    [key(1), [{ channel: "dm", status: "sent", reason: null }, { channel: "email", status: "failed", reason: "Gone" }]],
    [key(2), []],
  ]);
});

test("the last place can't be taken twice while the ledger is saving a date", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.add(robin, 0, 1);
  // Turned back on, then forgotten here, so only the ledger's part is left.
  await s.reminders.turn(robin, key(0), { on: false, ...when });
  await s.reminders.turn(robin, key(0), { on: true, ...when });
  await s.reminders.setDm(robin, false);
  await s.reminders.setDm(robin, true);
  assert.deepEqual(s.reminders.list(robin), []);
  await s.add(robin, 1, 500);
  const { record } = s.ledger;
  s.ledger.record = async (input) => {
    s.ledger.record = record;
    await s.add(robin, 500, 501);
    return record(input);
  };
  await assert.rejects(s.reminders.set(robin, key(0), when), { code: "TooManyReminders" });
  assert.equal(s.reminders.list(robin).filter((r) => !r.done).length, 500);
  await s.reminders.remove(robin, key(1));
  await s.reminders.set(robin, key(0), when);
  assert.equal(s.reminders.list(robin).some((r) => r.letter === key(0) && !r.done), true);
});

test("a letter from an agent is still saved when there's no room for its reminder", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.add(robin, 0, 500);
  const host = createFakeHost({ people: PEOPLE });
  const call = async (_, name, more) => host.call(robin, name, more);
  // An agent can only add to letters that are already there.
  await createLetters({ did: robin, call }).seal({ text: "Made-up first", ...when, now: s.now });
  const input = { id: "00000000-0000-4000-8000-000000000000", text: "Made-up hello", opens_on: when.opensOn, time_zone: when.timeZone };
  const { value } = await runTool({
    name: "create_letter", did: robin, reminders: s.reminders, now: s.now, appUrl: "http://localhost:1", input, call,
  });
  assert.equal(value.saved, "new");
  assert.equal(value.reminder, "No reminder is set for this letter.");
});

test("reminders, confirmations and notes together stay within the daily email limit", async () => {
  const s = setup({ emailsPerDay: 12 });
  await s.email(robin, "robin@example.com");
  await s.email(robin, "new@example.com"); // Also tells the old address.
  await s.add(robin, 0, 15);
  await s.at(NINE - HOUR);
  await s.email(sam, "sam@example.com");
  await s.at(NINE);
  const emails = () => s.outbox().filter((m) => m.to?.includes("@")).length;
  const before = emails();
  assert.equal(before - s.sent(), 4);
  assert.equal(s.sent(), 11, "only the one from the last day counts");
  assert.deepEqual(s.reminders.waits().map((w) => [w.channel, w.reason, w.until]), [["email", "OurDailyLimit", NINE - HOUR + DAY]]);
  assert.deepEqual(s.tries(), [0]);
  await s.at(NINE + DAY);
  assert.equal(s.sent(), 15);
});

test("without the setting, emails only have the limit for each person", async () => {
  const s = setup();
  await s.email(robin, "robin@example.com");
  await s.add(robin, 0, 15);
  await s.at(NINE);
  assert.equal(s.sent(), 15);
});

test("an old address is only told with a confirmation that was counted", async () => {
  const s = setup({ emailsPerDay: 200 });
  const rows = () => s.db.all("SELECT person FROM confirmation_emails").map((r) => (r.person ? "confirmation" : "note")).sort().join();
  const notes = () => s.outbox().filter((m) => m.key.startsWith("changed/")).length;
  await s.email(robin, "a@example.com");
  assert.deepEqual([rows(), notes()], ["confirmation", 0]);
  await s.email(robin, "b@example.com");
  assert.deepEqual([rows(), notes()], ["confirmation,confirmation,note", 1]);
  await s.email(robin, "c@example.com");
  assert.deepEqual([rows(), notes()], ["confirmation,confirmation,confirmation,note,note", 2]);
  // Over the limit, so nobody is told anything.
  await assert.rejects(s.reminders.setEmail(robin, "d@example.com"), { status: 429 });
  assert.deepEqual([rows().split(",").length, notes()], [5, 2]);
  assert.equal(s.reminders.settings(robin).email, "c@example.com");
});

test("a note is counted if the old address was only confirmed while the change was being saved", async () => {
  const s = setup();
  await s.reminders.setEmail(robin, "a@example.com");
  const token = s.outbox().at(-1).text.split("/#/confirm/")[1];
  const { record } = s.ledger;
  s.ledger.record = async (input) => {
    s.ledger.record = record;
    s.reminders.confirmEmail(token);
    return record(input);
  };
  await s.reminders.setEmail(robin, "b@example.com");
  assert.equal(s.outbox().filter((m) => m.key.startsWith("changed/")).length, 1);
  assert.equal(s.db.get("SELECT count(*) AS n FROM confirmation_emails WHERE person = ''").n, 1);
});

test("no note is counted if the same address is confirmed while a new link is on its way", async () => {
  const s = setup();
  await s.reminders.setEmail(robin, "a@example.com");
  const token = s.outbox().at(-1).text.split("/#/confirm/")[1];
  const again = s.reminders.setEmail(robin, "a@example.com");
  s.reminders.confirmEmail(token);
  await again;
  assert.equal(s.outbox().filter((m) => m.key.startsWith("changed/")).length, 0);
  assert.equal(s.db.get("SELECT count(*) AS n FROM confirmation_emails WHERE person <> ''").n, 2);
  assert.equal(s.db.get("SELECT count(*) AS n FROM confirmation_emails WHERE person = ''").n, 0);
});

test("what can't go out because of the list doesn't count towards any limit", async () => {
  const s = setup({ dmsPerDay: 2, emailsPerDay: 20 });
  await s.reminders.setDm(robin, true);
  await s.reminders.setDm(sam, true);
  await s.email(robin, "robin@example.com");
  await s.add(robin, 0, 3);
  await s.add(sam, 3, 5);
  s.unlisted.add(robin).add("robin@example.com");
  await s.at(NINE);
  assert.equal(s.sent(robin), 0);
  assert.equal(s.sent(sam), 2, "robin's DMs took none of the site's two");
  assert.equal(s.db.get("SELECT count(*) AS n FROM sent_reminders").n, 2);
  s.unlisted.clear();
  await s.at(NINE + DAY);
  assert.equal(s.sent(robin), 5, "three emails, and the two DMs there's room for");
});

test("an address that isn't on the list doesn't use up a confirmation email", async () => {
  const s = setup();
  s.unlisted.add("robin@example.com");
  for (let i = 0; i < 6; i++) await assert.rejects(s.reminders.setEmail(robin, "robin@example.com"));
  assert.equal(s.db.get("SELECT count(*) AS n FROM confirmation_emails").n, 0);
  s.unlisted.clear();
  await s.email(robin, "robin@example.com");
});

test("being over the limit doesn't bring a later try forward", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.add(robin, 0, 22);
  await s.at(NINE);
  assert.equal(s.sent(), 20);
  const [first, second] = s.db.all("SELECT letter FROM deliveries WHERE status = 'pending' ORDER BY letter");
  s.db.run("UPDATE deliveries SET next_try = ? WHERE letter = ?", NINE + MINUTE, first.letter);
  s.db.run("UPDATE deliveries SET next_try = ? WHERE letter = ?", NINE + 2 * DAY, second.letter);
  await s.at(NINE + MINUTE);
  assert.deepEqual(
    s.db.all("SELECT next_try FROM deliveries WHERE status = 'pending' ORDER BY next_try").map((r) => r.next_try),
    [NINE + DAY, NINE + 2 * DAY]);
});

// How /health sees it: late once the oldest has waited more than 30 minutes.
const isLate = (s) => {
  const oldest = s.reminders.oldestWaiting();
  return oldest !== null && s.now - oldest > 30 * MINUTE;
};

test("someone over their own limit isn't late until 30 minutes after there's room", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.add(robin, 0, 21);
  await s.at(NINE);
  assert.equal(s.sent(), 20);
  await s.at(NINE + 31 * MINUTE);
  assert.equal(isLate(s), false);
  s.start();
  await s.at(NINE + 23 * HOUR);
  assert.equal(isLate(s), false);

  // There's room, but it can't go out.
  s.problem = refused({ early: true, wait: HOUR });
  await s.at(NINE + DAY);
  assert.equal(s.reminders.oldestWaiting(), NINE + DAY);
  s.now = NINE + DAY + 30 * MINUTE;
  assert.equal(isLate(s), false);
  s.now += 1;
  assert.equal(isLate(s), true);

  s.problem = null;
  await s.at(NINE + DAY + HOUR);
  assert.equal(s.sent(), 21);
  assert.equal(s.reminders.oldestWaiting(), null);
});

test("someone over their limit doesn't hide anyone else's late reminder", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.email(sam, "sam@example.com");
  await s.add(robin, 0, 21);
  await s.add(sam, 21, 22);
  s.unlisted.add("sam@example.com");
  await s.at(NINE);
  assert.equal(s.sent(robin), 20);
  assert.equal(s.sent(sam), 0);
  s.now = NINE + 31 * MINUTE;
  assert.equal(s.reminders.oldestWaiting(), NINE);
  assert.equal(isLate(s), true);
});

test("over the limit, one of theirs that's stuck on its way is still late", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.add(robin, 0, 22);
  await s.at(NINE);
  const [stuck] = s.db.all("SELECT letter FROM deliveries WHERE status = 'pending' ORDER BY letter");
  for (const [status, outcome] of [["sending", null], ["reporting", "pending"]]) {
    s.db.run("UPDATE deliveries SET status = ?, outcome = ?, due = ?, next_try = ? WHERE letter = ?", status, outcome, NINE, NINE + DAY, stuck.letter);
    s.db.run("UPDATE deliveries SET next_try = ? WHERE status = 'pending'", NINE + MINUTE);
    await s.at(NINE + MINUTE);
    assert.equal(s.reminders.oldestWaiting(), NINE, status);
    s.now = NINE;
  }
});

test("a reminder held back by the site's own limit is late, even for someone who just had room again", async () => {
  const s = setup({ dmsPerDay: 20 });
  await s.reminders.setDm(robin, true);
  await s.reminders.setDm(sam, true);
  await s.add(sam, 0, 1);
  await s.add(robin, 1, 22);
  await s.at(NINE);
  s.now = NINE + 31 * MINUTE;
  assert.equal(isLate(s), true, "the site's limit");

  const t = setup({ dmsPerDay: 20 });
  await t.reminders.setDm(robin, true);
  await t.add(robin, 0, 21);
  await t.at(NINE);
  t.db.run("INSERT INTO sent_reminders (attempt, person, channel, sent) VALUES ('other', 'other', 'dm', ?)", NINE + HOUR);
  t.db.run("UPDATE sent_reminders SET sent = ? WHERE rowid IN (SELECT rowid FROM sent_reminders WHERE person != 'other' LIMIT 19)", NINE + HOUR);
  await t.at(NINE + DAY);
  assert.equal(t.sent(), 20, "the site has no room, though robin does");
  t.now = NINE + DAY + 31 * MINUTE;
  assert.equal(isLate(t), true);
});

// Moves the clock on once, while the ledger is answering `name`.
const slowly = (s, name, time) => {
  const real = s.ledger[name];
  s.ledger[name] = async (input) => {
    s.ledger[name] = real;
    s.now += time;
    return real(input);
  };
};
// The most that went out in any 24 hours.
const mostInADay = (list) => Math.max(...list.map((a) => list.filter((b) => b.at > a.at - DAY && b.at <= a.at).length));

test("a day starts when a reminder is handed over, not while the ledger is being asked", async () => {
  for (const [limit, who] of [[{}, "the person"], [{ dmsPerDay: 20 }, "the site"], [{ dmsPerDay: 20 }, "two people"]]) {
    const s = setup(limit);
    for (const did of [robin, sam]) await s.reminders.setDm(did, true);
    await s.add(robin, 0, who === "two people" ? 10 : 21);
    if (who === "two people") await s.add(sam, 10, 21);
    slowly(s, "claim", 2000);
    await s.at(NINE);
    assert.equal(s.sent(), 20);
    s.start();
    await s.at(NINE + DAY);
    assert.equal(s.sent(), 20, who);
    await s.at(NINE + DAY + MINUTE);
    assert.equal(s.sent(), 21);
    assert.equal(mostInADay(s.went()), 20, who);
  }
});

test("someone's reminders aren't late until there's really room again", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.add(robin, 0, 21);
  slowly(s, "claim", 2000);
  await s.at(NINE);
  assert.equal(s.reminders.oldestWaiting(), NINE + DAY + 2000);
  assert.equal(s.reminders.nextDue(), NINE + DAY + 2000);
});

test("a crash while the ledger is being asked still counts, from when it was asked", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.add(robin, 0, 1);
  s.now = NINE;
  let asked;
  const stuck = new Promise((resolve) => (asked = resolve));
  s.ledger.claim = () => (asked(), new Promise(() => {}));
  s.reminders.tick();
  await stuck;
  assert.deepEqual(s.db.all("SELECT sent FROM sent_reminders").map((r) => r.sent), [NINE]);
});

test("confirmations and notes count from when they're handed over", async () => {
  const s = setup({ emailsPerDay: 20 });
  await s.email(robin, "a@example.com");
  s.now += DAY;
  slowly(s, "record", 3000);
  await s.reminders.setEmail(robin, "b@example.com");
  const [note, confirmation] = s.outbox().slice(-2);
  const sent = (which) => s.db.all(`SELECT sent FROM confirmation_emails WHERE sent > ? AND person ${which} ''`, s.now - DAY).map((r) => r.sent);
  assert.match(note.key, /^changed\//);
  assert.deepEqual(sent("="), [note.at]);
  assert.deepEqual(sent("<>"), [confirmation.at]);
  assert.equal(note.at, s.now);
});

test("an address can't be changed if the limit is too small for both emails", async () => {
  for (const emailsPerDay of [1, 2]) {
    const s = setup({ emailsPerDay });
    await s.email(robin, "a@example.com");
    s.now += DAY + 1;
    let asked = 0;
    const { record } = s.ledger;
    s.ledger.record = (input) => (asked++, record(input));
    await assert.rejects(s.reminders.setEmail(robin, "b@example.com"), { status: 429 });
    assert.deepEqual([s.outbox().length, asked], [1, 0], `${emailsPerDay}`);
    const { email, confirmed } = s.db.get("SELECT email, confirmed FROM people WHERE did = ?", robin);
    assert.deepEqual([email, confirmed], ["a@example.com", 1]);
  }
  const s = setup({ emailsPerDay: 3 });
  await s.email(robin, "a@example.com");
  s.now += DAY + 1;
  await s.email(robin, "b@example.com");
  assert.equal(s.outbox().length, 3);
});

const august = { ...when, opensOn: "2027-08-01" };
const waiting = (s) => s.reminders.list(robin).filter((r) => !r.done).length;
// As many as there's room for, up to `most`.
const fill = async (s, most = 501) => {
  let added = 0;
  for (; added < most; added++)
    try {
      await s.add(robin, added + 1, added + 2, { ...when, opensOn: "2027-09-01" });
    } catch (error) {
      assert.equal(error.code, "TooManyReminders");
      break;
    }
  return added;
};
// The first letter's old day comes while the ledger is saving its new one.
async function moving({ fails = false, lost = false } = {}) {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.add(robin, 0, 1);
  if (!fails) await s.reminders.setSwitch("sending", false);
  const { record } = s.ledger;
  s.ledger.record = async (input) => {
    s.ledger.record = record;
    if (!lost) await comes();
    const answer = await record(input);
    if (lost) throw new Error("Lost");
    return answer;
  };
  // Ends up as "failed", or stays "pending".
  async function comes() {
    if (fails) s.problem = refused({ refused: false, final: true, early: true });
    await s.at(NINE);
    s.problem = null;
    assert.deepEqual(s.reminders.list(robin).map((r) => [r.done, r.deliveries[0].status]), [[true, fails ? "failed" : "pending"]]);
    s.added = await fill(s);
  }
  return Object.assign(s, { comes });
}
const first = (s) => s.reminders.list(robin).find((r) => r.letter === key(0));

test("a letter keeps its place if its old day comes while it's moving to a new one", async () => {
  for (const fails of [false, true]) {
    const s = await moving({ fails });
    await s.reminders.set(robin, key(0), august);
    assert.equal(s.added, 499);
    assert.equal(waiting(s), 500);
    assert.equal(first(s).opensOn, august.opensOn);
    await s.reminders.setSwitch("sending", true);
    await s.at(NINE + HOUR);
    assert.equal(s.sent(), 0, "the old day's reminder doesn't go out");
    await s.reminders.remove(robin, key(1));
    assert.equal(s.reminders.room(robin), 1, "only one place each");
    await s.at(Date.parse("2027-08-01T16:00:00Z"));
    assert.equal(s.sent(), 1);
    assert.equal(s.reminders.room(robin), 2);
  }
});

test("it keeps its place until the daily job, if we never heard from the ledger", async () => {
  for (const fails of [false, true]) {
    const s = await moving({ fails, lost: true });
    await assert.rejects(s.reminders.set(robin, key(0), august), { status: 503 });
    s.start();
    await s.comes();
    assert.equal(s.added, 499);
    await s.reminders.settleChanges();
    assert.equal(first(s).opensOn, august.opensOn);
    assert.equal(waiting(s), 500);
    await s.reminders.setSwitch("sending", true);
    await s.at(NINE + HOUR);
    assert.equal(s.sent(), 0);
    await s.reminders.remove(robin, key(0));
    assert.equal(s.reminders.room(robin), 1);
  }
});

test("a place is only kept until the move is settled", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.add(robin, 0, 2);
  const kept = () => s.db.get("SELECT count(moving) AS n FROM reminders").n;
  await s.reminders.set(robin, key(0), august);
  assert.equal(kept(), 0);
  const { record } = s.ledger;
  s.ledger.record = async () => { throw new Error("Lost"); };
  await assert.rejects(s.reminders.set(robin, key(1), august), { status: 503 });
  s.ledger.record = record;
  assert.equal(kept(), 1);
  await s.at(NINE);
  assert.equal(s.sent(), 1);
  assert.equal(s.reminders.room(robin), 498);
  await s.reminders.settleChanges();
  assert.deepEqual([kept(), s.reminders.room(robin)], [0, 499]);
});

test("settling one move doesn't take away the place kept for a newer one", async () => {
  const marks = (s) => s.db.get("SELECT count(moving) AS n FROM reminders").n;
  // The ledger saves the change, but we don't hear about it.
  const lose = (s, real) => {
    s.ledger.record = async (input) => {
      s.ledger.record = real;
      await real(input);
      throw new Error("Lost");
    };
  };

  // It starts while the daily job is finishing.
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.add(robin, 0, 1);
  const { record, tidy } = s.ledger;
  s.ledger.tidy = async (input) => {
    s.ledger.tidy = tidy;
    lose(s, record);
    await assert.rejects(s.reminders.set(robin, key(0), august), { status: 503 });
    return tidy(input);
  };
  await s.reminders.settleChanges();
  assert.equal(marks(s), 1);
  await s.reminders.settleChanges();
  assert.deepEqual([marks(s), first(s).opensOn], [0, august.opensOn]);

  // It starts while an older move of the same letter is waiting for the ledger.
  const t = setup();
  await t.reminders.setDm(robin, true);
  await t.add(robin, 0, 1);
  const real = t.ledger.record;
  t.ledger.record = async (input) => {
    lose(t, real);
    await assert.rejects(t.reminders.set(robin, key(0), august), { status: 503 });
    return real(input);
  };
  await t.reminders.set(robin, key(0), { ...when, opensOn: "2027-07-15" });
  assert.equal(marks(t), 1);
  await t.reminders.settleChanges();
  assert.deepEqual([marks(t), first(t).opensOn], [0, august.opensOn]);
});

test("a letter that lost its place doesn't wait again, even from the daily job", async () => {
  const s = await moving({ fails: true, lost: true });
  await assert.rejects(s.reminders.set(robin, key(0), august), { status: 503 });
  s.db.run("UPDATE reminders SET moving = NULL");
  await s.comes();
  assert.equal(s.added, 500);
  await s.reminders.settleChanges();
  assert.equal(waiting(s), 500);
  assert.deepEqual([first(s).done, first(s).deliveries[0].status], [true, "failed"]);

  const t = await moving({ fails: true });
  const { record } = t.ledger;
  t.ledger.record = async (input) => {
    t.db.run("UPDATE reminders SET moving = NULL");
    return record(input);
  };
  await assert.rejects(t.reminders.set(robin, key(0), august), { code: "TooManyReminders" });
  assert.equal(waiting(t), 500);
});

test("letters whose day has come keep their places until their reminders go out", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.add(robin, 0, 30);
  await s.at(NINE);
  assert.equal(s.sent(), 20);
  assert.equal(s.reminders.room(robin), 490);
  await s.at(NINE + DAY);
  assert.equal(s.reminders.room(robin), 500);
});
