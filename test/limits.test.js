import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { LIMITS, countConfirmation, createLimits, createSendLimits, memoryCounters, tidyConfirmations, visitor } from "../src/limits.js";
import { openDatabase } from "../src/node-database.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ask = (route, ip, headers = {}) => {
  const [method, path] = route.split(" ");
  return new Request(`https://talksoon.at${path}`, { method, headers: { ...(ip && { "cf-connecting-ip": ip }), ...headers } });
};
const start = (time = 0) => {
  const clock = { time };
  const logs = [];
  const limits = createLimits({ counters: memoryCounters(() => clock.time), log: (line) => logs.push(line) });
  return { clock, logs, limits };
};
const times = async (n, work) => { for (let i = 0; i < n; i++) await work(); };
const tooMany = { status: 429, code: "TooManyTries", message: "Too many tries. Wait a minute and try again.", retryAfter: 60 };
const notWorking = { status: 503, code: "TryLater" };

test("each limit by internet address refuses at its number, then works again", async () => {
  for (const [route, most] of [["POST /api/sign-in", 30], ["POST /api/session", 60], ["GET /", 600], ["POST /api/confirm", 600]]) {
    const { clock, limits } = start();
    await times(most, () => limits.request(ask(route, "192.0.2.1")));
    await assert.rejects(limits.request(ask(route, "192.0.2.1")), tooMany);
    // Someone else isn't affected.
    await limits.request(ask(route, "192.0.2.2"));
    clock.time += MINUTE;
    await limits.request(ask(route, "192.0.2.1"));
  }
});

test("the two sign-in limits are counted separately, and count as requests too", async () => {
  const { limits } = start();
  await times(30, () => limits.request(ask("POST /api/sign-in", "192.0.2.1")));
  await times(60, () => limits.request(ask("POST /api/session", "192.0.2.1")));
  await times(510, () => limits.request(ask("GET /", "192.0.2.1")));
  await assert.rejects(limits.request(ask("GET /", "192.0.2.1")), tooMany);
  // Signing out and the page's own setup aren't sign-ins.
  const other = start();
  await times(50, () => other.limits.request(ask("DELETE /api/session", "192.0.2.1")));
  await times(50, () => other.limits.request(ask("GET /api/sign-in", "192.0.2.1")));
});

test("the account limit refuses at its number, then works again", async () => {
  const { clock, limits } = start();
  const save = (did) => limits.account(did, "PUT", "/api/reminder", {});
  await times(300, () => save("did:example:robin"));
  await assert.rejects(save("did:example:robin"), tooMany);
  await save("did:example:sam");
  clock.time += MINUTE;
  await save("did:example:robin");
});

test("turning things off, deleting and signing out get past the account limit", async () => {
  const { limits } = start();
  const did = "did:example:robin";
  await times(300, () => limits.account(did, "GET", "/api/settings"));
  for (const path of ["/api/delivery", "/api/dm", "/api/reminder/on"]) {
    await limits.account(did, "PUT", path, { on: false });
    await assert.rejects(limits.account(did, "PUT", path, { on: true }), tooMany);
    await assert.rejects(limits.account(did, "PUT", path, {}), tooMany);
  }
  for (const path of ["/api/me", "/api/email", "/api/agents", "/api/reminder", "/api/session"])
    await limits.account(did, "DELETE", path, {});
  // "on" means nothing for other addresses, so it doesn't help there.
  await assert.rejects(limits.account(did, "PUT", "/api/email", { email: "a@example.com", on: false }), tooMany);
});

test("turning DMs on has a smaller limit for each person, and turning them off has none", async () => {
  const { clock, limits } = start();
  const dm = (did, on) => limits.account(did, "PUT", "/api/dm", { on });
  await times(10, () => dm("did:example:robin", true));
  await assert.rejects(dm("did:example:robin", true), tooMany);
  await dm("did:example:robin", false);
  await limits.account("did:example:robin", "GET", "/api/settings");
  await limits.account("did:example:robin", "PUT", "/api/delivery", { on: true });
  await dm("did:example:sam", true);
  // It's a counter of its own, so if only that one is missing, this is refused.
  const { DM_CHECKS, ...others } = memoryCounters();
  await assert.rejects(createLimits({ counters: others, log() {} }).account("did:example:sam", "PUT", "/api/dm", { on: true }), notWorking);
  // Signing in has its own count.
  await limits.request(ask("POST /api/sign-in", "192.0.2.1"));
  clock.time += MINUTE;
  await dm("did:example:robin", true);
});

