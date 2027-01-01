import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JoseKey } from "@atproto/jwk-jose";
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
  INVITED_DIDS: ROBIN, ALLOWED_EMAILS: ADDRESS, EMAILS_PER_DAY: "200", ADMIN_OPEN_ON: "2027-01-04",
};

async function setup(t, { env = {}, counters } = {}) {
  const s = { now: Date.parse("2027-01-04T20:00:00Z"), alarm: null, sets: 0, broken: {}, logs: [], emails: [], db: openDatabase(), env: { ...ENV, ...env } };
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
      return structuredClone(s.ledger[name](...input));
    };
    const office = (s.office = await createOffice({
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
    s.env = { ...s.env, FORCE_OFF, ADMIN_OPEN_ON: undefined };
    await s.start();
    await s.ask("/");
    await s.until(s.now + 60 * MINUTE);
    assert.equal((await call("GET", "/api/admin")).status, 404);
    s.env = { ...s.env, ADMIN_OPEN_ON: "2027-01-04" };
    await s.start();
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

// Sam deletes their account, and the ledger's answer gets lost. Then they change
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

// Someone who only signed in asks to be deleted, and the ledger doesn't get it. It
// can arrive later. `records` counts how often it's asked to save one.
async function notHeard(t, { before = false } = {}) {
  const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes" } });
  // They may have deleted it before, and come back.
  if (before) await ok((await s.signIn(SAM))("DELETE", "/api/me"));
  const sam = await s.signIn(SAM);
  const { ask } = s.ledger;
  s.records = 0;
  s.ledger.ask = (office, name, input) => {
    if (name !== "record") return ask.call(s.ledger, office, name, input);
    s.late = () => ask.call(s.ledger, office, name, input);
    throw new Error("Lost");
  };
  assert.equal((await sam("DELETE", "/api/me")).status, 503);
  s.ledger.ask = ask;
  s.asking = (office, name) => { if (name === "record") s.records++; };
  s.leaving = () => s.db.all("SELECT did FROM leaving").length;
  s.days = async (n) => { for (let i = 0; i < n; i++) { s.now += DAY; await s.office.daily(); } };
  s.mayReturn = async () => { s.env.OPEN_TO_EVERYONE = "no new people"; return (await tries(s, SAM)).status; };
  await s.office.daily();
  assert.deepEqual([s.leaving(), codes(s).length], [1, 1]);
  return s;
}

test("a deletion that reaches the ledger late is still finished, up to a week later", async (t) => {
  for (const days of [1, 6]) {
    const s = await notHeard(t);
    await s.days(days);
    assert.deepEqual([s.leaving(), codes(s).length], [1, 1]);
    // Their session is long over, and everything has started again.
    await s.start();
    s.now += DAY - MINUTE;
    s.late();
    s.now += MINUTE;
    await s.office.daily();
    assert.deepEqual([s.leaving(), codes(s).length], [0, 0], `${days}`);
    assert.equal(await s.mayReturn(), 403);
  }
});

test("a deletion the ledger hasn't heard of after a week didn't happen", async (t) => {
  const s = await notHeard(t);
  await s.days(6);
  await s.start();
  assert.equal(s.leaving(), 1);
  await s.days(1);
  assert.deepEqual([s.leaving(), codes(s).length, s.records], [0, 1, 0]);
  assert.equal(await s.mayReturn(), 200);
});

test("an older deletion the ledger has isn't taken for the one it never got", async (t) => {
  const s = await notHeard(t, { before: true });
  await s.days(6);
  assert.deepEqual([s.leaving(), codes(s).length], [1, 1]);
  await s.days(1);
  assert.deepEqual([s.leaving(), codes(s).length], [0, 1]);
  assert.equal(await s.mayReturn(), 200);
});

test("deleting again within the week works straight away", async (t) => {
  const s = await notHeard(t);
  await s.days(2);
  await ok((await s.signIn(SAM))("DELETE", "/api/me"));
  assert.deepEqual([s.leaving(), codes(s).length], [0, 0]);
  // The first one arrives after all. They've signed in again, and that stays.
  await s.signIn(SAM);
  s.late();
  await s.days(8);
  assert.deepEqual([s.leaving(), codes(s).length], [0, 1]);
});

test("while the ledger can't be asked, we keep looking for a deletion, even after a week", async (t) => {
  for (const arrived of [true, false]) {
    const s = await notHeard(t);
    await s.days(5);
    if (arrived) s.late();
    s.broken.ledger = true;
    const tried = async () => { s.now += DAY; await s.office.daily().catch(() => {}); };
    await tried();
    await tried();
    await s.start();
    await tried();
    assert.deepEqual([s.leaving(), codes(s).length], [1, 1]);
    s.broken.ledger = false;
    await s.days(1);
    assert.deepEqual([s.leaving(), codes(s).length], arrived ? [0, 0] : [0, 1]);
    assert.equal(await s.mayReturn(), arrived ? 403 : 200);
  }
});

test("the last look for a deletion: one that arrives or is asked for just then, or no answer, waits for the next day", async (t) => {
  const last = async (meanwhile) => {
    const s = await notHeard(t);
    await s.days(6);
    s.now += DAY;
    const sam = await s.signIn(SAM);
    let looks = 0;
    let problem;
    s.asking = async (office, name, input) => {
      if (name !== "look" || input[0].kind !== "account" || looks++) return;
      try { await meanwhile(s, sam); } catch (error) { if (error.message !== "Lost") problem = error; throw error; }
    };
    await s.office.daily().catch(() => {});
    assert.ifError(problem);
    assert.equal(looks, 1);
    assert.deepEqual([s.leaving(), codes(s).length], [1, 1]);
    s.broken.ledger = false;
    return s;
  };
  const arrived = await last((s) => { s.late(); });
  await arrived.days(1);
  assert.deepEqual([arrived.leaving(), codes(arrived).length], [0, 0]);

  // An answer that says nothing isn't the same as "it isn't there".
  const empty = await last((s) => {
    const { ask } = s.ledger;
    s.ledger.ask = () => { s.ledger.ask = ask; return {}; };
  });
  await empty.days(1);
  assert.deepEqual([empty.leaving(), codes(empty).length], [0, 1]);

  const failed = await last(() => { throw new Error("Lost"); });
  await failed.days(1);
  assert.deepEqual([failed.leaving(), codes(failed).length], [0, 1]);

  // A newer try has a week of its own.
  const again = await last(async (s, sam) => {
    const { ask } = s.ledger;
    s.ledger.ask = (office, name, input) => { if (name === "record") throw new Error("Lost"); return ask.call(s.ledger, office, name, input); };
    assert.equal((await sam("DELETE", "/api/me")).status, 503);
    s.ledger.ask = ask;
  });
  await again.days(6);
  assert.equal(again.leaving(), 1);
  await again.days(1);
  assert.deepEqual([again.leaving(), codes(again).length], [0, 1]);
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
  await ok(sam("PUT", "/api/dm", { on: true }));
  s.now += MINUTE;
  await s.office.daily();
  assert.equal(s.db.all("SELECT did FROM leaving").length, 0);
  assert.equal(codes(s).length, before + 1);
  assert.ok((await ok(sam("GET", "/api/settings"))).dm);
  assert.ok(s.db.get("SELECT dm FROM people WHERE did = ?", SAM).dm);
});

// Someone asks to be deleted, and the ledger has it, but we never hear. What they
// do next may not be heard either. `lose(kind)` is for the next change of that kind,
// and `never(kind)` is for one that doesn't get there at all.
async function unheard(t, { letters = false } = {}) {
  const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes" } });
  await ready(s);
  const others = codes(s).length;
  const sam = (s.sam = await s.signIn(SAM));
  if (letters) {
    await ok(sam("PUT", "/api/dm", { on: true }));
    await ok(sam("PUT", "/api/reminder", { letter: LETTER, opensOn: "2027-03-01", timeZone: "UTC" }));
  }
  const fail = (kind, arrives) => {
    const { ledger } = s;
    const { ask } = ledger;
    ledger.ask = (office, name, input) => {
      if (name !== "record" || input[0].kind !== kind) return ask.call(ledger, office, name, input);
      ledger.ask = ask;
      if (arrives) ask.call(ledger, office, name, input);
      throw new Error("Lost");
    };
  };
  s.lose = (kind) => fail(kind, true);
  s.never = (kind) => fail(kind, false);
  // Waits before the next change of that kind gets to the ledger.
  s.hold = (kind) => {
    const held = {};
    held.started = new Promise((started) => {
      s.asking = (office, name, input) => {
        if (name !== "record" || input[0].kind !== kind) return;
        s.asking = undefined;
        return new Promise((done) => { held.go = done; started(); });
      };
    });
    return held;
  };
  s.days = async (n = 1) => { for (let i = 0; i < n; i++) { s.now += DAY; await s.office.daily(); } };
  s.rows = () => ["people", "choices", "reminders", "deliveries", "sessions", "leaving"]
    .flatMap((table) => s.db.all(`SELECT * FROM ${table} WHERE did = ?`, SAM).map(() => table));
  s.joined = () => codes(s).length - others;
  s.person = () => s.db.get("SELECT dm, delivery, email FROM people WHERE did = ?", SAM);
  // Everything is gone, and stays gone. Then they come back, and it all works.
  s.isGone = async (what) => {
    for (let i = 0; i < 2; i++) {
      assert.deepEqual([s.rows(), s.joined(), s.ledger.report().unconfirmed], [[], 0, 0], what);
      await s.start();
      await s.days();
    }
    s.env.OPEN_TO_EVERYONE = "no new people";
    assert.equal((await tries(s, SAM)).status, 403, what);
    s.env.OPEN_TO_EVERYONE = "yes";
    const back = await s.signIn(SAM);
    await ok(back("PUT", "/api/dm", { on: true }));
    const day = new Date(s.now + 2 * DAY).toISOString().slice(0, 10);
    // As the page does it: after a deletion, it reads the letter and asks again.
    const letter = { letter: "3kabcdefghij3", opensOn: day, timeZone: "UTC" };
    const { status, body } = await back("PUT", "/api/reminder", letter);
    if (status !== 200) await ok(back("PUT", "/api/reminder", { ...letter, version: body.version }));
    const before = s.internet.dms.length;
    await s.until(s.now + 4 * DAY);
    assert.equal(s.internet.dms.length, before + 1, `${what}: a reminder after coming back`);
  };
  s.lose("account");
  assert.equal((await sam("DELETE", "/api/me")).status, 503);
  return s;
}
const OFF = { dm: ["PUT", "/api/dm", { on: false }], delivery: ["PUT", "/api/delivery", { on: false }] };

test("someone who turns something off after a deletion we didn't hear about is still deleted", async (t) => {
  for (const letters of [false, true])
    for (const kind of ["dm", "delivery"])
      for (const lost of [false, true])
        for (const again of [false, true]) {
          const s = await unheard(t, { letters });
          if (lost) s.lose(kind);
          assert.equal((await s.sam(...OFF[kind])).status, lost ? 503 : 200);
          if (again) { await s.start(); await s.signIn(SAM); }
          s.now += MINUTE;
          await s.office.daily();
          await s.isGone(JSON.stringify({ letters, kind, lost, again }));
        }
});

test("removing an address, or turning off or deleting a reminder, doesn't undo a deletion either", async (t) => {
  const when = { letter: LETTER, opensOn: "2027-03-01", timeZone: "UTC" };
  const other = { ...when, letter: "3kabcdefghij4" };
  for (const [kind, ...request] of [
    ["address", "DELETE", "/api/email"], ["reminder", "DELETE", "/api/reminder", { letter: LETTER }], ["reminder", "PUT", "/api/reminder/on", { ...when, on: false }],
    ["reminder", "PUT", "/api/reminder/on", { ...other, on: false }], ["reminder", "DELETE", "/api/reminder", { letter: other.letter }]])
    for (const lost of [false, true]) {
      const s = await unheard(t, { letters: true });
      if (lost) s.lose(kind);
      assert.equal((await s.sam(...request)).status, lost ? 503 : 200);
      await s.days();
      // The ledger can have an "off" for a letter we never knew. The second deletion covers it.
      await s.isGone(JSON.stringify([...request, lost]));
    }
});

test("something turned on or added after a deletion keeps the account, and everything that's off stays off", async (t) => {
  const day = "2027-01-20";
  for (const lost of [false, true])
    // The daily job can hear about them in either order, a day apart.
    for (const hidden of [null, "account", "delivery"]) {
      const s = await unheard(t);
      await ok(s.sam("PUT", "/api/dm", { on: true }));
      await ok(s.sam("PUT", "/api/reminder", { letter: LETTER, opensOn: day, timeZone: "UTC" }));
      if (lost) s.lose("delivery");
      assert.equal((await s.sam(...OFF.delivery)).status, lost ? 503 : 200);
      if (hidden) {
        const { ledger } = s;
        const { ask } = ledger;
        ledger.ask = async (office, name, input) => {
          const all = await ask.call(ledger, office, name, input);
          if (name !== "lookAll") return all;
          return { ...all, answer: (await all.answer).map((entry, n) => (input[0][n].did === SAM && input[0][n].kind === hidden ? null : entry)) };
        };
        s.now += MINUTE;
        await s.office.daily();
        ledger.ask = ask;
      }
      await s.start();
      await s.days(2);
      const what = JSON.stringify({ lost, hidden });
      assert.deepEqual({ ...s.person() }, { dm: 1, delivery: 0, email: null }, what);
      assert.deepEqual([s.joined(), s.rows().includes("leaving"), s.ledger.report().unconfirmed], [1, false, 0], what);
      const before = s.internet.dms.length;
      await s.until(Date.parse(`${day}T00:00:00Z`) + 3 * DAY);
      assert.equal(s.internet.dms.length, before, what);
    }
  // Off, and then on again.
  for (const kind of ["dm", "delivery"]) {
    const s = await unheard(t);
    await ok(s.sam(...OFF[kind]));
    await ok(s.sam("PUT", OFF[kind][1], { on: true }));
    await s.days(2);
    assert.deepEqual([s.person()[kind], s.joined(), s.rows().includes("leaving")], [1, 1, false]);
  }
});

test("a deletion that never got to the ledger still didn't happen if something was turned off after it", async (t) => {
  const s = await notHeard(t);
  await ok((await s.signIn(SAM))(...OFF.delivery));
  await s.days(8);
  assert.deepEqual([s.leaving(), codes(s).length, s.db.get("SELECT delivery FROM people").delivery], [0, 1, 0]);
});

test("the second deletion: something turned off while it's being saved goes the next day", async (t) => {
  for (const kind of ["dm", "delivery"])
    for (const lost of [false, true]) {
      const s = await unheard(t);
      await ok(s.sam(...OFF.dm));
      const held = s.hold("account");
      s.now += MINUTE;
      const daily = s.office.daily();
      await held.started;
      const back = await s.signIn(SAM);
      if (lost) s.lose(kind);
      assert.equal((await back(...OFF[kind])).status, lost ? 503 : 200);
      held.go();
      await daily;
      await s.days(2);
      await s.isGone(JSON.stringify({ kind, lost }));
    }
});

test("the second deletion is tried again until it's done, unless they've turned something on", async (t) => {
  const begin = async (fail) => {
    const s = await unheard(t);
    await ok(s.sam(...OFF.delivery));
    s[fail]("account");
    s.now += MINUTE;
    await s.office.daily().catch(() => {});
    assert.deepEqual(s.db.all("SELECT step FROM leaving").map(({ step }) => step), ["finishing"]);
    s.version = () => ({ ...s.db.get("SELECT restore, count FROM leaving") });
    await s.start();
    return s;
  };
  for (const fail of ["lose", "never"]) {
    const s = await begin(fail);
    await s.days();
    await s.isGone(fail);

    const off = await begin(fail);
    await ok((await off.signIn(SAM))(...OFF.dm));
    await off.days(3);
    await off.isGone(`${fail}, then off`);

    const on = await begin(fail);
    await ok((await on.signIn(SAM))("PUT", "/api/dm", { on: true }));
    await on.days(2);
    assert.deepEqual([on.person().dm, on.joined(), on.rows().includes("leaving")], [1, 1, false], fail);

    // The same one again, except after a restore.
    const same = await begin(fail);
    const asked = [];
    same.asking = (office, name, input) => { if (name === "record") asked.push(input[0].version); };
    const { restore, count } = same.version();
    await same.days();
    assert.deepEqual(asked, [[restore, count]]);

    const restored = await begin(fail);
    restored.ledgerDb.run("UPDATE state SET restore = 2");
    restored.db.run("UPDATE office SET restore = 2");
    await restored.start();
    await restored.days(2);
    assert.deepEqual([restored.rows(), restored.joined()], [[], 0], `${fail}, then a restore`);
  }
  // The week we look for a first deletion doesn't end this one.
  const s = await begin("never");
  s.broken.ledger = true;
  for (let i = 0; i < 9; i++) { s.now += DAY; await s.office.daily().catch(() => {}); }
  assert.deepEqual(s.db.all("SELECT step FROM leaving").map(({ step }) => step), ["finishing"]);
  s.broken.ledger = false;
  await s.start();
  await s.days();
  await s.isGone("after nine days");
});

test("they ask to be deleted again while the second deletion is being saved", async (t) => {
  for (const fail of [null, "lose", "never"]) {
    const s = await unheard(t);
    await ok(s.sam(...OFF.dm));
    const held = s.hold("account");
    s.now += MINUTE;
    const daily = s.office.daily();
    await held.started;
    const back = await s.signIn(SAM);
    if (fail) s[fail]("account");
    assert.equal((await back("DELETE", "/api/me")).status, fail ? 503 : 200);
    held.go();
    await daily;
    if (fail) assert.ok(s.rows().includes("leaving"), "the newer one isn't done yet");
    await s.days(2);
    await s.isGone(`${fail}`);
  }
});

test("DMs turned on just before the second deletion stay on, even if the answer is lost", async (t) => {
  for (const fail of ["lose", "never"])
    for (const at of [1, 2]) {
      const s = await unheard(t);
      await ok(s.sam(...OFF.delivery));
      let looks = 0;
      let problem;
      s.now += MINUTE;
      s.asking = async (office, name) => {
        if (name !== "lookAll" || ++looks !== at) return;
        try {
          const back = await s.signIn(SAM);
          s[fail]("dm");
          assert.equal((await back("PUT", "/api/dm", { on: true })).status, 503);
        } catch (error) { problem = error; }
      };
      await s.office.daily();
      assert.ifError(problem);
      assert.ok(looks >= at);
      // If the ledger never got it, it's turned off, as they were told.
      assert.equal(s.person().dm, 1);
      await s.days(2);
      if (fail === "lose") assert.deepEqual([s.person().dm, s.person().delivery, s.joined(), s.rows().includes("leaving")], [1, 0, 1, false]);
      else await s.isGone(`${at}`);
    }
});

test("while an address is about to be refused, the second deletion waits", async (t) => {
  const s = await refusedAddress(t, "switches", { early: true });
  await ok(s.sam(...OFF.dm));
  await s.office.daily();
  assert.equal(s.db.all("SELECT 1 FROM leaving").length, 1);
  await s.finish();
  await s.office.daily();
  for (const table of ["people", "choices", "sessions", "leaving"]) assert.deepEqual(s.db.all(`SELECT * FROM ${table} WHERE did = ?`, SAM), [], table);
  assert.equal(s.joined(), 0);
});

test("an address that was refused doesn't finish a deletion that never happened", async (t) => {
  const s = await setup(t, { env: { OPEN_TO_EVERYONE: "yes" } });
  await ready(s);
  const before = codes(s).length;
  const sam = await s.signIn(SAM);
  let go;
  const waiting = new Promise((started) => {
    s.asking = (office, name, input) => {
      if (name !== "record") return;
      if (input[0].kind === "account") throw new Error("No answer");
      if (input[0].kind === "address") return new Promise((done) => { go = done; started(); });
    };
  });
  const asked = sam("PUT", "/api/email", { email: "sam@example.com" });
  await waiting;
  assert.equal((await sam("DELETE", "/api/me")).status, 503);
  s.asking = undefined;
  go();
  assert.equal((await asked).status, 409);
  for (let i = 0; i < 8; i++) { s.now += DAY; await s.office.daily(); }
  assert.deepEqual([s.db.all("SELECT 1 FROM leaving").length, codes(s).length], [0, before + 1]);
});

test("the second deletion waits if the ledger has something newer, or they've just asked to be deleted again", async (t) => {
  // Something that's on, and that only the ledger has.
  const s = await unheard(t);
  await ok(s.sam(...OFF.delivery));
  let looks = 0;
  const version = [];
  s.asking = (office, name) => {
    if (name !== "lookAll" || ++looks !== 2) return;
    const { restore, count } = s.db.get("UPDATE office SET count = count + 1 RETURNING restore, count");
    version.push(restore, count);
    assert.equal(s.ledger.record({ did: SAM, kind: "dm", value: "on", version }).saved, true);
  };
  s.now += MINUTE;
  await s.office.daily();
  assert.equal(version.length, 2);
  await s.days();
  assert.deepEqual([s.person().dm, s.person().delivery, s.rows().includes("leaving")], [1, 0, false]);

  const again = await unheard(t);
  await ok(again.sam(...OFF.dm));
  const back = [];
  const deletions = [];
  looks = 0;
  again.asking = async (office, name, input) => {
    if (name === "record" && input[0].kind === "account") deletions.push(input[0].version);
    if (name !== "lookAll" || ++looks !== 2) return;
    const sam = await again.signIn(SAM);
    again.never("account");
    back.push((await sam("DELETE", "/api/me")).status);
  };
  again.now += MINUTE;
  await again.office.daily();
  const row = again.db.get("SELECT restore, count FROM leaving");
  assert.deepEqual([back, deletions], [[503], [[row.restore, row.count]]], "only the one they asked for was sent");
  await again.days(2);
  await again.isGone("asked again");
});

test("turning something off and deleting the account at the same time leaves nothing", async (t) => {
  // While a deletion is being saved, anything else is refused.
  const s = await unheard(t);
  const held = s.hold("account");
  const deletion = s.sam("DELETE", "/api/me");
  await held.started;
  assert.equal((await s.sam(...OFF.dm)).status, 409);
  held.go();
  await ok(deletion);
  await s.days();
  await s.isGone("off after the deletion");

  const first = await unheard(t);
  const off = first.hold("dm");
  const turningOff = first.sam(...OFF.dm);
  await off.started;
  await ok(first.sam("DELETE", "/api/me"));
  off.go();
  await turningOff;
  await first.days();
  await first.isGone("off before the deletion");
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
    assert.equal(codes(s).length, 1);
    if (back) await ok(sam("PUT", "/api/delivery", { on: true }));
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
  const s = await setup(t);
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
  s.env.ADMIN_OPEN_ON = "2027-01-05";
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

test("Admin is only open on its day, and the rest doesn't depend on it", async (t) => {
  for (const ADMIN_OPEN_ON of [undefined, "", "2027-01-05", "yes", "2027-1-4"]) {
    const s = await setup(t, { env: { ADMIN_OPEN_ON } });
    const call = await s.signIn();
    for (const [method, path, input] of [["GET", "/api/admin"], ["PUT", "/api/admin/switch", { name: "sending", on: true }], ["POST", "/api/admin/dm-account/connect", {}], ["POST", "/api/admin/dm-account/finish", {}]])
      assert.equal((await call(method, path, input)).status, 404, `${ADMIN_OPEN_ON} ${path}`);
    assert.equal((await s.ask("/admin")).status, 404);
    await s.until(s.now + MINUTE);
    assert.deepEqual(await s.health(), [200, "OK, but sending is paused"]);
    assert.equal((await call("GET", "/api/settings")).status, 200);
  }
  // It closes by itself at midnight, Pacific time.
  const s = await setup(t);
  const call = await s.signIn();
  s.now = Date.parse("2027-01-05T07:59:59Z");
  assert.equal((await call("GET", "/api/admin")).status, 200);
  s.now += SECOND;
  assert.equal((await call("GET", "/api/admin")).status, 404);
});

test("the page our account's host reads is public, and has no private keys", async (t) => {
  const s = await setup(t, { env: { ADMIN_OPEN_ON: undefined } });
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
  for (const name of ["ORIGIN", "SERVICE_DID", "INVITED_DIDS", "ADMIN_DIDS", "DM_ACCOUNT_DID", "LEDGER_KEY", "DM_CLIENT_KEY", "DM_SESSION_KEY", "EMAILS_PER_DAY"])
    for (const value of [undefined, "", " "]) await assert.rejects(setup(t, { env: { [name]: value } }), /missing|short|read/, `${name} ${value}`);
  await assert.rejects(setup(t, { env: { INVITED_DIDS: `${ROBIN},robin.example.com` } }), /isn't a DID/);
  await assert.rejects(setup(t, { env: { ORIGIN: "http://talksoon.at" } }));
  await assert.rejects(setup(t, { env: { DM_SESSION_KEY: "short" } }), /32 bytes/);
  await assert.rejects(setup(t, { env: { INVITED_DIDS: "*" } }), /^Error: INVITED_DIDS has/);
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
