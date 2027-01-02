import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JoseKey } from "@atproto/jwk-jose";
import { readAdmins } from "../src/admins.js";
import { createFront } from "../src/front.js";
import { createIdentity } from "../src/identity.js";
import { createLedger } from "../src/ledger.js";
import { createLimits, memoryCounters } from "../src/limits.js";
import { openDatabase } from "../src/node-database.js";
import { createOffice } from "../src/office.js";
import { createSiteHealth } from "../src/site-health.js";
import { createInternet, ROBIN, SAM, US } from "./made-up/internet.js";

// The online site as worker.js puts it together, with a made-up alarm clock,
// email service and internet in place of the real ones.
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const LETTER = "3kabcdefghij2";
const ADDRESS = "robin@example.com";
const newKey = async () => JSON.stringify((await JoseKey.generate(["ES256"], "made-up")).privateJwk);
const OTHER_KEY = await newKey();
const ENV = {
  ORIGIN: "https://talksoon.at", SERVICE_DID: "did:web:talksoon.at", ADMIN_DIDS: ROBIN, DM_ACCOUNT_DID: US,
  LEDGER_KEY: "made-up key ".repeat(4), DM_SESSION_KEY: randomBytes(32).toString("base64url"),
  DM_CLIENT_KEY: await newKey(),
  EMAILS_PER_DAY: "200",
};
// The site is open to everyone. The code that can close it is still there, and a
// test that names one of these tries it. worker.js never does.
const CLOSING = ["INVITED_DIDS", "ALLOWED_EMAILS", "OPEN_TO_EVERYONE"];
const LISTS = { INVITED_DIDS: ROBIN, ALLOWED_EMAILS: ADDRESS };
const whoFor = (env) => {
  if (!CLOSING.some((name) => name in env)) return undefined;
  const { INVITED_DIDS, ALLOWED_EMAILS } = { ...LISTS, ...env };
  return { people: readAdmins(INVITED_DIDS), emails: ALLOWED_EMAILS, setting: () => env.OPEN_TO_EVERYONE };
};

// With `asLive` the office only gets its settings, as worker.js does it.
async function setup(t, { env = {}, counters, asLive = false } = {}) {
  const s = { asLive, now: Date.parse("2027-01-04T20:00:00Z"), alarm: null, sets: 0, broken: {}, logs: [], emails: [], db: openDatabase(), env: { ...ENV, ...env } };
  const now = () => s.now;
  const log = (line) => s.logs.push(line);
  const ledgerDb = (s.ledgerDb = openDatabase());
  s.internet = await createInternet({ now });
  const mail = { async send(message) { await s.meanwhile?.(message); s.emails.push(message); return { messageId: `e${s.emails.length}` }; } };
  const limits = () => createLimits({ counters: counters ?? memoryCounters(now), log });
  // What Cloudflare does when it starts both parts again. Only what's in the
  // databases, the alarm and the settings is still there.
  s.start = async () => {
    s.ledger = createLedger({ db: ledgerDb, now, key: s.env.LEDGER_KEY, oldKey: s.env.LEDGER_KEY_OLD, forceOff: () => ("ledgerForceOff" in s ? s.ledgerForceOff : s.env.FORCE_OFF) });
    const asked = (name) => async (...input) => {
      if (s.broken.ledger) throw new Error("Made-up secret words");
      await s.asking?.(...input);
      const answer = structuredClone(s.ledger[name](...input));
      await s.answered?.(...input);
      return answer;
    };
    const office = (s.office = await createOffice({
      ...(!s.asLive && { who: whoFor(s.env) }),
      env: s.env, db: s.db, now, ledger: { meet: asked("meet"), ask: asked("ask") }, mail, log, limits: limits(), fetch: s.internet.fetch,
      identity: (s.identity = createIdentity({ fetch: s.internet.fetch })),
      alarms: { get: async () => s.alarm, set: async (at) => { s.sets++; s.alarm = at; } },
      read: (file) => readFile(new URL(`../${file === "dist/session.js" ? "public/app.js" : file}`, import.meta.url)),
    }));
    const front = createFront({ limits: limits(), app: createSiteHealth({
      host: "talksoon.at", now, office: office.answer,
      health: async () => { if (s.broken.office) throw new Error("Made-up secret words"); return office.health(); },
    }) });
    s.ask = (path, { headers, ...init } = {}) =>
      front(new Request(`https://talksoon.at${path}`, { ...init, headers: { host: "talksoon.at", "cf-connecting-ip": "192.0.2.1", ...headers } }));
  };
  // What it does when the alarm is due.
  s.ring = async () => {
    assert.ok(s.alarm !== null, "no alarm is set");
    s.now = Math.max(s.now, s.alarm);
    s.alarm = null;
    await s.office.alarm();
  };
  // Rings as often as it would, until then.
  s.until = async (time) => {
    while (s.alarm !== null && s.alarm <= time) await s.ring();
    s.now = Math.max(s.now, time);
  };
  s.health = async () => { const res = await s.ask("/health"); return [res.status, await res.text()]; };
  s.signIn = async (did = ROBIN) => {
    const origin = s.env.ORIGIN;
    const res = await s.ask("/api/session", { method: "POST", headers: { origin }, body: JSON.stringify({ token: await s.internet.proof(did) }) });
    assert.equal(res.status, 200);
    const cookie = res.headers.get("set-cookie").split(";")[0];
    return async (method, path, input) => {
      const res = await s.ask(path, {
        method, headers: { cookie, "x-person": did, origin, "x-sign-in-proof": await s.internet.proof(did) },
        ...(input && { body: JSON.stringify(input) }),
      });
      return { status: res.status, body: await res.json(), retry: res.headers.get("retry-after") };
    };
  };
  await s.start();
  t.after(() => { s.db.close(); ledgerDb.close(); });
  return s;
}
const ok = async (answer) => { const { status, body } = await answer; assert.equal(status, 200, JSON.stringify(body)); return body; };
// As the page does it: with the number that's shown now.
const turn = async (call, name, on) =>
  ok(call("PUT", "/api/admin/switch", { name, on, number: (await ok(call("GET", "/api/admin"))).switches[name].number }));

// Connects our account, turns everything on, and sets up both kinds of reminder.
async function ready(s) {
  const call = await s.signIn();
  await ok(call("POST", "/api/admin/dm-account/connect", {}));
  await ok(call("POST", "/api/admin/dm-account/finish", s.internet.yes()));
  for (const name of ["sending", "dms"]) assert.equal((await turn(call, name, true)).on, true);
  await ok(call("PUT", "/api/dm", { on: true }));
  await ok(call("PUT", "/api/email", { email: ADDRESS }));
  const [, token] = /#\/confirm\/([\w-]+)/.exec(s.emails.at(-1).text);
  await ok(call("POST", "/api/confirm", { token }));
  s.emails.length = 0;
  await s.until(s.now + MINUTE);
  return call;
}
const addTest = (call, letter = LETTER) => ok(call("POST", "/api/admin/test", { letter, timeZone: "UTC" }));
const statuses = async (call) => (await ok(call("GET", "/api/admin"))).tests.map(({ deliveries }) => deliveries.map((d) => `${d.channel} ${d.status}`).join());

test("from a new site to the first DM and email", async (t) => {
  const s = await setup(t);
  assert.deepEqual([s.alarm, await s.health()], [null, [503, "running late"]]);
  const home = await s.ask("/");
  assert.equal(home.status, 200);
  assert.doesNotMatch(await home.text(), /data-reminders/, "it can send both");
  // The first request starts the alarm, and that runs the daily job.
  assert.equal(s.alarm, s.now);
  const call = await ready(s);
  assert.deepEqual(await s.health(), [200, "OK"]);
  await addTest(call);
  assert.equal(s.alarm, s.now + 5 * MINUTE);
  await s.ring();
  assert.deepEqual(await statuses(call), ["dm sent,email sent"]);
  assert.deepEqual([s.internet.dms.map((m) => m.to), s.emails.map((m) => m.to)], [[ROBIN], [ADDRESS]]);
  assert.equal(s.db.get("SELECT count(*) AS n FROM deliveries WHERE due IS NOT NULL").n, 0);
  // Nothing goes out again.
  await s.until(s.now + 3 * DAY);
  assert.deepEqual([s.internet.tries, s.emails.length], [1, 1]);
});

test("the alarm goes on by itself every day, and pages don't keep setting it", async (t) => {
  const s = await setup(t);
  await s.ask("/");
  await s.ring();
  s.db.run("INSERT INTO sessions (id, did, ends) VALUES ('made-up', ?, ?)", ROBIN, s.now + MINUTE);
  for (let i = 0; i < 3; i++) {
    const before = s.now;
    await s.ring();
    assert.ok(s.now - before > DAY - 2 * MINUTE);
    s.now += MINUTE;
    assert.deepEqual(await s.health(), [200, "OK, but sending is paused"]);
  }
  assert.equal(s.db.get("SELECT count(*) AS n FROM sessions").n, 0, "old sessions go");
  const { sets } = s;
  for (let i = 0; i < 5; i++) await s.ask("/");
  assert.equal(s.sets, sets);
});

test("what agents read about the live site doesn't call it a prototype", async (t) => {
  const s = await setup(t);
  const res = await s.ask("/llms.txt");
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.match(text, /no online way to connect an agent yet/);
  assert.doesNotMatch(text, /prototype|made-up|pretend|undefined|false/i);
});

test("a new site has everything off, whatever it's given", async (t) => {
  const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes", START_ON: "yes" } });
  const call = await s.signIn();
  const { switches } = await ok(call("GET", "/api/admin"));
  assert.deepEqual(Object.entries(switches).map(([name, { on }]) => [name, on]), [["sending", false], ["dms", false]]);
  s.db.run("INSERT INTO people (did, dm, email, confirmed) VALUES (?, 1, ?, 1)", ROBIN, ADDRESS);
  await addTest(call);
  await s.until(s.now + DAY);
  assert.deepEqual([s.internet.tries, s.emails.length], [0, 0]);
});

test("choosing reminders while they're paused says that they are", async (t) => {
  const s = await setup(t);
  const call = await ready(s);
  const choose = async (path, input) => {
    const { status, body } = await call("PUT", path, input);
    return [status, body];
  };
  const paused = (message) => [503, { error: "Paused", message }];
  await ok(call("PUT", "/api/dm", { on: false }));
  const shown = async () => (await call("GET", "/api/settings")).body.paused;
  assert.deepEqual(await shown(), { dm: null, email: null });
  await turn(call, "dms", false);
  assert.deepEqual(await shown(), { dm: "Bluesky DMs are paused right now.", email: null });
  assert.deepEqual(await choose("/api/dm", { on: true }), paused("Bluesky DMs are paused right now."));
  await turn(call, "sending", false);
  assert.deepEqual(await choose("/api/dm", { on: true }), paused("Reminders are paused right now."));
  await ok(call("DELETE", "/api/email"));
  assert.deepEqual(await choose("/api/email", { email: ADDRESS }), paused("Reminders are paused right now."));
  // Turning off always works, and so does turning on once it's back.
  await ok(call("PUT", "/api/dm", { on: false }));
  await turn(call, "sending", true);
  await turn(call, "dms", true);
  s.now += 11 * MINUTE;
  await ok(call("PUT", "/api/dm", { on: true }));
});

test("turning a switch on, or connecting the account, wakes up what was waiting", async (t) => {
  const s = await setup(t);
  const call = await ready(s);
  await turn(call, "sending", false);
  await addTest(call);
  await s.until(s.now + 60 * MINUTE);
  assert.deepEqual(await statuses(call), ["dm pending,email pending"]);
  assert.ok(s.alarm > s.now + 60 * MINUTE, "nothing to do until tomorrow");
  await turn(call, "sending", true);
  assert.ok(s.alarm <= s.now + SECOND);
  await s.ring();
  assert.deepEqual(await statuses(call), ["dm sent,email sent"]);

  // The sign-in is gone, so DMs wait for an hour. Connecting ends that.
  s.db.run("DELETE FROM dm_account");
  await addTest(call, "3kabcdefghij3");
  await s.until(s.now + 6 * MINUTE);
  assert.match((await statuses(call)).join(), /dm pending,email sent/);
  assert.ok(s.alarm > s.now + 30 * MINUTE);
  await ok(call("POST", "/api/admin/dm-account/connect", {}));
  await ok(call("POST", "/api/admin/dm-account/finish", s.internet.yes()));
  assert.ok(s.alarm <= s.now + SECOND);
  await s.ring();
  assert.equal(s.internet.dms.length, 2);
  assert.equal(s.emails.length, 2);
});