test("an admin can always turn sending off", async () => {
  const { limits } = start();
  const turn = (on) => limits.account("did:example:sam", "PUT", "/api/admin/switch", { name: "sending", on });
  await times(300, () => turn(true));
  await assert.rejects(turn(true), tooMany);
  await turn(false);
});

test("only cf-connecting-ip says where a request came from", async () => {
  const { limits } = start();
  const forged = (n) => ({ "x-forwarded-for": `198.51.100.${n}`, "x-real-ip": `198.51.100.${n}`, forwarded: `for=198.51.100.${n}` });
  await times(30, () => limits.request(ask("POST /api/sign-in", "192.0.2.1", forged(1))));
  await assert.rejects(limits.request(ask("POST /api/sign-in", "192.0.2.1", forged(2))), tooMany);
  // Without it, signing in is refused. Everything else still works.
  for (const route of ["POST /api/sign-in", "POST /api/session"])
    for (const ip of [undefined, "", "unknown", "192.0.2.1, 192.0.2.9"])
      await assert.rejects(limits.request(ask(route, ip, forged(3))), notWorking);
  await limits.request(ask("GET /", undefined, forged(3)));
});

test("an IPv6 address is counted by its first half", () => {
  const of = (ip) => visitor(ask("GET /", ip));
  assert.equal(of("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
  assert.equal(of("2001:0DB8:0001:0002::9"), "2001:db8:1:2::/64");
  assert.notEqual(of("2001:db8:1:3::9"), of("2001:db8:1:2::9"));
  assert.equal(of("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(of("::1"), "0:0:0:0::/64");
  assert.equal(of("::ffff:192.0.2.1"), "192.0.2.1");
  assert.equal(of("192.0.2.1"), "192.0.2.1");
  for (const bad of ["192.0.2.256", "192.0.2", "1.2.3.4.5", "3221225985", "010.0.0.1", "example.com", "2001:db8:::1", "1:2:3", "fe80::1%en0", "::1]/x"])
    assert.equal(of(bad), null, bad);
});

test("if a counter fails or is missing, signing in and turning DMs on are refused, and the rest is allowed", async () => {
  const broken = [
    undefined,
    { limit: async () => { throw new Error("192.0.2.1"); } },
    { limit: () => { throw new Error("192.0.2.1"); } },
    { limit: async () => undefined },
    { limit: async () => ({}) },
  ];
  for (const counter of broken) {
    const logs = [];
    const limits = createLimits({ counters: Object.fromEntries(Object.keys(LIMITS).map((name) => [name, counter])), log: (line) => logs.push(line) });
    await limits.request(ask("GET /", "192.0.2.1"));
    await limits.account("did:example:robin", "GET", "/api/settings");
    for (const route of ["POST /api/sign-in", "POST /api/session"])
      await assert.rejects(limits.request(ask(route, "192.0.2.1")), notWorking);
    await assert.rejects(limits.account("did:example:robin", "PUT", "/api/dm", { on: true }), notWorking);
    await limits.account("did:example:robin", "PUT", "/api/dm", { on: false });
    // Each failure is logged, without saying who.
    assert.ok(logs.length >= 4);
    assert.ok(!logs.join().includes("192.0.2.1") && !logs.join().includes("robin"));
  }
});

// The tables this needs.
const TABLE = `
  CREATE TABLE confirmation_emails (person TEXT NOT NULL, address TEXT NOT NULL, sent INTEGER NOT NULL) STRICT;
  CREATE INDEX confirmation_emails_person ON confirmation_emails (person, sent);
  CREATE INDEX confirmation_emails_address ON confirmation_emails (address, sent);
  CREATE INDEX confirmation_emails_sent ON confirmation_emails (sent);
  CREATE TABLE sent_reminders (attempt TEXT PRIMARY KEY, person TEXT NOT NULL, channel TEXT NOT NULL, sent INTEGER NOT NULL) STRICT;`;
const hash = (label, value) => createHmac("sha256", "made-up key").update(`${label}\n${value}`).digest("hex");
const emails = () => {
  const db = openDatabase();
  db.exec(TABLE);
  const clock = { time: Date.parse("2027-01-01T00:00:00Z") };
  const count = (did, email, more) => db.together(() => countConfirmation(db, { did, email, now: clock.time, hash, ...more }));
  return { db, clock, count, rows: () => db.get("SELECT count(*) AS n FROM confirmation_emails").n };
};
const wait = (when) => ({ status: 429, code: "TooManyTries", message: `Too many confirmation emails. Try again in ${when}.` });

test("one account gets 3 confirmation emails an hour and 5 a day", () => {
  const { clock, count, rows } = emails();
  const next = (i) => count("did:example:robin", `${i}@example.com`);
  next(1);
  clock.time += 20 * MINUTE;
  next(2);
  next(3);
  assert.throws(() => next(4), { ...wait("40 minutes"), retryAfter: 40 * 60 });
  clock.time += 40 * MINUTE - 1;
  assert.throws(() => next(4), wait("a minute"));
  clock.time += 1;
  next(4);
  clock.time += HOUR;
  next(5);
  clock.time += 2 * HOUR;
  assert.throws(() => next(6), wait("20 hours"));
  // A refused one isn't counted.
  assert.equal(rows(), 5);
  clock.time += 20 * HOUR;
  next(6);
});

test("one address gets 3 a day, however it's written and whoever asks", () => {
  const { clock, count } = emails();
  count("did:example:robin", "pat@example.com");
  count("did:example:sam", "Pat@Example.com");
  count("did:example:alex", " pat@example.com ");
  assert.throws(() => count("did:example:morgan", "PAT@example.com"), wait("24 hours"));
  count("did:example:morgan", "other@example.com");
  clock.time += DAY;
  count("did:example:morgan", "pat@example.com");
});

test("the whole site sends 100 a day", () => {
  const { clock, count } = emails();
  for (let i = 0; i < 100; i++) count(`did:example:p${i}`, `${i}@example.com`);
  const full = "We've sent all the confirmation emails we can for now. Try again in 24 hours.";
  const robin = (more) => count("did:example:robin", "robin@example.com", more);
  assert.throws(() => robin(), { ...wait("24 hours"), message: full });
  assert.throws(() => robin({ dms: true }), { ...wait("24 hours"), message: `${full} Bluesky DMs still work.` });
  clock.time += DAY;
  robin();
});

test("confirmations never use more than three quarters of the email service's daily limit", () => {
  for (const [emailsPerDay, most] of [[1, 1], [2, 1], [51, 38], [199, 149], [200, 150], [500, 375],
    // Not a limit we can use, so it's the usual 100.
    ...[undefined, null, 0, -1, 2.5, NaN, Infinity, "50", ""].map((bad) => [bad, 100])]) {
    const { count, rows } = emails();
    for (let i = 0; i < most; i++) count(`did:example:p${i}`, `${i}@example.com`, { emailsPerDay });
    assert.throws(() => count("did:example:robin", "robin@example.com", { emailsPerDay }), { status: 429, message: /^We've sent all/ }, `${emailsPerDay}`);
    assert.equal(rows(), most);
  }
});

test("with 200 emails a day, confirmations stop at 150 and reminders can use the other 50", () => {
  const { db, clock, count } = emails();
  const emailsPerDay = 200;
  for (let i = 0; i < 150; i++) count(`did:example:p${i}`, `${i}@example.com`, { emailsPerDay });
  assert.throws(() => count("did:example:robin", "robin@example.com", { emailsPerDay }), { status: 429 });
  const limits = createSendLimits({ db, now: () => clock.time, hash, emailsPerDay });
  for (let i = 0; i < 50; i++) {
    assert.equal(limits.channelFree("email"), 0, `${i}`);
    db.run("INSERT INTO sent_reminders VALUES (?, 'x', 'email', ?)", `${i}`, clock.time);
  }
  assert.ok(limits.channelFree("email") > clock.time);
});

test("a confirmation email that's refused, or can't be counted, changes nothing", () => {
  const { db, clock, rows } = emails();
  db.exec("CREATE TABLE saved (email TEXT)");
  const save = (email, options = {}) => db.together(() => {
    db.run("INSERT INTO saved VALUES (?)", email);
    countConfirmation(db, { did: "did:example:robin", email, now: clock.time, hash, ...options });
  });
  for (const i of [1, 2, 3]) save(`${i}@example.com`);
  assert.throws(() => save("4@example.com"), wait("an hour"));
  clock.time += HOUR;
  for (const bad of [async () => "x", () => undefined, () => ""]) assert.throws(() => save("4@example.com", { hash: bad }), /No hash/);
  assert.equal(db.get("SELECT count(*) AS n FROM saved").n, 3);
  assert.equal(rows(), 3);
  db.exec("DROP TABLE confirmation_emails");
  assert.throws(() => save("4@example.com"));
  assert.equal(db.get("SELECT count(*) AS n FROM saved").n, 3);
});

test("confirmation counts hold no account or address, and are tidied after a day", () => {
  const { db, clock, count, rows } = emails();
  count("did:example:robin", "robin@example.com");
  const [row] = db.all("SELECT * FROM confirmation_emails");
  assert.deepEqual(Object.keys(row), ["person", "address", "sent"]);
  assert.ok(!/robin|example/.test(JSON.stringify(row)));
  assert.notEqual(row.person, row.address);
  clock.time += DAY - 1;
  tidyConfirmations(db, clock.time);
  assert.equal(rows(), 1);
  clock.time += 1;
  tidyConfirmations(db, clock.time);
  assert.equal(rows(), 0);
});

test("limits.js doesn't need Node", async () => {
  const code = await readFile(new URL("../src/limits.js", import.meta.url), "utf8");
  assert.ok(!/^\s*import\b|require\(|\bprocess\.|\bBuffer\b/m.test(code));
});

test("a note to an old address counts for the site, but not for the person", () => {
  const { count, rows, clock } = emails();
  // So 5 confirmations in a day.
  const emailsPerDay = 7;
  count("did:example:a", "a@example.com", { emailsPerDay, replaces: true });
  count("did:example:b", "b@example.com", { emailsPerDay, replaces: true });
  assert.equal(rows(), 4);
  // One place left, which isn't enough for both.
  const full = { status: 429, message: /^We've sent all/ };
  assert.throws(() => count("did:example:c", "c@example.com", { emailsPerDay, replaces: true }), full);
  assert.equal(rows(), 4);
  count("did:example:c", "c@example.com", { emailsPerDay });
  assert.throws(() => count("did:example:d", "d@example.com", { emailsPerDay }), full);
  clock.time += 24 * 60 * 60_000;
  for (let i = 0; i < 3; i++) count("did:example:a", `${i}@example.com`, { replaces: true });
  assert.throws(() => count("did:example:a", "x@example.com"), wait("an hour"));
});

test("reminders leave less room for confirmation emails, so the site stays within the daily limit", () => {
  const { db, count, clock } = emails();
  const went = (n, channel) => { for (let i = 0; i < n; i++) db.run("INSERT INTO sent_reminders VALUES (?, 'x', ?, ?)", `${channel}${i}`, channel, clock.time); };
  went(20, "dm");
  went(8, "email");
  assert.throws(() => count("did:example:a", "a@example.com", { emailsPerDay: 8 }), { status: 429 });
  count("did:example:a", "a@example.com", { emailsPerDay: 10 });
  assert.throws(() => count("did:example:b", "b@example.com", { emailsPerDay: 10, replaces: true }), { status: 429 });
  count("did:example:b", "b@example.com", { emailsPerDay: 10 });
  assert.throws(() => count("did:example:c", "c@example.com", { emailsPerDay: 10 }), { status: 429 });
  count("did:example:c", "c@example.com"); // We haven't set what the limit is.
});