test("paused, then restarted with one due and one partway: still paused, and nothing goes out", async (t) => {
  const s = await setup(t);
  const call = await ready(s);
  await addTest(call);
  await addTest(call, "3kabcdefghij3");
  // The DM service never answers, and everything stops while we wait for it.
  let reached;
  const waiting = new Promise((resolve) => { reached = resolve; });
  s.internet.says = (name) => name === "sendMessage" && (reached(), new Promise(() => {}));
  s.now = s.alarm;
  s.alarm = null;
  s.office.alarm();
  await waiting;
  assert.equal((await turn(call, "sending", false)).on, false);
  assert.deepEqual([s.internet.tries, s.emails.length], [1, 0]);

  s.internet.says = null;
  for (let i = 0; i < 3; i++) {
    await s.start();
    await s.ask("/");
    await s.until(s.now + 20 * MINUTE);
    const { switches } = await ok(call("GET", "/api/admin"));
    assert.deepEqual([switches.sending.on, switches.sending.saved], [false, true]);
  }
  assert.deepEqual([s.internet.tries, s.internet.dms.length, s.emails.length], [1, 0, 0]);
  await turn(call, "sending", true);
  await s.until(s.now + 5 * MINUTE);
  // The one that was partway may have gone out, so it's never sent again.
  assert.deepEqual(s.emails.length, 2);
  assert.deepEqual([s.internet.tries, s.internet.dms.length], [2, 1]);
});

test("FORCE_OFF works whatever else is set, and sending stays off without it", async (t) => {
  for (const FORCE_OFF of ["sending", "", "yes", "sending,dms"]) {
    const s = await setup(t);
    const call = await ready(s);
    await addTest(call);
    s.env = { ...s.env, FORCE_OFF };
    await s.start();
    await s.ask("/");
    await s.until(s.now + 60 * MINUTE);
    const held = (await ok(call("GET", "/api/admin"))).switches.sending;
    assert.deepEqual([held.on, held.saved, held.forced], [false, true, true], FORCE_OFF);
    assert.equal((await turn(call, "sending", true)).on, false);
    delete s.env.FORCE_OFF;
    await s.start();
    await s.until(s.now + 60 * MINUTE);
    const after = (await ok(call("GET", "/api/admin"))).switches.sending;
    assert.deepEqual([after.on, after.forced], [false, false]);
    assert.deepEqual([s.internet.tries, s.emails.length], [0, 0], FORCE_OFF);
  }
});

test("FORCE_OFF is enough in the office alone, or in the ledger alone", async (t) => {
  for (const [office, ledger] of [["sending", undefined], [undefined, "sending"]]) {
    const s = await setup(t);
    const call = await ready(s);
    await addTest(call);
    Object.assign(s, { env: { ...s.env, FORCE_OFF: office }, ledgerForceOff: ledger });
    await s.start();
    await s.until(s.now + 60 * MINUTE);
    const { sending } = (await ok(call("GET", "/api/admin"))).switches;
    assert.deepEqual([sending.on, sending.forced], [false, true]);
    assert.deepEqual([s.internet.tries, s.emails.length], [0, 0]);
  }
});

test("someone taken off the list gets nothing, even with a reminder they set up before", async (t) => {
  const s = await setup(t, { env: { INVITED_DIDS: `${ROBIN},${SAM}` } });
  await ready(s);
  const sam = await s.signIn(SAM);
  await ok(sam("PUT", "/api/dm", { on: true }));
  await ok(sam("PUT", "/api/reminder", { letter: LETTER, opensOn: "2027-01-05", timeZone: "UTC" }));
  await s.until(s.now + MINUTE);
  const other = s.env;
  s.env = { ...s.env, INVITED_DIDS: ROBIN };
  await s.start();
  await s.until(s.now + 2 * DAY);
  const { status, reason } = s.db.get("SELECT status, reason FROM deliveries");
  assert.deepEqual([s.internet.tries, status, reason], [0, "pending", "NotOnTheList"]);
  // Nothing was lost.
  s.env = other;
  await s.start();
  await s.until(s.now + 20 * MINUTE);
  assert.deepEqual(s.internet.dms.map(({ to }) => to), [SAM]);
});

test("a request during a run doesn't set the alarm, and the run does at the end", async (t) => {
  const s = await setup(t);
  await addTest(await ready(s));
  let go;
  let reached;
  const waiting = new Promise((resolve) => { reached = resolve; });
  s.internet.says = (name) => name === "sendMessage" && new Promise((resolve) => { go = () => resolve(null); reached(); });
  Object.assign(s, { now: s.alarm, alarm: null });
  const run = s.office.alarm();
  await waiting;
  await s.ask("/");
  assert.equal(s.alarm, null);
  go();
  await run;
  assert.ok(s.alarm > s.now);
  assert.equal(s.internet.tries, 1);
});

// What's saved for someone we can't or can send to: both kinds of reminder, due now.
const hasBoth = (s, did, email, letter = LETTER) => {
  s.db.run("INSERT INTO people (did, dm, email, confirmed) VALUES (?, 1, ?, 1)", did, email);
  s.db.run("INSERT INTO reminders (did, letter, opens_on, time_zone, send_at, made_restore) VALUES (?, ?, '2027-01-04', 'UTC', ?, 1)", did, letter, s.now);
  // As if they'd made these choices themselves, and both databases had them.
  for (const kind of ["dm", "address"]) {
    s.db.run("INSERT INTO choices (did, item, kind, restore, count, value, noted, saved) VALUES (?, '', ?, 1, 0, 'on', 1, ?)", did, kind, s.now);
  }
};
const codes = (s) => s.db.all("SELECT person FROM joined ORDER BY person").map(({ person }) => person);
const post = async (s, path, input) => {
  const res = await s.ask(path, { method: "POST", headers: { origin: ENV.ORIGIN }, body: JSON.stringify(input) });
  return { status: res.status, body: await res.json() };
};
const tries = async (s, did, more) => post(s, "/api/session", { token: await s.internet.proof(did), ...more });
const wrongWords = [undefined, "", "Yes", "YES", " yes", "yes ", "true", "no", "No new people", "no new people ", "no  new people", "nobody"];

test("only exactly yes opens it, and nothing else reaches or lets in anyone who isn't on the list", async (t) => {
  for (const OPEN_TO_EVERYONE of wrongWords) {
    const s = await setup(t, { env: { OPEN_TO_EVERYONE } });
    const call = await ready(s);
    // Joining before doesn't help.
    s.env.OPEN_TO_EVERYONE = "yes";
    const sam = await s.signIn(SAM);
    await ok(sam("PUT", "/api/dm", { on: true }));
    await ok(sam("PUT", "/api/reminder", { letter: LETTER, opensOn: "2027-01-05", timeZone: "UTC" }));
    s.env.OPEN_TO_EVERYONE = OPEN_TO_EVERYONE;
    for (const answer of [await tries(s, SAM), await post(s, "/api/sign-in", { who: SAM }), await sam("PUT", "/api/delivery", { on: true })])
      assert.deepEqual([answer.status, answer.body.error], [403, "NotOpen"], `${OPEN_TO_EVERYONE}`);
    assert.equal((await call("PUT", "/api/email", { email: "sam@example.com" })).status, 409);
    await s.until(s.now + 2 * DAY);
    assert.deepEqual(s.internet.dms, []);
    const waits = s.db.get("SELECT status, tries, reason FROM deliveries");
    assert.deepEqual({ ...waits }, { status: "pending", tries: 0, reason: "NotOnTheList" });
    // It waited, and goes out once the setting is right.
    s.env.OPEN_TO_EVERYONE = "no new people";
    await s.until(s.now + 20 * MINUTE);
    assert.deepEqual(s.internet.dms.map((m) => m.to), [SAM]);
  }
});

test("open to everyone: anyone can sign in, get DMs and use their own address", async (t) => {
  for (const ALLOWED_EMAILS of [ADDRESS, undefined, `${ADDRESS},bad@example..com`]) {
    const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes", ALLOWED_EMAILS } });
    await ready(s);
    assert.deepEqual((await post(s, "/api/sign-in", { who: SAM })).body, { did: SAM });
    const sam = await s.signIn(SAM);
    await ok(sam("PUT", "/api/dm", { on: true }));
    await ok(sam("PUT", "/api/email", { email: "sam@example.com" }));
    await ok(sam("POST", "/api/confirm", { token: /#\/confirm\/([\w-]+)/.exec(s.emails.at(-1).text)[1] }));
    await ok(sam("PUT", "/api/reminder", { letter: LETTER, opensOn: "2027-01-05", timeZone: "UTC" }));
    s.emails.length = 0;
    await s.until(s.now + 2 * DAY);
    assert.deepEqual([s.internet.dms.map((m) => m.to), s.emails.map((m) => m.to)], [[SAM], ["sam@example.com"]]);
  }
});

test("opening to everyone never turns sending on", async (t) => {
  for (const env of [{}, { FORCE_OFF: "sending" }])
    for (const OPEN_TO_EVERYONE of ["yes", "no new people"]) {
      const s = await setup(t, { env: { OPEN_TO_EVERYONE, ...env } });
      const call = await s.signIn();
      hasBoth(s, ROBIN, ADDRESS);
      assert.equal((await ok(call("GET", "/api/settings"))).dm, true);
      await s.until(s.now + DAY);
      assert.deepEqual([s.internet.tries, s.emails.length, s.db.get("SELECT is_on FROM switches WHERE name = 'sending'").is_on], [0, 0, 0]);
    }
});

test("no new people: whoever has signed in or has something here stays, and nobody else joins", async (t) => {
  const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes", INVITED_DIDS: ROBIN } });
  const robin = await ready(s);
  const only = await s.signIn(SAM); // Only signed in.
  s.env.OPEN_TO_EVERYONE = "no new people";
  await ok(only("GET", "/api/settings"));
  assert.equal((await tries(s, SAM)).status, 200);
  const before = codes(s);
  assert.equal(before.length, 2);
  // Someone new, and someone whose sign-in didn't work, save nothing.
  s.db.run("DELETE FROM joined");
  const all = () => JSON.stringify(s.db.all("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").map(({ name }) => [name, s.db.all(`SELECT * FROM "${name}"`)]));
  const saved = all();
  const { status, body } = await tries(s, SAM);
  assert.equal(all(), saved, "nothing is saved about them");
  assert.deepEqual([status, body.error], [403, "NotOpen"]);
  assert.match(body.message, /isn't taking new people/);
  assert.equal((await post(s, "/api/session", { token: "made.up.token" })).status, 401);
  assert.equal((await post(s, "/api/sign-in", { who: SAM })).status, 200);
  assert.deepEqual(codes(s), []);
  // Someone on the invite list still can, and has joined from then on.
  assert.equal((await tries(s, ROBIN)).status, 200);
  assert.equal(codes(s).length, 1);
  await ok(robin("GET", "/api/settings"));
});

test("no new people: those who joined still get DMs, emails and confirmations, and nobody else does", async (t) => {
  const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes", ALLOWED_EMAILS: undefined } });
  await ready(s);
  const sam = await s.signIn(SAM);
  s.env.OPEN_TO_EVERYONE = "no new people";
  await ok(sam("PUT", "/api/dm", { on: true }));
  await ok(sam("PUT", "/api/email", { email: "sam@example.com" }));
  assert.deepEqual(s.emails.map((m) => m.to), ["sam@example.com"]);
  await ok(sam("POST", "/api/confirm", { token: /#\/confirm\/([\w-]+)/.exec(s.emails.at(-1).text)[1] }));
  // Changing it tells the old address too.
  await ok(sam("PUT", "/api/email", { email: "sam@example.net" }));
  assert.deepEqual(s.emails.slice(1).map((m) => m.to), ["sam@example.com", "sam@example.net"]);
  await ok(sam("POST", "/api/confirm", { token: /#\/confirm\/([\w-]+)/.exec(s.emails.at(-1).text)[1] }));
  await ok(sam("PUT", "/api/reminder", { letter: LETTER, opensOn: "2027-01-05", timeZone: "UTC" }));
  s.emails.length = 0;
  // Someone who never joined.
  const stranger = `did:plc:${"c4".repeat(12)}`;
  hasBoth(s, stranger, "stranger@example.com", "3kabcdefghij3");
  await s.until(s.now + 2 * DAY);
  assert.deepEqual([s.internet.dms.map((m) => m.to), s.emails.map((m) => m.to)], [[SAM], ["sam@example.net"]]);
  const waiting = s.db.all("SELECT status, reason FROM deliveries WHERE did = ?", stranger).map(({ status, reason }) => `${status} ${reason}`);
  assert.deepEqual(waiting, ["pending NotOnTheList", "pending NotOnTheList"]);
});

test("closing it while an email is on its way stops it, and it waits", async (t) => {
  const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes", ALLOWED_EMAILS: undefined } });
  const call = await ready(s);
  await ok(call("PUT", "/api/dm", { on: false }));
  await addTest(call);
  // The ledger is asked right before it's handed over.
  let claims = 0;
  s.asking = (office, name) => { if (name === "claim" && ++claims) s.env.OPEN_TO_EVERYONE = undefined; };
  await s.ring();
  assert.deepEqual([claims > 0, s.emails], [true, []]);
  s.asking = undefined;
  s.env.OPEN_TO_EVERYONE = "yes";
  await s.until(s.now + 20 * MINUTE);
  assert.deepEqual(s.emails.map((m) => m.to), [ADDRESS]);
});

test("unsubscribing works whatever the setting is, and so does deleting when no new people can join", async (t) => {
  for (const OPEN_TO_EVERYONE of [...wrongWords, "yes", "no new people"]) {
    const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes" } });
    const link = randomBytes(32).toString("base64url");
    const sam = await s.signIn(SAM);
    await ok(sam("PUT", "/api/delivery", { on: false }));
    s.db.run("UPDATE people SET email = 'sam@example.com', confirmed = 1, unsubscribe = ? WHERE did = ?", link, SAM);
    s.env.OPEN_TO_EVERYONE = OPEN_TO_EVERYONE;
    const res = await s.ask(`/unsubscribe?t=${link}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
    assert.equal(res.status, 200, `${OPEN_TO_EVERYONE}`);
    assert.equal(s.db.get("SELECT email FROM people WHERE did = ?", SAM).email, null);
    if (OPEN_TO_EVERYONE !== "no new people") continue;
    await ok((await s.signIn(SAM))("DELETE", "/api/me"));
    assert.deepEqual(codes(s), []);
    assert.equal(s.db.get("SELECT 1 FROM people"), undefined);
  }
});

test("whatever the setting is, someone signed in can see their settings, turn things off and delete, and nothing else", async (t) => {
  for (const OPEN_TO_EVERYONE of [undefined, "Yes", "no new people"])
    for (const [method, path, input, isDone] of [
      ["DELETE", "/api/me", undefined, { chosen: false, email: null, dm: false }],
      ["PUT", "/api/dm", { on: false }, { dm: false }],
      ["PUT", "/api/delivery", { on: false }, { delivery: false }],
      ["DELETE", "/api/email", undefined, { email: null }],
    ]) {
      const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes" } });
      await ready(s);
      const sam = await s.signIn(SAM);
      await ok(sam("PUT", "/api/dm", { on: true }));
      s.db.run("UPDATE people SET email = 'sam@example.com', confirmed = 1 WHERE did = ?", SAM);
      s.env.OPEN_TO_EVERYONE = OPEN_TO_EVERYONE;
      const why = `${OPEN_TO_EVERYONE} ${method} ${path}`;
      const { body } = await sam("GET", "/api/settings");
      assert.deepEqual([body.dm, body.email], [true, "sam@example.com"], why);
      if (OPEN_TO_EVERYONE !== "no new people")
        for (const more of [["PUT", "/api/dm", { on: true }], ["PUT", "/api/delivery", { on: true }], ["PUT", "/api/email", { email: "sam@example.com", on: false }],
          ["PUT", "/api/reminder", { letter: LETTER, opensOn: "2027-01-05", timeZone: "UTC" }], ["GET", "/api/reminders"]])
          assert.equal((await sam(...more)).status, 403, `${OPEN_TO_EVERYONE} ${more}`);
      await ok(sam(method, path, input));
      const row = s.db.get("SELECT dm, delivery, email FROM people WHERE did = ?", SAM);
      if (path === "/api/me") assert.equal(row, undefined, why);
      else for (const [name, value] of Object.entries(isDone)) assert.equal(name === "email" ? row.email : !!row[name], value, why);
    }
});

test("after deleting their account someone counts as new, and only signing in adds them back", async (t) => {
  const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes" } });
  const [first, other] = [await s.signIn(SAM), await s.signIn(SAM)];
  await ok(first("PUT", "/api/delivery", { on: false }));
  await ok(first("DELETE", "/api/me"));
  assert.deepEqual(codes(s), []);
  assert.equal((await other("PUT", "/api/delivery", { on: false })).status, 401);
  // A page that was open somewhere else asks for a new session by itself.
  const again = await tries(s, SAM, { again: true });
  assert.deepEqual([again.status, again.body.error], [401, "SignInEnded"]);
  assert.deepEqual(codes(s), []);
  s.env.OPEN_TO_EVERYONE = "no new people";
  assert.equal((await tries(s, SAM)).status, 403);
  s.env.OPEN_TO_EVERYONE = "yes";
  assert.equal((await tries(s, SAM)).status, 200);
  assert.equal((await tries(s, SAM, { again: true })).status, 200);
  s.env.OPEN_TO_EVERYONE = "no new people";
  assert.equal((await tries(s, SAM)).status, 200);
});

test("a sign-in that's still going on when the account is deleted doesn't add it back", async (t) => {
  const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes" } });
  const call = await s.signIn(SAM);
  const token = await s.internet.proof(SAM);
  // Their key is looked up first, and the deletion finishes meanwhile.
  const { person } = s.identity;
  s.identity.person = async (did) => {
    s.identity.person = person;
    const found = await person(did);
    await ok(call("DELETE", "/api/me"));
    return found;
  };
  assert.equal((await post(s, "/api/session", { token })).status, 401);
  assert.deepEqual([codes(s), s.db.all("SELECT * FROM sessions")], [[], []]);
  // Someone else's deletion doesn't matter.
  const mine = await s.signIn(SAM);
  s.identity.person = async (did) => {
    s.identity.person = person;
    await ok(mine("DELETE", "/api/me"));
    return person(did);
  };
  assert.equal((await tries(s, ROBIN)).status, 200);
});

// Sam deletes their account, and the ledger's answer gets lost. This was before we
// saved who was leaving, so the daily job finds it in the ledger. Then they change
// their address, and that waits at `at`. The daily job finishes the deletion, unless
// it's too `early`.
async function refusedAddress(t, at, { early = false } = {}) {
  const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes" } });
  await ready(s);
  const sam = await s.signIn(SAM);
  await ok(sam("PUT", "/api/dm", { on: true }));
  s.loseDeletion = () => {
    const { ask } = s.ledger;
    s.ledger.ask = (office, name, input) => {
      const answer = ask.call(s.ledger, office, name, input);
      if (name === "record" && input[0].kind === "account") { s.ledger.ask = ask; throw new Error("Lost"); }
      return answer;
    };
  };
  s.loseDeletion();
  assert.equal((await sam("DELETE", "/api/me")).status, 503);
  s.db.run("DELETE FROM leaving");
  let go;
  const waiting = new Promise((started) => {
    s.asking = (office, name, input) => {
      if (name !== at || (name === "record" && input[0].kind !== "address")) return;
      s.asking = undefined;
      return new Promise((done) => { go = done; started(); });
    };
  });
  const asked = sam("PUT", "/api/email", { email: "sam@example.com" });
  await waiting;
  if (!early) await s.office.daily();
  s.finish = async () => { go(); assert.equal((await asked).status, 409); };
  s.sam = sam;
  s.left = () => s.db.all("SELECT kind FROM choices WHERE did = ?", SAM).map(({ kind }) => kind);
  s.joined = () => s.db.get("SELECT count(*) AS n FROM joined").n - 1; // Robin has too.
  s.sessions = () => s.db.get("SELECT count(*) AS n FROM sessions WHERE did = ?", SAM).n;
  return s;
}

test("what's left of a refused address doesn't count as joined, and cleaning it up doesn't undo a new sign-in", async (t) => {
  for (const lost of [false, true]) {
    const s = await refusedAddress(t, "record");
    await s.finish();
    assert.deepEqual([s.left(), s.joined(), s.sessions()], [["address"], 0, 0]);
    await s.start();
    assert.equal(s.joined(), 0);
    const again = await s.signIn(SAM);
    s.env.OPEN_TO_EVERYONE = "no new people";
    // Even if we never hear that the ledger has it, and it's finished a day later.
    if (lost) {
      s.loseDeletion();
      await s.office.daily();
      assert.deepEqual(s.left(), ["address"]);
    }
    await s.office.daily();
    assert.deepEqual([s.left(), s.joined(), s.sessions()], [[], 1, 1]);
    await ok(again("GET", "/api/settings"));
    assert.equal((await tries(s, SAM)).status, 200);
    // A deletion they ask for after that still removes it all.
    await ok((await s.signIn(SAM))("DELETE", "/api/me"));
    assert.deepEqual([s.joined(), s.sessions()], [0, 0]);
  }
});

test("an address that was refused before the deletion is done doesn't keep them here", async (t) => {
  const s = await refusedAddress(t, "record", { early: true });
  // They ask again, and the ledger never hears it. So the first one still counts.
  s.asking = (office, name, input) => { if (name === "record" && input[0].kind === "account") throw new Error("No answer"); };
  assert.equal((await s.sam("DELETE", "/api/me")).status, 503);
  s.asking = undefined;
  await s.finish();
  assert.deepEqual([s.left().includes("address"), s.joined(), s.sessions()], [true, 1, 1]);
  await s.office.daily();
  assert.deepEqual([s.joined(), s.sessions()], [0, 0]);
});

test("a deletion that's already done, and found again by the daily job, doesn't undo a new sign-in", async (t) => {
  const s = await refusedAddress(t, "record");
  await s.finish();
  await s.signIn(SAM);
  // Something else isn't confirmed yet, so the daily job looks at everything.
  s.ledgerDb.run("UPDATE entries SET confirmed = NULL");
  await s.office.daily();
  assert.deepEqual([s.joined(), s.sessions()], [1, 1]);
});

test("an address that's refused after the deletion is done doesn't keep them here, unless they've signed in again", async (t) => {
  for (const how of ["not at all", "again by itself", "signed in"]) {
    const s = await refusedAddress(t, "switches");
    assert.deepEqual([s.joined(), s.sessions()], [1, 1], "it might still be saved");
    if (how !== "not at all") assert.equal((await tries(s, SAM, { again: how === "again by itself" })).status, 200);
    await s.finish();
    assert.deepEqual(s.db.all("SELECT 1 FROM people WHERE did = ?", SAM), []);
    assert.deepEqual([s.joined(), s.sessions()], how === "signed in" ? [1, 2] : [0, 0], how);
  }
});

test("someone who only signed in is deleted too when the ledger's answer is lost, even after a restart or once their session is over", async (t) => {
  for (const [what, before] of Object.entries({
    "straight away": () => {},
    "after a restart": (s) => s.start(),
    "after their session is over": (s) => { s.now += 13 * 60 * MINUTE; },
    "after signing out": (s, sam) => ok(sam("DELETE", "/api/session")),
  })) {
    const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes" } });
    const sam = await s.signIn(SAM);
    const { ask } = s.ledger;
    s.ledger.ask = (office, name, input) => {
      const answer = ask.call(s.ledger, office, name, input);
      if (name === "record" && input[0].kind === "account") { s.ledger.ask = ask; throw new Error("Lost"); }
      return answer;
    };
    assert.equal((await sam("DELETE", "/api/me")).status, 503);
    assert.equal(codes(s).length, 1);
    await before(s, sam);
    s.now += MINUTE;
    await s.office.daily();
    assert.deepEqual(codes(s), [], what);
    assert.equal((await sam("GET", "/api/settings")).status, 401, what);
    for (const table of ["leaving", "sessions", "people"]) assert.deepEqual(s.db.all(`SELECT * FROM ${table}`), [], `${what}: ${table}`);
    s.env.OPEN_TO_EVERYONE = "no new people";
    assert.equal((await tries(s, SAM)).status, 403, what);
    // It's only done once. Signing in again later isn't undone.
    s.env.OPEN_TO_EVERYONE = "yes";
    const back = await s.signIn(SAM);
    s.now += DAY / 4;
    await s.office.daily();
    assert.equal((await back("GET", "/api/settings")).status, 200, what);
  }
});

// Someone asks to be deleted, and that isn't finished: the ledger doesn't get it, or
// has it and we don't hear. `s.fail` is "never" or "lost" until it's set to null.
const PENDING = "We couldn't finish deleting your account just now. We'll keep trying until it's done, and won't send you any more reminders.";
const OPENS = "2027-01-20";
async function pending(t, fail = "never", { letter = true, delivery = true, ask = true } = {}) {
  const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes" } });
  await ready(s);
  const others = codes(s).length;
  s.sam = await s.signIn(SAM);
  await ok(s.sam("PUT", "/api/dm", { on: true }));
  await ok(s.sam("PUT", "/api/email", { email: "sam@example.com" }));
  const link = /#\/confirm\/([\w-]+)/.exec(s.emails.at(-1).text)[1];
  await ok(s.sam("POST", "/api/confirm", { token: link }));
  if (letter) await ok(s.sam("PUT", "/api/reminder", { letter: LETTER, opensOn: OPENS, timeZone: "UTC" }));
  if (!delivery) await ok(s.sam("PUT", "/api/delivery", { on: false }));
  s.emails.length = 0;
  // Every question to the ledger goes through these two, also after a restart.
  s.asked = [];
  const isIt = (name, input) => name === "record" && input[0].kind === "account" && input[0].did === SAM;
  s.asking = async (_, name, input) => {
    if (isIt(name, input)) s.asked.push(input[0].version);
    await s.before?.(name, input);
    if (isIt(name, input) && s.fail === "never") throw new Error("Lost");
  };
  s.answered = async (_, name, input) => {
    if (isIt(name, input) && s.fail === "lost") throw new Error("Lost");
    await s.after?.(name, input);
  };
  s.days = async (n = 1) => { for (let i = 0; i < n; i++) { s.now += DAY; await s.office.daily(); } };
  s.joined = () => codes(s).length - others;
  s.row = () => s.db.get("SELECT restore, count FROM leaving WHERE did = ?", SAM);
  s.sent = () => s.internet.dms.filter((m) => m.to === SAM).length + s.emails.filter((m) => m.to !== ADDRESS).length;
  // Every row with their account ID, in any table.
  s.traces = () => s.db.all("SELECT name FROM sqlite_schema WHERE type = 'table'").flatMap(({ name }) =>
    s.db.all(`SELECT * FROM "${name}"`).filter((row) => JSON.stringify(row).includes(SAM)).map((row) => ({ table: name, ...row })));
  s.inLedger = () => ["account", "delivery", "dm", "address"].filter((kind) => s.ledger.look({ did: SAM, kind }))
    .concat(["reminder", "date"].filter((kind) => s.ledger.look({ did: SAM, kind, item: LETTER })));
  s.isGone = async (what) => {
    for (let i = 0; i < 2; i++) {
      assert.deepEqual([s.traces(), s.joined(), s.inLedger(), s.ledger.report().unconfirmed], [[], 0, ["account"], 0], what);
      await s.start();
      await s.days();
    }
  };
  // A new start, and it all works and stays.
  s.comesBack = async (what, back) => {
    back ??= await s.signIn(SAM);
    await ok(back("PUT", "/api/dm", { on: true }));
    const letter = { letter: "3kabcdefghij3", opensOn: new Date(s.now + 2 * DAY).toISOString().slice(0, 10), timeZone: "UTC" };
    // As the page does it: after a deletion, it reads the letter and asks again.
    const { status, body } = await back("PUT", "/api/reminder", letter);
    if (status !== 200) await ok(back("PUT", "/api/reminder", { ...letter, version: body.version }));
    const before = s.sent();
    await s.until(s.now + 4 * DAY);
    assert.deepEqual([s.sent() - before, s.joined(), s.row()], [1, 1, undefined], what);
  };
  s.fail = fail;
  if (ask) {
    const { status, body } = await s.sam("DELETE", "/api/me");
    assert.deepEqual([status, body.message, !!s.row()], [503, PENDING, true]);
  }
  return s;
}
const when = { letter: LETTER, opensOn: OPENS, timeZone: "UTC" };
const CHANGES = {
  "DMs on": ["PUT", "/api/dm", { on: true }],
  "DMs off": ["PUT", "/api/dm", { on: false }],
  "delivery on": ["PUT", "/api/delivery", { on: true }],
  "delivery off": ["PUT", "/api/delivery", { on: false }],
  "an address": ["PUT", "/api/email", { email: "new@example.com" }],
  "no address": ["DELETE", "/api/email"],
  "a letter": ["PUT", "/api/reminder", { ...when, letter: "3kabcdefghij4" }],
  "a letter moved": ["PUT", "/api/reminder", { ...when, opensOn: "2027-01-22" }],
  "a letter off": ["PUT", "/api/reminder/on", { ...when, on: false }],
  "a letter deleted": ["DELETE", "/api/reminder", { letter: LETTER }],
  "a letter we can't read": ["DELETE", "/api/reminder/waiting", when],
  "a letter that was read": ["PUT", "/api/reminder/read", { letter: LETTER }],
};

test("a deletion that isn't finished comes before anything else they ask for", async (t) => {
  for (const fail of ["never", "lost"])
    for (const [what, request] of Object.entries(CHANGES))
      for (const restart of [false, true]) {
        const s = await pending(t, fail);
        const name = JSON.stringify({ fail, what, restart });
        const before = s.db.all("SELECT * FROM choices");
        const { status, body } = await s.sam(...request);
        assert.deepEqual([status, body.message], [503, PENDING], name);
        assert.deepEqual(s.db.all("SELECT * FROM choices"), before, name);
        // They can still see their settings, and nothing says reminders are on.
        assert.equal((await ok(s.sam("GET", "/api/settings"))).delivery, false);
        assert.equal(s.db.get("SELECT delivery FROM people WHERE did = ?", SAM).delivery, 1, "what they chose is still saved");
        assert.equal((await ok(s.sam("GET", "/api/reminders"))).reachable, false);
        if (restart) await s.start();
        s.fail = null;
        // Now it can be finished, so this signs them out and isn't done.
        assert.equal((await s.sam(...request)).status, 401, name);
        assert.ok(s.asked.length > 1 && s.asked.every((version) => `${version}` === `${s.asked[0]}`), "always the same one");
        await s.isGone(name);
        await s.comesBack(name);
        assert.equal(s.db.get("SELECT delivery FROM people WHERE did = ?", SAM).delivery, 1);
      }
});

test("nothing is sent while a deletion isn't finished, however long that takes", async (t) => {
  for (const fail of ["never", "lost"]) {
    const s = await pending(t, fail);
    for (let day = 0; day < 70; day++) {
      await s.until(s.now + DAY);
      assert.ok(s.alarm > s.now - MINUTE, "the alarm never runs again and again");
      if (day === 30) await s.start();
    }
    assert.equal(s.sent(), 0);
    assert.ok(s.sets < 200, `${s.sets}`);
    assert.deepEqual(await s.health(), [200, "OK"]);
    assert.ok(s.row(), "we haven't stopped trying");
    s.fail = null;
    await s.days();
    await s.isGone(fail);
  }
});

test("asking to be deleted right before something is handed over stops it", async (t) => {
  for (const fail of ["never", "lost", null]) {
    const s = await pending(t, null, { ask: false });
    await s.until(Date.parse(`${OPENS}T00:00:00Z`) - DAY);
    let status;
    s.before = async (name) => {
      if (name !== "claim" || status) return;
      status = "asking";
      const sam = await s.signIn(SAM);
      s.fail = fail;
      status = (await sam("DELETE", "/api/me")).status;
    };
    await s.until(Date.parse(`${OPENS}T00:00:00Z`) + 2 * DAY);
    assert.deepEqual([status, s.sent()], [fail ? 503 : 200, 0], `${fail}`);
    s.fail = null;
    await s.days(4);
    await s.isGone(`${fail}`);
    assert.equal(s.sent(), 0);
  }
});

test("the email to confirm an address isn't sent after they've asked to be deleted", async (t) => {
  const s = await pending(t, "never", { ask: false });
  let status;
  s.before = async (name) => {
    if (name !== "switches" || status) return;
    status = (await s.sam("DELETE", "/api/me")).status;
  };
  assert.equal((await s.sam("PUT", "/api/email", { email: "new@example.com" })).status, 409);
  assert.deepEqual([status, s.sent()], [503, 0]);
  s.before = undefined;
  s.fail = null;
  await s.days();
  await s.isGone();
});

test("whatever they ask for at the same moment, nothing is left after the deletion", async (t) => {
  for (const [what, request] of Object.entries(CHANGES))
    for (const deletionFirst of [true, false])
      for (const fail of [null, "never"])
        for (const wait of [0, 1, 3, 8, 21]) {
          const s = await pending(t, null, { ask: false });
          s.fail = fail;
          const name = JSON.stringify({ what, deletionFirst, fail, wait });
          const both = [() => s.sam("DELETE", "/api/me"), () => s.sam(...request)];
          if (!deletionFirst) both.reverse();
          const first = both[0]();
          for (let i = 0; i < wait; i++) await null;
          const answers = await Promise.all([first, both[1]()]);
          assert.ok(answers.every(({ status }) => [200, 401, 409, 503].includes(status)), name);
          s.fail = null;
          await s.days();
          assert.deepEqual([s.traces(), s.joined(), s.inLedger()], [[], 0, ["account"]], name);
        }
});

test("signing in finishes the deletion first, and is a new start", async (t) => {
  for (const fail of ["never", "lost"]) {
    const s = await pending(t, fail);
    s.fail = null;
    const back = await s.signIn(SAM);
    assert.equal(s.row(), undefined);
    assert.equal((await s.sam("GET", "/api/settings")).status, 401, "the old one has ended");
    assert.equal((await ok(back("GET", "/api/settings"))).chosen, false);
    await s.comesBack(fail, back);

    // Not if they can't join now, or if a page only asks for a new session.
    const closed = await pending(t, fail);
    closed.fail = null;
    closed.env.OPEN_TO_EVERYONE = "no new people";
    assert.equal((await tries(closed, SAM)).status, 403);
    await closed.isGone(fail);
    const page = await pending(t, fail);
    page.fail = null;
    assert.equal((await tries(page, SAM, { again: true })).status, 401);
    await page.isGone(fail);

    // Nor before it's finished.
    const still = await pending(t, fail);
    const before = still.db.all("SELECT * FROM sessions").length;
    const answer = await tries(still, SAM);
    assert.deepEqual([answer.status, answer.body.message], [503, PENDING]);
    assert.equal(still.db.all("SELECT * FROM sessions").length, before);
    still.fail = null;
    await still.days();
    await still.isGone(fail);
  }
});

test("a sign-in that was waiting when they asked to be deleted doesn't go through", async (t) => {
  for (const fail of ["never", "lost", null]) {
    const s = await pending(t, null, { ask: false });
    const { person } = s.identity;
    s.identity.person = async (did) => {
      s.identity.person = person;
      const found = await person(did);
      s.fail = fail;
      assert.equal((await s.sam("DELETE", "/api/me")).status, fail ? 503 : 200);
      return found;
    };
    const before = s.db.all("SELECT * FROM sessions").length;
    assert.equal((await tries(s, SAM)).status, 401);
    assert.ok(s.db.all("SELECT * FROM sessions").length <= before);
    s.fail = null;
    await s.days();
    await s.isGone(`${fail}`);
  }
});

test("once it's done, a late answer about the same deletion can't touch a new start", async (t) => {
  const hold = (s, which) => {
    const held = {};
    held.started = new Promise((started) => {
      s[which] = (name, input) => {
        if (name !== held.name || (input[0].kind ?? "account") !== "account") return;
        s[which] = undefined;
        return new Promise((done) => { held.go = done; started(); });
      };
    });
    return held;
  };
  // Waiting for the last step, after it's done here.
  const s = await pending(t, null, { ask: false });
  const held = hold(s, "before");
  held.name = "confirm";
  const first = s.sam("DELETE", "/api/me");
  await held.started;
  const back = await s.signIn(SAM);
  // They can ask for another before the first one has told the ledger.
  assert.equal((await back("PUT", "/api/dm", { on: true })).status, 409, "nobody has seen the answer yet");
  s.fail = "never";
  assert.equal((await back("DELETE", "/api/me")).status, 503);
  s.fail = null;
  const last = await s.signIn(SAM);
  assert.equal((await ok(last("GET", "/api/settings"))).chosen, false);
  held.go();
  await ok(first);
  await s.comesBack("confirm", last);

  // The office starts again while the old one still waits for an answer. The new one
  // finishes it, they come back, and then the old one hears.
  for (const which of ["before", "after"]) {
    const s = await pending(t, null, { ask: false });
    const held = hold(s, which);
    held.name = "record";
    const first = s.sam("DELETE", "/api/me").catch(() => {});
    await held.started;
    await s.start();
    const back = await s.signIn(SAM);
    await ok(back("PUT", "/api/dm", { on: true }));
    held.go();
    await first;
    assert.equal((await ok(back("GET", "/api/settings"))).dm, true, which);
    await s.days(2);
    assert.equal(s.joined(), 1, which);
    await s.comesBack(which);
  }
});

// Keeps back the ledger's answers, one at a time and each only once.
function holds(s) {
  const list = [];
  s.after = async (name, [input]) => {
    const i = list.findIndex((one) => one.name === name && one.kind === input?.kind);
    if (i < 0) return;
    const [one] = list.splice(i, 1);
    one.arrived();
    await one.opened;
  };
  return (name, kind) => {
    const one = { name, kind };
    one.there = new Promise((done) => (one.arrived = done));
    one.opened = new Promise((done) => (one.go = done));
    list.push(one);
    return one;
  };
}
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(setImmediate); };

test("what the daily job was looking up when they asked to be deleted isn't turned off afterwards", async (t) => {
  const s = await pending(t, null, { ask: false });
  // The ledger never gets this, so the daily job would turn it off.
  s.before = (name, [input]) => {
    if (name !== "record" || input.kind !== "dm") return;
    s.before = undefined;
    throw new Error("Lost");
  };
  assert.equal((await s.sam("PUT", "/api/dm", { on: true })).status, 503);
  s.now += 11 * MINUTE;
  const hold = holds(s);
  const look = hold("look", "dm"), deletion = hold("record", "account"), off = hold("record", "dm");
  const daily = s.office.daily();
  await look.there;
  const leaving = s.sam("DELETE", "/api/me");
  await deletion.there;
  look.go();
  await settle();
  deletion.go();
  await ok(leaving);
  off.go();
  await daily;
  await s.isGone();
});

test("a deletion's late answer doesn't sign out someone who has come back since", async (t) => {
  const s = await pending(t, null, { ask: false });
  const hold = holds(s);
  // Done here, and only telling the ledger so takes long.
  const telling = hold("confirm", "account");
  const first = s.sam("DELETE", "/api/me");
  await telling.there;
  const again = await s.signIn(SAM);
  const answer = hold("record", "account");
  const second = again("DELETE", "/api/me");
  await answer.there;
  telling.go();
  await ok(first);
  const back = await s.signIn(SAM);
  answer.go();
  await second;
  assert.equal((await back("GET", "/api/settings")).status, 200);
  assert.equal(s.joined(), 1);
});

test("of two sign-ins waiting for a deletion, one can't undo what the other asked for", async (t) => {
  const s = await pending(t, "lost");
  s.fail = null;
  const telling = holds(s)("confirm", "account");
  const waiting = tries(s, SAM);
  await telling.there;
  const other = await s.signIn(SAM);
  const leaving = other("DELETE", "/api/me");
  await settle();
  telling.go();
  await ok(leaving);
  assert.equal((await waiting).status, 401);
  await s.isGone();
});

test("signing in while they're asking to be deleted waits for that, and is a new start", async (t) => {
  const s = await pending(t, null, { ask: false });
  let go;
  const asking = new Promise((done) => {
    s.before = (name, [input]) => {
      if (name !== "record" || input.kind !== "account") return;
      s.before = undefined;
      return new Promise((ok) => { go = ok; done(); });
    };
  });
  const leaving = s.sam("DELETE", "/api/me");
  await asking;
  const signingIn = s.signIn(SAM);
  await new Promise((done) => setTimeout(done, 20));
  go();
  await ok(leaving);
  await s.comesBack("signed in", await signingIn);
});

test("two at once share one try, and both are told", async (t) => {
  const s = await pending(t, null, { ask: false });
  const [a, b] = await Promise.all([s.sam("DELETE", "/api/me"), s.sam("DELETE", "/api/me")]);
  assert.deepEqual([a.status, b.status, s.asked.length], [200, 200, 1]);
  await s.isGone();
});

test("what the daily job read before a deletion was done doesn't come back after it", async (t) => {
  for (const name of ["lookAll", "look", "record"]) {
    const s = await pending(t, null, { ask: false });
    // Something unfinished of Sam's, so the daily job looks at everything.
    s.fail = null;
    s.db.run("UPDATE choices SET noted = 0, saved = 0 WHERE did = ? AND kind = 'dm'", SAM);
    if (name === "record") s.ledgerDb.run("DELETE FROM entries WHERE kind = 'dm'");
    s.ledgerDb.run("UPDATE entries SET confirmed = NULL");
    let go;
    const started = new Promise((done) => {
      s.after = (asked, input) => {
        if (asked !== name || (name !== "lookAll" && input[0].did !== SAM)) return;
        s.after = undefined;
        return new Promise((ok) => { go = ok; done(); });
      };
    });
    s.now += 11 * MINUTE;
    const daily = s.office.daily();
    await started;
    await ok(s.sam("DELETE", "/api/me"));
    const back = await s.signIn(SAM);
    assert.equal((await ok(back("GET", "/api/settings"))).chosen, false);
    go();
    await daily;
    assert.deepEqual([(await ok(back("GET", "/api/settings"))).chosen, s.joined()], [false, 1], name);
    await s.comesBack(name, back);
  }
});

test("until a deletion is finished, the daily job asks the ledger about nothing else of theirs", async (t) => {
  for (const change of [
    "UPDATE choices SET noted = 0, saved = 0 WHERE did = ? AND kind = 'dm'",
    "DELETE FROM choices WHERE did = ? AND kind = 'dm'",
  ]) {
    const s = await pending(t, "never");
    s.db.run(change, SAM);
    s.ledgerDb.run("UPDATE entries SET confirmed = NULL");
    const about = [];
    s.before = (name, input) => { if (JSON.stringify(input).includes(SAM)) about.push(`${name} ${input[0].kind}`); };
    await s.days();
    assert.deepEqual([...new Set(about)], ["record account"], change);
    s.fail = null;
    await s.days();
    assert.deepEqual([s.traces(), s.joined(), s.inLedger()], [[], 0, ["account"]], change);
  }
});

test("trying again by ourselves is the same deletion, and asking again is a newer one", async (t) => {
  for (const fail of ["never", "lost"]) {
    const s = await pending(t, fail);
    const first = s.row();
    assert.equal((await s.sam("PUT", "/api/dm", { on: true })).status, 503);
    await s.office.daily();
    assert.deepEqual(s.row(), first);
    assert.ok(s.asked.length > 2 && s.asked.every(([, count]) => count === first.count));
    assert.equal((await s.sam("DELETE", "/api/me")).status, 503);
    assert.ok(s.row().count > first.count);
    s.fail = null;
    await s.days();
    await s.isGone(fail);
  }
});

test("a request to delete from before can't delete a new start", async (t) => {
  const s = await pending(t, null, { ask: false });
  const { person } = s.identity;
  let go;
  const started = new Promise((done) => {
    s.identity.person = (did) => {
      s.identity.person = person;
      return new Promise((ok) => { go = () => ok(person(did)); done(); });
    };
  });
  const old = s.sam("DELETE", "/api/me");
  await started;
  await ok(s.sam("DELETE", "/api/me"));
  const back = await s.signIn(SAM);
  await ok(back("PUT", "/api/dm", { on: true }));
  go();
  assert.equal((await old).status, 401);
  assert.deepEqual([(await ok(back("GET", "/api/settings"))).dm, s.joined()], [true, 1]);
});

test("the daily job finishes each deletion by itself, and carries on with the rest", async (t) => {
  const s = await pending(t, "never");
  const robin = await s.signIn();
  // Robin's can be finished, and someone else has something unfinished.
  s.before = (name, [input]) => { if (name === "record" && input.kind === "account" && input.did === ROBIN) throw new Error("Lost"); };
  assert.equal((await robin("DELETE", "/api/me")).status, 503);
  assert.equal((await ok(robin("GET", "/api/admin"))).leaving, 2);
  // An admin who's leaving can still pause everything.
  assert.equal((await turn(robin, "sending", false)).on, false);
  s.before = undefined;
  await s.days();
  assert.deepEqual(s.db.all("SELECT did FROM leaving").map(({ did }) => did), [SAM]);
  assert.ok(s.logs.some((line) => line === "deletions: 1 not finished yet"), s.logs.join("\n"));
  assert.equal(s.db.get("SELECT count(*) AS n FROM people WHERE did = ?", ROBIN).n, 0);
  s.fail = null;
  await s.days();
  assert.equal(s.row(), undefined);
});

test("links in emails, and what the email service says, while a deletion isn't finished", async (t) => {
  const s = await pending(t, "never");
  const token = "u".repeat(43);
  const unsubscribe = () => s.ask(`/unsubscribe?t=${token}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
  s.db.run("UPDATE people SET unsubscribe = ? WHERE did = ?", token, SAM);
  const before = s.db.all("SELECT * FROM choices");
  const page = await unsubscribe();
  assert.equal(page.status, 503);
  assert.match(await page.text(), /We may still email this address\. Try again in a minute\./);
  assert.deepEqual(s.db.all("SELECT * FROM choices"), before);
  s.fail = null;
  assert.equal((await unsubscribe()).status, 200);
  await s.isGone("unsubscribed");

  const other = await pending(t, "never", { ask: false });
  await ok(other.sam("PUT", "/api/email", { email: "new@example.com" }));
  const [, link] = /#\/confirm\/([\w-]+)/.exec(other.emails.at(-1).text);
  assert.equal((await other.sam("DELETE", "/api/me")).status, 503);
  const answer = await other.sam("POST", "/api/confirm", { token: link });
  assert.deepEqual([answer.status, answer.body.message], [503, PENDING]);
  assert.equal(other.db.get("SELECT confirmed FROM people WHERE did = ?", SAM).confirmed, 0);
});

test("if we can't even save that they asked, nothing says we'll keep trying", async (t) => {
  const s = await pending(t, null, { ask: false });
  s.broken.ledger = true;
  await s.start();
  const { status, body } = await s.sam("DELETE", "/api/me");
  assert.deepEqual([status, body.message, s.row()], [503, "That didn't work just now. Try again in a minute.", undefined]);
});

test("stopping at any question to the ledger, even with a restart, still ends in a whole deletion", async (t) => {
  for (const how of ["before", "after"])
    for (let stop = 0; ; stop++) {
      const s = await pending(t, "lost");
      s.fail = null;
      let asked = 0;
      s[how] = () => { if (asked++ >= stop) throw new Error("Lost"); };
      s.now += 11 * MINUTE;
      await s.office.daily();
      const isOver = asked <= stop;
      s[how] = undefined;
      await s.start();
      // They come back as soon as they can, and only turn something off.
      const back = await s.signIn(SAM);
      await ok(back("PUT", "/api/dm", { on: false }));
      await s.days(3);
      assert.deepEqual([s.joined(), s.row(), (await tries(s, SAM)).status], [1, undefined, 200], `${how} ${stop}`);
      await s.comesBack(`${how} ${stop}`);
      if (isOver) break;
      assert.ok(stop < 40);
    }
});

// The version before this doesn't know who's leaving. If the site goes back to it
// for a while, things can change before the deletion is finished.
async function wentBack(t, requests, options) {
  const s = await pending(t, "never", options);
  const row = s.db.get("SELECT * FROM leaving");
  s.db.run("DELETE FROM leaving");
  await s.start();
  const sam = await s.signIn(SAM);
  for (const request of requests) await sam(...request);
  s.db.run("INSERT INTO leaving (did, restore, count, saved) VALUES (?, ?, ?, ?)", ...Object.values(row));
  await s.start();
  s.fail = null;
  return s;
}
test("after going back a version: something turned on since then stays, and what's off stays off", async (t) => {
  const letter = CHANGES["a letter"];
  for (const requests of [[CHANGES["DMs on"]], [CHANGES["DMs on"], letter], [CHANGES["delivery off"], CHANGES["DMs on"]]])
    for (const delivery of [true, false]) {
      const s = await wentBack(t, requests, { delivery });
      const what = JSON.stringify({ requests, delivery });
      await s.days(3);
      const isOn = delivery && requests[0] !== CHANGES["delivery off"];
      const { dm, delivery: on } = s.db.get("SELECT dm, delivery FROM people WHERE did = ?", SAM);
      assert.deepEqual([dm, on, s.joined(), s.row(), s.ledger.report().unconfirmed], [1, isOn ? 1 : 0, 1, undefined, 0], what);
      assert.equal(new Set(s.asked.map(String)).size, 1, "never a newer one");
      if (!isOn) await s.until(Date.parse(`${OPENS}T00:00:00Z`) + 3 * DAY);
      if (!isOn) assert.equal(s.sent(), 0, what);
    }
});

test("after going back a version: if they only turned things off, that goes too", async (t) => {
  for (const what of ["DMs off", "delivery off", "no address", "a letter off", "a letter deleted"]) {
    const s = await wentBack(t, [CHANGES[what]]);
    await s.days();
    await s.isGone(what);
    await s.comesBack(what);
    // It's tried again like the first one if that fails.
    const again = await wentBack(t, [CHANGES[what]]);
    const first = again.row();
    again.after = (name, [input]) => { if (name === "record" && input.kind === "account") again.fail = "never"; };
    await again.days();
    assert.ok(again.row().count > first.count);
    assert.equal((await tries(again, SAM)).status, 503);
    again.after = undefined;
    again.fail = null;
    await again.days();
    await again.isGone(what);
  }
});

test("after going back a version: a deletion they finished there counts", async (t) => {
  const s = await pending(t, "never");
  const { restore, count } = s.row();
  s.fail = null;
  s.ledger.record({ did: SAM, kind: "account", value: "deleted", version: [restore, count + 1] });
  await s.days();
  assert.deepEqual([s.traces(), s.joined(), s.row()], [[], 0, undefined]);
});

test("after a restore, a deletion from before it waits, and nothing is sent or changed", async (t) => {
  const s = await pending(t, "never");
  s.fail = null;
  const before = s.row();
  s.ledgerDb.run("UPDATE state SET restore = 2");
  s.db.run("UPDATE office SET restore = 2");
  await s.start();
  s.asked.length = 0;
  for (const request of [CHANGES["DMs on"], CHANGES["DMs off"], ["DELETE", "/api/me"]]) {
    const { status, body } = await s.sam(...request);
    assert.deepEqual([status, body.message], [503, PENDING]);
  }
  assert.equal((await tries(s, SAM)).status, 503);
  await s.until(Date.parse(`${OPENS}T00:00:00Z`) + 3 * DAY);
  assert.deepEqual([s.row(), s.asked, s.sent()], [before, [], 0]);
});

test("DMs turned on after a deletion whose answer was lost stay on, and so does the account", async (t) => {
  const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes" } });
  await ready(s);
  const before = codes(s).length;
  const sam = await s.signIn(SAM);
  const { ask } = s.ledger;
  s.ledger.ask = (office, name, input) => {
    const answer = ask.call(s.ledger, office, name, input);
    if (name === "record" && input[0].kind === "account") { s.ledger.ask = ask; throw new Error("Lost"); }
    return answer;
  };
  assert.equal((await sam("DELETE", "/api/me")).status, 503);
  s.db.run("DELETE FROM leaving"); // From before we saved that.
  await ok(sam("PUT", "/api/dm", { on: true }));
  s.now += MINUTE;
  await s.office.daily();
  assert.equal(s.db.all("SELECT did FROM leaving").length, 0);
  assert.equal(codes(s).length, before + 1);
  assert.ok((await ok(sam("GET", "/api/settings"))).dm);
  assert.ok(s.db.get("SELECT dm FROM people WHERE did = ?", SAM).dm);
});

test("a sign-in that's waiting when the daily job finishes a deletion doesn't add them back", async (t) => {
  const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes" } });
  const sam = await s.signIn(SAM);
  await ok(sam("PUT", "/api/delivery", { on: false }));
  const { ask } = s.ledger;
  s.ledger.ask = (office, name, input) => {
    const answer = ask.call(s.ledger, office, name, input);
    if (name === "record" && input[0].kind === "account") { s.ledger.ask = ask; throw new Error("Lost"); }
    return answer;
  };
  assert.equal((await sam("DELETE", "/api/me")).status, 503);
  const { person } = s.identity;
  s.identity.person = async (did) => {
    s.identity.person = person;
    const found = await person(did);
    await s.office.daily();
    return found;
  };
  const token = await s.internet.proof(SAM);
  assert.equal((await post(s, "/api/session", { token })).status, 401);
  assert.deepEqual([codes(s), s.db.all("SELECT * FROM sessions")], [[], []]);
});

test("everyone we keep something for is added once, and a deletion after that lasts", async (t) => {
  const s = await setup(t);
  const other = (n) => `did:plc:${String(n).repeat(24)}`;
  // As it was before there was a list.
  s.db.exec("DELETE FROM joined; DELETE FROM times WHERE name = 'joined'");
  const at = s.now;
  s.db.run("INSERT INTO people (did) VALUES (?)", other(2));
  s.db.run("INSERT INTO reminders (did, letter, opens_on, time_zone, send_at, done) VALUES (?, ?, '', '', 0, 1)", other(3), LETTER);
  s.db.run("INSERT INTO deliveries (did, letter, channel, status, next_try) VALUES (?, ?, 'dm', 'sent', 0)", other(4), LETTER);
  s.db.run("INSERT INTO choices (did, item, kind, restore, count, value, noted, saved) VALUES (?, '', 'dm', 1, 0, 'off', 1, ?), ('a hash', '', 'reread', 1, 0, 'deleted', 1, ?), (?, '', 'address', 1, 0, 'changed', 1, ?)", other(5), at, at, other(8), at);
  s.db.run("INSERT INTO agents (id, did, name, token, added) VALUES ('a', ?, 'a', 'a', 0)", other(6));
  s.db.run("INSERT INTO sessions (id, did, ends) VALUES ('a', ?, ?), ('b', ?, ?)", SAM, at + DAY, other(7), at);
  // It fails partway: nothing is saved, and the site doesn't open.
  const { run } = s.db;
  let n = 0;
  s.db.run = (sql, ...values) => { if (sql.includes("INTO joined") && ++n === 4) throw new Error("Made-up problem"); return run(sql, ...values); };
  await assert.rejects(s.start(), /Made-up problem/);
  assert.deepEqual([n, codes(s), s.db.get("SELECT 1 FROM times WHERE name = 'joined'")], [4, [], undefined]);
  // And if it fails at the very end.
  s.db.run = (sql, ...values) => { if (sql.includes("INTO times") && values[0] === "joined") throw new Error("Made-up problem"); return run(sql, ...values); };
  await assert.rejects(s.start(), /Made-up problem/);
  assert.deepEqual(codes(s), []);
  s.db.run = run;
  await s.start();
  assert.equal(codes(s).length, 6);
  s.env.OPEN_TO_EVERYONE = "no new people";
  await ok((await s.signIn(SAM))("DELETE", "/api/me"));
  // It isn't done again, even if something turned up for them.
  s.db.run("INSERT INTO sessions (id, did, ends) VALUES ('c', ?, ?)", SAM, at + DAY);
  await s.start();
  assert.equal(codes(s).length, 5);
  assert.equal((await tries(s, SAM)).status, 403);
});

test("while the key is being replaced, both codes count, and signing in saves the new one", async (t) => {
  const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes" } });
  const swap = async (key, old) => { Object.assign(s.env, { LEDGER_KEY: key, LEDGER_KEY_OLD: old }); await s.start(); };
  const [first, second] = [ENV.LEDGER_KEY, "another made-up key ".repeat(3)];
  const call = await s.signIn(SAM);
  const old = codes(s);
  s.env.OPEN_TO_EVERYONE = "no new people";
  await swap(second, first);
  // Everyone we hold something for gets a new one straight away. This is for
  // someone who had only signed in, and comes back later.
  const swapCode = (code) => { s.db.run("DELETE FROM joined"); s.db.run("INSERT INTO joined (person, made_with) VALUES (?, 'the old key')", code); };
  swapCode(old[0]);
  await ok(call("GET", "/api/settings"));
  assert.deepEqual(codes(s), old);
  // A page that's still signed in counts as well.
  assert.equal((await tries(s, SAM, { again: true })).status, 200);
  const now = codes(s);
  assert.ok(now.length === 1 && now[0] !== old[0], "only the new one");
  await swap(second, undefined);
  assert.equal((await tries(s, SAM)).status, 200);
  // Deleting removes either kind, and both.
  for (const saved of [old, now, [...old, ...now]]) {
    await swap(second, first);
    await ok((await s.signIn(SAM))("GET", "/api/settings"));
    const page = await s.signIn(SAM);
    s.db.run("DELETE FROM joined");
    for (const code of saved) s.db.run("INSERT INTO joined (person, made_with) VALUES (?, 'a key')", code);
    await ok(page("DELETE", "/api/me"));
    assert.deepEqual(codes(s), []);
    swapCode(old[0]);
  }
  // Someone who didn't sign in in time has to be let in again.
  await swap(second, undefined);
  assert.equal((await tries(s, SAM)).status, 403);
});

test("with two keys, everyone here who has joined gets a new code, and the old ones go with the old key", async (t) => {
  const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes" } });
  const swap = async (key, old) => { Object.assign(s.env, { LEDGER_KEY: key, LEDGER_KEY_OLD: old }); await s.start(); };
  const [first, second, third] = [ENV.LEDGER_KEY, "another made-up key ".repeat(3), "a third made-up key ".repeat(3)];
  const call = await ready(s);
  await ok(call("PUT", "/api/reminder", { letter: LETTER, opensOn: "2027-06-30", timeZone: "UTC" }));
  await s.signIn(SAM);
  const old = codes(s);
  // Robin has settings and no session. Sam has only a session.
  s.db.run("DELETE FROM sessions WHERE did = ?", ROBIN);
  // And these never joined, whatever is here.
  const stranger = `did:plc:${"c4".repeat(12)}`;
  s.db.run("INSERT INTO people (did) VALUES (?)", stranger);
  s.db.run("INSERT INTO choices (did, item, kind, restore, count, value, noted, saved) VALUES (?, '', 'address', 1, 0, 'changed', 1, ?)", `did:plc:${"d5".repeat(12)}`, s.now);
  await swap(second, first);
  assert.equal(codes(s).length, 2);
  assert.ok(codes(s).every((code) => !old.includes(code)));
  // Someone who didn't come back in time still has their old one.
  const late = (code) => s.db.run("INSERT INTO joined (person, made_with) VALUES (?, ?)", code, "the first key");
  late("made-up code");
  await s.start();
  assert.equal(codes(s).length, 3);
  await swap(second, undefined);
  assert.equal(codes(s).length, 2);
  s.env.OPEN_TO_EVERYONE = "no new people";
  assert.equal((await tries(s, SAM)).status, 200);
  assert.equal((await tries(s, stranger)).status, 403);
  // The key changed, and the old one was forgotten. Nothing is lost, and adding it
  // puts everything right.
  const before = codes(s);
  await swap(third, undefined);
  assert.equal((await tries(s, SAM)).status, 403);
  assert.equal((await tries(s, ROBIN)).status, 200);
  await s.start();
  assert.ok(before.every((code) => codes(s).includes(code)));
  await swap(third, second);
  assert.equal((await tries(s, SAM)).status, 200);
});

test("a deletion the daily job finishes removes them too, unless they've chosen something since", async (t) => {
  for (const back of [false, true]) {
    const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes" } });
    const sam = await s.signIn(SAM);
    await ok(sam("PUT", "/api/delivery", { on: false }));
    // The ledger has the deletion, but its answer gets lost.
    const { ask } = s.ledger;
    s.ledger.ask = (office, name, input) => {
      const answer = ask.call(s.ledger, office, name, input);
      if (name === "record" && input[0].kind === "account") { s.ledger.ask = ask; throw new Error("Lost"); }
      return answer;
    };
    assert.equal((await sam("DELETE", "/api/me")).status, 503);
    s.db.run("DELETE FROM leaving"); // From before we saved that.
    assert.equal(codes(s).length, 1);
    if (back) await ok(sam("PUT", "/api/delivery", { on: false }));
    // Opened after the deletion was asked for. It ends with the rest.
    const open = await s.signIn(SAM);
    s.now += MINUTE;
    await s.office.daily();
    const closed = [(await open("GET", "/api/settings")).status];
    assert.deepEqual([codes(s).length, s.db.all("SELECT 1 FROM people").length], back ? [1, 1] : [0, 0]);
    assert.deepEqual(closed, back ? [200] : [401]);
  }
});

test("Admin says who can use it and how many sends are unfinished, and never who has joined", async (t) => {
  const s = await setup(t, { env: LISTS });
  const call = await ready(s);
  await s.signIn(SAM).catch(() => {});
  const look = async () => ok(call("GET", "/api/admin"));
  for (const [value, opening] of [["yes", "yes"], ["no new people", "no new people"], [undefined, "missing"], ["", "missing"], ["Yes", "unknown"]]) {
    s.env.OPEN_TO_EVERYONE = value;
    assert.equal((await look()).opening, opening);
  }
  s.env.OPEN_TO_EVERYONE = "yes";
  await s.signIn(SAM);
  const people = (await look()).totals.people;
  assert.equal(people, 1, "only signing in doesn't count");
  for (const [i, status] of ["pending", "sending", "stopping", "reporting", "sent", "failed", "off", "unsure"].entries())
    s.db.run("INSERT INTO deliveries (did, letter, channel, status, next_try) VALUES (?, ?, 'dm', ?, ?)", SAM, `made-up-${i}`, status, s.now + DAY);
  const answer = await look();
  assert.equal(answer.unfinished, 3);
  const text = JSON.stringify([answer, s.logs]);
  for (const code of codes(s)) assert.ok(!text.includes(code));
  assert.equal(codes(s).length, 2);
});

test("a pause is fine on /health for a day, and then late reminders count", async (t) => {
  const s = await setup(t);
  const call = await ready(s);
  assert.deepEqual(await s.health(), [200, "OK"]);
  const late = () => s.db.run("INSERT INTO deliveries (did, letter, channel, status, next_try, due) VALUES (?, ?, 'dm', 'pending', ?, ?)", ROBIN, LETTER, s.now, s.now);
  await turn(call, "sending", false);
  const paused = s.now;
  late();
  await s.until(paused + 12 * 60 * MINUTE);
  // Neither a restart nor pausing again starts the day again.
  await s.start();
  await turn(await s.signIn(), "sending", false);
  await s.until(paused + DAY);
  assert.deepEqual(await s.health(), [200, "OK, but sending is paused"]);
  s.now += MINUTE;
  assert.deepEqual(await s.health(), [503, "running late"]);
  s.db.run("DELETE FROM deliveries");
  s.now += MINUTE;
  assert.deepEqual(await s.health(), [200, "OK, but sending is paused"]);
  // Turning it on ends that, and the next pause gets its own day.
  const next = await s.signIn();
  await turn(next, "sending", true);
  s.now += MINUTE;
  assert.deepEqual(await s.health(), [200, "OK"]);
  await turn(next, "sending", false);
  late();
  await s.until(s.now + 60 * MINUTE);
  assert.deepEqual(await s.health(), [200, "OK, but sending is paused"]);
});

// What may still be saved in Cloudflare from before. Nothing reads it.
const LEFT_OVER = { INVITED_DIDS: "*", ALLOWED_EMAILS: "nobody@example.com", OPEN_TO_EVERYONE: "no new people", ADMIN_OPEN_ON: "2026-01-01" };
const ADMIN_ROUTES = [["GET", "/api/admin"], ["PUT", "/api/admin/switch", { name: "sending", on: true, number: 99 }], ["POST", "/api/admin/test", { letter: LETTER, timeZone: "UTC" }],
  ["DELETE", "/api/admin/test", { letter: LETTER }], ["POST", "/api/admin/dm-account/connect", {}], ["POST", "/api/admin/dm-account/finish", {}]];

test("the live site is open to everyone, whatever is left over in Cloudflare", async (t) => {
  for (const env of [{}, LEFT_OVER]) {
    const s = await setup(t, { env, asLive: true });
    // Sending is still off until an admin turns it on.
    const sam = await s.signIn(SAM);
    assert.equal((await sam("PUT", "/api/dm", { on: true })).status, 503);
    const robin = await ready(s);
    assert.equal((await ok(robin("GET", "/api/admin"))).opening, "yes");
    await ok(sam("PUT", "/api/dm", { on: true }));
    await ok(sam("PUT", "/api/email", { email: "sam@example.com" }));
    s.emails.length = 0;
    await ok(sam("PUT", "/api/reminder", { letter: LETTER, opensOn: "2027-01-05", timeZone: "UTC" }));
    await s.until(s.now + DAY);
    // Only to their own account, and not to an address they haven't confirmed.
    assert.deepEqual([s.internet.dms.map((m) => m.to), s.emails], [[SAM], []]);
    const later = await s.signIn(SAM);
    await ok(later("PUT", "/api/email", { email: "sam@example.com" }));
    await ok(later("POST", "/api/confirm", { token: /#\/confirm\/([\w-]+)/.exec(s.emails.at(-1).text)[1] }));
    s.emails.length = 0;
    await ok(later("PUT", "/api/reminder", { letter: "3kabcdefghij3", opensOn: "2027-01-06", timeZone: "UTC" }));
    await s.until(s.now + DAY);
    assert.deepEqual([s.internet.dms.map((m) => m.to), s.emails.map((m) => m.to)], [[SAM, SAM], ["sam@example.com"]]);
  }
});

test("Admin is always open, and only to an admin", async (t) => {
  for (const env of [{}, LEFT_OVER]) {
    const s = await setup(t, { env, asLive: true });
    const robin = await s.signIn();
    const sam = await s.signIn(SAM);
    const nowhere = (await sam("GET", "/api/nothing")).body;
    const before = (await ok(robin("GET", "/api/admin"))).switches;
    for (const [method, path, input] of ADMIN_ROUTES) {
      const answer = await sam(method, path, input);
      assert.deepEqual([answer.status, answer.body], [404, nowhere], path);
      const signedOut = await s.ask(path, { method, headers: { origin: ENV.ORIGIN }, ...(input && { body: JSON.stringify(input) }) });
      assert.deepEqual([signedOut.status, await signedOut.json()], [404, nowhere], path);
    }
    assert.equal((await ok(sam("GET", "/api/settings"))).admin, undefined);
    assert.deepEqual((await ok(robin("GET", "/api/admin"))).switches, before);
    // The page itself is the same one everyone gets, with nothing from Admin in it.
    const [page, home] = [await s.ask("/admin"), await s.ask("/")];
    assert.deepEqual([page.status, await page.text()], [200, await home.text()]);
    s.now += 40 * DAY;
    assert.equal((await (await s.signIn())("GET", "/api/admin")).status, 200);
  }
});

test("when a site that used the lists opens to everyone, nothing is lost and nothing goes out while sending is off", async (t) => {
  const s = await setup(t, { env: { ...LISTS, OPEN_TO_EVERYONE: "yes" } });
  const call = await ready(s);
  const sam = await s.signIn(SAM);
  await ok(sam("PUT", "/api/dm", { on: true }));
  await ok(sam("PUT", "/api/reminder", { letter: LETTER, opensOn: "2027-01-05", timeZone: "UTC" }));
  await addTest(call);
  // Sam's has been held back, because they aren't on the list. Then sending is turned off.
  delete s.env.OPEN_TO_EVERYONE;
  await turn(call, "sending", false);
  await s.until(s.now + 2 * DAY);
  const saved = () => ["people", "joined", "reminders", "choices"].map((table) => s.db.all(`SELECT * FROM ${table}`));
  const before = saved();
  assert.equal(before[1].length, 2);
  s.asLive = true;
  await s.start();
  await s.ask("/");
  await s.until(s.now + 2 * DAY);
  assert.deepEqual([s.internet.dms, s.emails, saved()], [[], [], before]);
  await turn(await s.signIn(), "sending", true);
  await s.until(s.now + 20 * MINUTE);
  assert.deepEqual([s.internet.dms.map((m) => m.to).sort(), s.emails.map((m) => m.to)], [[ROBIN, SAM].sort(), [ADDRESS]]);
});

test("the page our account's host reads is public, and has no private keys", async (t) => {
  const s = await setup(t, {});
  const res = await s.ask("/oauth/dm-client-metadata.json");
  const text = await res.text();
  const { client_id, redirect_uris, jwks } = JSON.parse(text);
  assert.deepEqual([res.status, client_id, redirect_uris], [200, "https://talksoon.at/oauth/dm-client-metadata.json", ["https://talksoon.at/admin"]]);
  assert.equal(jwks.keys.length, 1);
  for (const secret of ["d", "p", "q", "dp", "dq", "qi", "k"]) assert.ok(!(secret in jwks.keys[0]));
  assert.ok(!text.includes(JSON.parse(s.env.DM_CLIENT_KEY).d));
  // The one for people signing in is answered the same way, only at its new address.
  const people = await s.ask("/oauth-client-metadata.json");
  assert.deepEqual([people.status, [...people.headers]], [200, [...res.headers]]);
  assert.equal((await people.json()).client_id, "https://talksoon.at/oauth-client-metadata.json");
  for (const [path, method] of [["/oauth/client-metadata.json", "GET"], ["/oauth-client-metadata.json", "HEAD"], ["/oauth/dm-client-metadata.json", "HEAD"]])
    assert.equal((await s.ask(path, { method })).status, 404, `${method} ${path}`);
});

test("with a setting or key missing, or wrong, the site doesn't open", async (t) => {
  for (const name of ["ORIGIN", "SERVICE_DID", "ADMIN_DIDS", "DM_ACCOUNT_DID", "LEDGER_KEY", "DM_CLIENT_KEY", "DM_SESSION_KEY", "EMAILS_PER_DAY"])
    for (const value of [undefined, "", " "]) await assert.rejects(setup(t, { env: { [name]: value } }), /missing|short|read/, `${name} ${value}`);
  await assert.rejects(setup(t, { env: { ADMIN_DIDS: `${ROBIN},robin.example.com` } }), /isn't a DID/);
  await assert.rejects(setup(t, { env: { ORIGIN: "http://talksoon.at" } }));
  await assert.rejects(setup(t, { env: { DM_SESSION_KEY: "short" } }), /32 bytes/);
  await assert.rejects(setup(t, { env: { ADMIN_DIDS: "*" } }), /^Error: ADMIN_DIDS has/);
  for (const EMAILS_PER_DAY of ["0", "-1", "1.5", "2e2", "200 ", "two hundred", "9999999999"])
    await assert.rejects(setup(t, { env: { EMAILS_PER_DAY } }), /EMAILS_PER_DAY has to be a whole number/, EMAILS_PER_DAY);
  // What's wrong with a key is never quoted.
  const key = JSON.parse(ENV.DM_CLIENT_KEY);
  const rsa = { ...key, kty: "made-up-secret" };
  const noPrivate = { ...key, d: undefined };
  for (const bad of ["made-up-secret", '"made-up-secret"', "null", "[]", "{}", ...[rsa, noPrivate, { ...key, kid: undefined }, { ...key, kid: "" }, { ...key, d: "made-up-secret" }, { ...key, d: JSON.parse(OTHER_KEY).d }].map((k) => JSON.stringify(k))])
    await assert.rejects(setup(t, { env: { DM_CLIENT_KEY: bad } }), (error) => {
      assert.equal(error.message, "DM_CLIENT_KEY can't be read.");
      assert.ok(!error.cause && !/made-up-secret/.test(error.stack));
      return true;
    }, bad.slice(0, 20));
});

test("when the ledger doesn't answer: an alarm is always set again, and never in a rush", async (t) => {
  const s = await setup(t);
  s.broken.ledger = true;
  await s.ask("/");
  let rings = 0;
  const end = s.now + 60 * MINUTE;
  while (s.now < end) {
    await s.ring();
    rings++;
    // A visitor can't make it sooner, even after a restart.
    const { alarm } = s;
    await s.start();
    await s.ask("/");
    assert.equal(s.alarm, alarm);
  }
  assert.ok(rings >= 5 && rings <= 60, `${rings}`);
  assert.equal((await s.ask("/api/sign-in")).status, 503);
  assert.deepEqual(await s.health(), [503, "running late"]);
  s.broken.ledger = false;
  await s.ring();
  await s.until(s.now + 11 * MINUTE);
  assert.deepEqual(await s.health(), [200, "OK, but sending is paused"]);
  // What went wrong never reaches the log.
  assert.ok(s.logs.length && s.logs.every((line) => /^(alarm|daily job) failed: \w*$/.test(line)), s.logs[0]);
});

test("an alarm from before a problem doesn't cut the rest short", async (t) => {
  const s = await setup(t);
  const call = await ready(s);
  await addTest(call);
  const due = s.alarm;
  s.now = due - 100;
  s.broken.ledger = true;
  await s.start();
  assert.equal(await s.office.daily(), false);
  assert.equal(s.alarm, s.now + MINUTE);
  // Cloudflare may ring the old one anyway.
  s.broken.ledger = false;
  for (const at of [due, due + 30 * SECOND]) {
    Object.assign(s, { now: at, alarm: null });
    await s.start();
    await s.office.alarm();
    assert.deepEqual([s.internet.tries, s.emails.length, s.alarm], [0, 0, due - 100 + MINUTE]);
  }
  // Nor does another run that goes well.
  assert.equal(await s.office.daily(), true);
  assert.deepEqual([s.internet.tries, s.emails.length], [1, 1]);
  s.alarm = null;
  s.db.run("UPDATE deliveries SET status = 'pending', next_try = 0 WHERE channel = 'dm'"); // As if it were still waiting.
  await s.ask("/");
  assert.equal(s.alarm, due - 100 + MINUTE);
});

test("an office the ledger doesn't know stays closed, slowly, and health says so", async (t) => {
  const s = await setup(t);
  await ready(s);
  s.db = openDatabase(); // The main database was lost, and this one is empty.
  s.alarm = null;
  await s.start();
  assert.equal((await s.ask("/api/sign-in")).status, 503);
  s.db.run("INSERT INTO reminders (did, letter, opens_on, time_zone, send_at) VALUES (?, ?, '2027-01-04', 'UTC', ?)", ROBIN, LETTER, s.now);
  let rings = 0;
  const end = s.now + 6 * 60 * MINUTE;
  while (s.now < end) { await s.ring(); await s.ask("/"); rings++; }
  assert.ok(rings <= 40, `${rings}`);
  assert.deepEqual(await s.health(), [503, "running late"]);
});

test("the daily job puts back an alarm that was lost", async (t) => {
  const s = await setup(t);
  await s.ask("/");
  await s.ring();
  s.alarm = null;
  s.now += MINUTE;
  assert.deepEqual(await s.health(), [503, "running late"]);
  assert.equal(await s.office.daily(), true);
  assert.ok(s.alarm > s.now);
  // One that should have rung already is set again by the next request.
  s.now = s.alarm + MINUTE;
  await s.ask("/");
  assert.equal(s.alarm, s.now);
});

test("the daily job settles a change that was interrupted", async (t) => {
  const s = await setup(t);
  await ready(s);
  s.db.run("UPDATE choices SET noted = 0, saved = 0");
  await s.until(s.now + DAY);
  assert.ok(s.db.all("SELECT noted FROM choices").every(({ noted }) => noted === 1));
});

test("health keeps its answer for a minute, and never says why", async (t) => {
  const s = await setup(t);
  await ready(s);
  s.broken.office = true;
  assert.deepEqual(await s.health(), [503, "running late"]);
  s.broken.office = false;
  s.now += MINUTE - 1;
  assert.deepEqual(await s.health(), [503, "running late"]);
  s.now += 1;
  assert.deepEqual(await s.health(), [200, "OK"]);
  // A reminder that's late, whatever it's waiting for.
  s.db.run("INSERT INTO deliveries (did, letter, channel, status, next_try, due) VALUES (?, ?, 'dm', 'pending', ?, ?)", ROBIN, LETTER, s.now + DAY, s.now - 31 * MINUTE);
  assert.deepEqual((await s.office.health()).reasons, ["A reminder is more than 30 minutes late."]);
  s.db.run("UPDATE deliveries SET status = 'off'");
  assert.deepEqual((await s.office.health()).reasons, []);
  s.ledgerDb.run("UPDATE state SET restoring = 1");
  assert.deepEqual((await s.office.health()).reasons, ["A restore is unfinished."]);
  assert.equal((await s.ask("/health", { method: "POST" })).status, 404);
  assert.equal((await s.ask("/health", { headers: { host: "elsewhere.example" } })).status, 403);
});

test("HEAD on /health gets the same answer with no body", async (t) => {
  const s = await setup(t);
  const both = async () => {
    const [get, head] = [await s.ask("/health"), await s.ask("/health", { method: "HEAD" })];
    assert.deepEqual([head.status, [...head.headers], await head.text()], [get.status, [...get.headers], ""]);
    return get.status;
  };
  assert.equal(await both(), 503);
  await ready(s);
  assert.equal(await both(), 200);
  assert.equal((await s.ask("/health", { method: "HEAD", headers: { host: "elsewhere.example" } })).status, 403);
  // It counts towards the same limit.
  for (let i = 0; i < 600; i++) await s.ask("/health", { method: "HEAD" });
  assert.equal((await s.ask("/health", { method: "HEAD" })).status, 429);
});

test("while the alarm is running, health knows", async (t) => {
  const s = await setup(t);
  await s.ask("/");
  await s.ring();
  await s.start();
  let inside;
  s.asking = (_, name) => { if (name === "state" && !inside) { s.asking = null; inside = s.office.health(); } };
  await s.ring();
  assert.deepEqual((await inside).reasons, []);
});

test("all email together stays within EMAILS_PER_DAY, and DMs carry on", async (t) => {
  const s = await setup(t, { env: { EMAILS_PER_DAY: "2" } });
  const call = await ready(s); // The confirmation is the first.
  await addTest(call);
  await s.until(s.now + 6 * MINUTE);
  assert.deepEqual(await statuses(call), ["dm sent,email sent"]);
  await addTest(call, "3kabcdefghij3");
  await s.until(s.now + 6 * MINUTE);
  assert.match((await statuses(call)).join(), /dm sent,email pending/);
  assert.deepEqual([s.internet.dms.length, s.emails.length], [2, 1]);
  await s.until(s.now + DAY);
  assert.equal(s.emails.length, 2);
});

test("the plain address of a public page goes to it, and nothing typed is copied", async (t) => {
  const s = await setup(t);
  const headers = (answer) => Object.fromEntries([...answer.headers].filter(([name]) => !["content-type", "location"].includes(name)));
  const home = headers(await s.ask("/"));
  for (const page of ["privacy", "about", "letters", "settings", "write", "sign-in"])
    for (const method of ["GET", "HEAD"]) for (const path of [`/${page}`, `/${page}/`, `/${page}?next=https://example.com`, `/${page}/?a=b&c`]) {
      const answer = await s.ask(path, { method });
      assert.deepEqual([answer.status, answer.headers.get("location"), await answer.text()], [302, `/#/${page}`, ""], `${method} ${path}`);
      assert.deepEqual(headers(answer), home, "as safe as any other page");
    }
  for (const path of ["//example.com", "/privacy//example.com", "//privacy", "/privacy//", "/%70rivacy", "/privacy%2f", "/Privacy", "/privacy/more", "/write/5y",
    "/agents", "/confirm", "/letter", "/letter/3kabcdefghij2", "/reminders", "/past", "/add", "/nothing", "/constructor", "/privacy.html"])
    for (const method of ["GET", "HEAD"]) {
      const answer = await s.ask(path, { method });
      assert.deepEqual([answer.status, answer.headers.get("location")], [404, null], `${method} ${path}`);
    }
  for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
    const answer = await s.ask("/privacy", { method, headers: { origin: "https://talksoon.at" } });
    assert.deepEqual([answer.status, answer.headers.get("location")], [404, null], method);
  }
});

test("every answer over https tells the browser to stay on https, for a day", async (t) => {
  const s = await setup(t);
  const is = (answer, status) => {
    assert.equal(answer.status, status);
    assert.equal(answer.headers.get("strict-transport-security"), "max-age=86400");
  };
  const page = await s.ask("/");
  is(page, 200);
  // Nothing else about the answer changes.
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
  assert.match(await page.text(), /Talk Soon/);
  is(await s.ask("/health"), 503);
  is(await s.ask("/nothing"), 404);
  is(await s.ask("/api/settings"), 401);
  is(await s.ask("/unsubscribe/nothing"), 404);
  for (let i = 0; i < 600; i++) await s.ask("/nothing");
  const busy = await s.ask("/nothing");
  is(busy, 429);
  assert.equal(busy.headers.get("retry-after"), "60");

  const front = createFront({ limits: { request: async () => {} }, app: async () => new Response(null, { status: 204 }) });
  is(await front(new Request("https://talksoon.at/")), 204);
  assert.equal((await front(new Request("http://localhost/"))).headers.get("strict-transport-security"), null);
});

test("every request is counted first, and a missing counter only closes what needs one", async (t) => {
  const s = await setup(t);
  const answers = [];
  for (let i = 0; i < 601; i++) answers.push((await s.ask("/nothing")).status);
  assert.deepEqual([answers.slice(0, 600).every((n) => n === 404), answers[600]], [true, 429]);
  assert.equal((await s.ask("/health")).status, 429);
  assert.equal((await s.ask("/", { headers: { "cf-connecting-ip": "192.0.2.2" } })).status, 200);
  const broken = await setup(t, { counters: {} });
  assert.equal((await broken.ask("/")).status, 200);
  assert.equal((await broken.ask("/api/sign-in", { method: "POST" })).status, 503);
});

test("someone signed in is counted by account, but can always turn things off", async (t) => {
  const s = await setup(t);
  const call = await s.signIn();
  // From a new address each time, so only the account counts.
  let n = 0;
  const { ask } = s;
  s.ask = (path, init) => ask(path, { ...init, headers: { ...init?.headers, "cf-connecting-ip": `192.0.2.${++n % 250}` } });
  for (let i = 0; i < 300; i++) assert.equal((await call("GET", "/api/settings")).status, 200);
  const { status, retry } = await call("GET", "/api/settings");
  assert.deepEqual([status, retry], [429, "60"]);
  assert.equal((await call("PUT", "/api/delivery", { on: false })).status, 200);
  assert.equal((await call("PUT", "/api/admin/switch", { name: "sending", on: false })).status, 200);
  assert.equal((await call("DELETE", "/api/reminder", { letter: LETTER })).status, 200);
  assert.equal((await call("DELETE", "/api/session")).status, 200);
});

// The note that an account was deleted is made with the ledger's key.
test("a tab from before an account was deleted can't bring anything back after the key is replaced", async (t) => {
  const s = await setup(t);
  const when = { letter: LETTER, opensOn: "2027-06-30", timeZone: "UTC" };
  const swap = async (key, old) => { Object.assign(s.env, { LEDGER_KEY: key, LEDGER_KEY_OLD: old }); await s.start(); };
  const [first, second] = [ENV.LEDGER_KEY, "another made-up key ".repeat(3)];
  const refused = async (call, why) => assert.equal((await call("PUT", "/api/reminder", when)).body.error, "LetterChanged", why);
  const waiting = async (call) => (await ok(call("GET", "/api/reminders"))).reminders.length;

  const comeBack = async () => { const call = await s.signIn(); await ok(call("PUT", "/api/dm", { on: true })); return call; };

  let call = await ready(s);
  await ok(call("PUT", "/api/reminder", when));
  assert.equal(await waiting(call), 1);
  await ok(call("DELETE", "/api/me"));
  await swap(second, first);
  call = await comeBack();
  await refused(call, "deleted before the key was replaced");
  // Once they've read the letter again, it's fine.
  const { version } = (await call("PUT", "/api/reminder", when)).body;
  await ok(call("PUT", "/api/reminder", { ...when, version }));
  assert.equal(await waiting(call), 1);
  // Deleted again, with the new key. Both notes are there, and the newest counts.
  await ok(call("DELETE", "/api/me"));
  call = await comeBack();
  assert.equal((await call("PUT", "/api/reminder", { ...when, version })).body.error, "LetterChanged", "a number from before the second deletion");
  assert.equal(await waiting(call), 0);
  // The new one doesn't need the old key.
  await swap(second, undefined);
  await refused(await comeBack(), "the old key is gone");
});

test("the old key can't go while the note of a deleted account still needs it", async (t) => {
  const s = await setup(t);
  const when = { letter: LETTER, opensOn: "2027-06-30", timeZone: "UTC" };
  let call = await ready(s);
  await ok(call("PUT", "/api/reminder", when));
  await ok(call("DELETE", "/api/me"));
  const swap = async (old) => { Object.assign(s.env, { LEDGER_KEY: "another made-up key ".repeat(3), LEDGER_KEY_OLD: old }); await s.start(); };
  await swap(ENV.LEDGER_KEY);
  const notes = () => s.db.all("SELECT * FROM choices WHERE kind = 'reread'").length;
  const canGo = () => s.ledger.report().oldKeys[0].canGo;
  const replaced = s.now;
  let days = 0;
  while (!canGo()) {
    assert.ok(++days < 70, "the old key never goes");
    await s.until(replaced + days * 24 * 60 * MINUTE);
    if (canGo()) assert.equal(notes(), 0, `it could go after ${days} days, with the note still here`);
    if (days !== 61) continue;
    // Almost at the end, an old tab is still refused.
    assert.equal(notes(), 1);
    call = await s.signIn();
    await ok(call("PUT", "/api/dm", { on: true }));
    assert.equal((await call("PUT", "/api/reminder", when)).body.error, "LetterChanged");
    assert.deepEqual((await ok(call("GET", "/api/reminders"))).reminders, []);
  }
  assert.equal(days, 63);
});
