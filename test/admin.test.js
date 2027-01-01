import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { onlyPlain } from "../src/addresses.js";
import { isAdminDay } from "../src/admin-day.js";
import { createApp } from "../src/handler.js";
import { createLimits, memoryCounters } from "../src/limits.js";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { ADMIN, PEOPLE } from "../src/people.js";
import { createPretendSignIn } from "../src/pretend.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";

const ROBIN = PEOPLE[0].did;
const [LETTER, OTHER] = ["3kabcdefghij2", "3kabcdefghij3"];
const NOON = Date.parse("2027-01-31T20:00:00Z");
const DAY = "2027-01-31";

// The app as it is online: closed unless today is the day in `s.openOn`.
async function setup(t, { senders, admins = new Set([ADMIN]), ...options } = {}) {
  const s = { now: NOON, openOn: DAY, forceOff: undefined, db: openDatabase(), admins };
  const now = () => s.now;
  const { ledger } = openLocalLedger({ now });
  s.reminders = createReminders({ startOn: true, db: s.db, ledger, now, appUrl: "https://talksoon.at", canReach: () => true, keyed: (label, value) => `${label} ${value}`,
    senders: senders ?? createFakeSenders({ people: PEOPLE, now }), forceOff: () => s.forceOff });
  await s.reminders.ready();
  const answer = createApp({
    reminders: s.reminders, signIn: createPretendSignIn(PEOPLE), admins, clock: { now }, hostUrl: "https://host.example",
    read: (file) => readFile(new URL(`../${file}`, import.meta.url)), log: () => {},
    allows: onlyPlain, adminOpen: () => isAdminDay(s.openOn, now()), ...options });
  s.send = async (method, path, { did = ADMIN, input = {}, host = "talksoon.at", origin, body = method === "GET" ? undefined : JSON.stringify(input) } = {}) => {
    const headers = { host, ...(did && { authorization: `Pretend ${did}` }), ...(origin && { origin }) };
    const res = await answer(new Request(`https://${host}${path}`, { method, headers, body, duplex: "half" }), [host]);
    const text = await res.text();
    let value = text;
    try {
      value = JSON.parse(text);
    } catch {}
    return { status: res.status, headers: [...res.headers], body: value };
  };
  return s;
}
const NOWHERE = { error: "NotFound", message: "Not found." };
const ROUTES = [["GET", "/api/admin"], ["PUT", "/api/admin/switch"], ["POST", "/api/admin/test"], ["DELETE", "/api/admin/test"]];

test("Admin's day is one exact date, in Pacific time", () => {
  assert.equal(isAdminDay(DAY, NOON), true);
  for (const bad of [undefined, null, "", " ", "yes", "*", "today", "2027-01-30", "2027-02-01", "2027-02-31", "2027-1-31", "01/31/2027", "20270131",
    ` ${DAY}`, `${DAY} `, `${DAY}\n`, `${DAY},2027-02-01`, `2027-01-30,${DAY}`, `${DAY}T00:00:00Z`, `"${DAY}"`, [DAY], [DAY, DAY], { toString: () => DAY }, 20270131, NOON, true, new Date(NOON)])
    assert.equal(isAdminDay(bad, NOON), false, JSON.stringify(bad));
  for (const [day, from, to] of [
    ["2027-01-31", "2027-01-31T08:00:00Z", "2027-02-01T08:00:00Z"],
    ["2027-07-04", "2027-07-04T07:00:00Z", "2027-07-05T07:00:00Z"],
    // The clocks change on these two, so they're 23 and 25 hours long.
    ["2027-03-14", "2027-03-14T08:00:00Z", "2027-03-15T07:00:00Z"],
    ["2027-11-07", "2027-11-07T07:00:00Z", "2027-11-08T08:00:00Z"],
    ["2027-12-31", "2027-12-31T08:00:00Z", "2028-01-01T08:00:00Z"],
  ]) {
    const [start, end] = [Date.parse(from), Date.parse(to)];
    assert.deepEqual([start - 1, start, end - 1, end].map((at) => isAdminDay(day, at)), [false, true, true, false], day);
  }
});

test("on any other day, Admin looks like an address that doesn't exist", async (t) => {
  const s = await setup(t);
  const nowhere = await s.send("GET", "/api/nothing");
  assert.deepEqual([nowhere.status, nowhere.body], [404, NOWHERE]);
  for (const openOn of [undefined, "", "2027-01-30", `${DAY},2027-02-01`]) {
    s.openOn = openOn;
    for (const [method, path] of [["GET", "/admin"], ...ROUTES]) assert.deepEqual(await s.send(method, path), nowhere, `${method} ${path} ${openOn}`);
    assert.equal((await s.send("GET", "/api/settings")).body.admin, undefined);
    // Nothing else depends on it.
    for (const path of ["/", "/app.js", "/api/reminders"]) assert.equal((await s.send("GET", path)).status, 200, path);
  }
  s.openOn = DAY;
  assert.match((await s.send("GET", "/admin")).body, /<title>Talk Soon/);
  assert.equal((await s.send("GET", "/api/admin")).status, 200);
  assert.equal((await s.send("GET", "/api/settings")).body.admin, true);
});

test("the day never stands in for the sign-in, the list or our own page", async (t) => {
  const s = await setup(t);
  for (const [method, path] of ROUTES) {
    for (const did of [null, ROBIN, "did:example:nobody"]) assert.deepEqual((await s.send(method, path, { did })).body, NOWHERE, `${method} ${path} ${did}`);
    assert.equal((await s.send(method, path, { origin: "https://example.com" })).status, 403);
  }
  s.admins.clear();
  for (const [method, path] of ROUTES) assert.equal((await s.send(method, path)).status, 404);
});

test("if nothing says Admin is open, it's closed", async (t) => {
  for (const adminOpen of [undefined, () => undefined, () => "yes", () => 1]) {
    const s = await setup(t, { adminOpen });
    for (const [method, path] of [["GET", "/admin"], ...ROUTES]) assert.equal((await s.send(method, path)).status, 404, path);
  }
});

// A request whose body arrives in two parts, with something happening between.
const slowly = (input, meanwhile) => {
  const text = JSON.stringify(input);
  return ReadableStream.from((async function* () {
    yield new TextEncoder().encode(text.slice(0, 3));
    meanwhile();
    yield new TextEncoder().encode(text.slice(3));
  })());
};

test("a request that arrives before midnight and finishes after does nothing", async (t) => {
  const s = await setup(t);
  await s.reminders.setDm(ADMIN, true);
  await s.send("POST", "/api/admin/test", { input: { letter: LETTER, timeZone: "UTC" } });
  const before = Date.parse("2027-02-01T07:59:59Z");
  for (const [method, path, input] of [
    ["PUT", "/api/admin/switch", { name: "sending", on: false }],
    ["POST", "/api/admin/test", { letter: OTHER, timeZone: "UTC" }],
    ["DELETE", "/api/admin/test", { letter: LETTER }],
  ])
    for (const meanwhile of [() => { s.now += 1000; }, () => { s.openOn = undefined; }, () => { s.admins.clear(); }]) {
      Object.assign(s, { now: before, openOn: DAY });
      s.admins.add(ADMIN);
      assert.deepEqual((await s.send(method, path, { body: slowly(input, meanwhile) })).body, NOWHERE, `${method} ${path}`);
    }
  assert.deepEqual(s.reminders.tests(ADMIN).map((r) => r.letter), [LETTER]);
  assert.equal((await s.reminders.switches()).sending.on, true);
});

test("removing a test letter only ever removes this admin's own test letter", async (t) => {
  const s = await setup(t, { admins: new Set([ADMIN, ROBIN]) });
  for (const did of [ADMIN, ROBIN]) await s.reminders.setDm(did, true);
  const mine = "3kabcdefghij4";
  await s.reminders.set(ADMIN, LETTER, { opensOn: "2027-06-01", timeZone: "UTC" });
  await s.reminders.addTest(ROBIN, OTHER, "UTC");
  await s.reminders.addTest(ADMIN, mine, "UTC");
  const everything = () => ["reminders", "deliveries", "choices"].map((table) => s.db.all(`SELECT * FROM ${table}`));
  const before = everything();
  assert.equal(before[0].length, 3);
  // An ordinary reminder, someone else's test letter, one we don't know, and nonsense.
  for (const letter of [LETTER, OTHER, "3kabcdefghij5", undefined, null, "", "%", [mine], { letter: mine }]) {
    const { status, body } = await s.send("DELETE", "/api/admin/test", { input: { letter } });
    assert.deepEqual([status, body], [404, NOWHERE], JSON.stringify(letter));
    assert.deepEqual(everything(), before);
  }
  assert.equal((await s.send("DELETE", "/api/admin/test", { input: { letter: mine } })).status, 200);
  assert.deepEqual(s.reminders.tests(ADMIN), []);
  assert.deepEqual(everything()[0].map((r) => r.letter).sort(), [LETTER, OTHER]);
  assert.equal((await s.send("DELETE", "/api/admin/test", { input: { letter: mine } })).status, 404);
});

test("an admin can pause and start sending, and sees what's really on", async (t) => {
  const s = await setup(t);
  const all = async () => (await s.send("GET", "/api/admin")).body.switches;
  const set = async (name, on) => (await s.send("PUT", "/api/admin/switch", { input: { name, on, number: s.reminders.switchNumber(name) } }));
  // There's no switch for agents here, because nothing uses it yet.
  assert.deepEqual(Object.keys(await all()), ["sending", "dms"]);
  for (const name of ["sending", "dms"])
    for (const on of [false, true]) {
      assert.deepEqual((await set(name, on)).body, { on, saved: true });
      assert.deepEqual([(await all())[name].on, (await s.reminders.switches())[name].on], [on, on]);
      assert.equal((await all())[name].number, s.reminders.switchNumber(name));
    }
  for (const input of [{}, { name: "agents", on: true }, { name: "toString", on: true }, { name: "sending" }, { name: "sending", on: "yes" }, { name: "sending", on: 1 }])
    assert.equal((await s.send("PUT", "/api/admin/switch", { input })).status, 400, JSON.stringify(input));
  // FORCE_OFF wins, whether Admin is open or not.
  s.forceOff = "";
  assert.equal((await set("sending", true)).body.on, false);
  assert.deepEqual([(await all()).sending.on, (await all()).sending.forced], [false, true]);
  s.openOn = undefined;
  assert.deepEqual([(await set("sending", true)).status, s.reminders.isOn("email"), s.reminders.isOn("dm")], [404, false, false]);
});

test("turning a switch on can't undo a newer pause, whatever it was waiting for", async (t) => {
  const PATH = "/api/admin/switch";
  for (const waitsFor of ["body", "count", "proof"])
    for (const [name, other, wasOn, closes] of [["sending", "dms", true], ["dms", "sending", true], ["sending", "dms", false], ["dms", "sending", false], ["sending", "dms", true, true]]) {
      const where = `${name}, ${waitsFor}, was on: ${wasOn}, Admin closes: ${!!closes}`;
      const [started, finish] = [Promise.withResolvers(), Promise.withResolvers()];
      let first = true; // Only the first one waits.
      const hold = async (step) => {
        if (step !== waitsFor || !first) return;
        first = false;
        started.resolve();
        await finish.promise;
      };
      const counters = memoryCounters();
      const { limit } = counters.ACCOUNT_REQUESTS;
      counters.ACCOUNT_REQUESTS.limit = async (key) => (await hold("count"), limit(key));
      const s = await setup(t, {
        limits: createLimits({ counters }),
        signIn: { ...createPretendSignIn(PEOPLE), prove: () => hold("proof") },
      });
      const seen = async (name) => (await s.reminders.switches())[name];
      const turn = async (name, on) => s.send("PUT", PATH, { input: { name, on, ...(on && { number: (await seen(name)).number }) } });
      if (!wasOn) await s.reminders.setSwitch(name, false);
      const { number } = await seen(name);
      // Its body arrives when we say.
      const body = new ReadableStream({
        async pull(controller) {
          await hold("body");
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ name, on: true, number })));
          controller.close();
        },
      }, { highWaterMark: 0 });
      const older = s.send("PUT", PATH, { body });
      await started.promise;
      assert.deepEqual((await turn(name, false)).body, { on: false, saved: true }, where);
      if (closes) s.openOn = undefined;
      finish.resolve();
      // Once Admin is closed, it still looks like an address that doesn't exist.
      assert.equal((await older).status, closes ? 404 : 409, where);
      s.openOn = DAY;
      assert.equal((await seen(name)).on, false, where);
      assert.equal((await seen(other)).on, true, where);
      // A new one works.
      assert.deepEqual((await turn(name, true)).body, { on: true, saved: true }, where);
    }
});

test("turning a switch on needs the number that's there now, and turning it off needs none", async (t) => {
  const s = await setup(t);
  const PATH = "/api/admin/switch";
  for (const name of ["sending", "dms"]) {
    const turn = (on, number) => s.send("PUT", PATH, { input: { name, on, number } });
    const isOn = async () => (await s.reminders.switches())[name].on;
    // A page that was open before two pauses.
    const old = (await s.send("GET", "/api/admin")).body.switches[name].number;
    for (let i = 0; i < 2; i++) assert.deepEqual((await turn(false)).body, { on: false, saved: true });
    const { number } = (await s.send("GET", "/api/admin")).body.switches[name];
    assert.ok(number > old);
    for (const wrong of [undefined, null, old, number - 1, number + 1, String(number), [number], true]) {
      assert.equal((await turn(true, wrong)).status, 409, JSON.stringify(wrong));
      assert.equal(await isOn(), false);
    }
    assert.equal(s.reminders.switchNumber(name), number); // A refusal changes nothing.
    assert.deepEqual((await turn(true, number)).body, { on: true, saved: true });
    // FORCE_OFF is a pause too, so this one is old once it's taken away.
    const before = s.reminders.switchNumber(name);
    s.forceOff = name;
    assert.equal(await isOn(), false);
    s.forceOff = undefined;
    assert.equal((await turn(true, before)).status, 409);
    assert.deepEqual((await turn(true, s.reminders.switchNumber(name))).body, { on: true, saved: true });
  }
});

test("pausing one switch doesn't stop the other being turned on", async (t) => {
  for (const [name, other] of [["sending", "dms"], ["dms", "sending"]]) {
    const [started, finish] = [Promise.withResolvers(), Promise.withResolvers()];
    const s = await setup(t, { limits: { async account(did, method, path, { on }) {
      if (!on) return;
      started.resolve();
      await finish.promise;
    } } });
    const turn = (name, on) => s.send("PUT", "/api/admin/switch", { input: { name, on, ...(on && { number: s.reminders.switchNumber(name) }) } });
    await turn(name, false);
    const older = turn(name, true);
    await started.promise;
    await turn(other, false);
    finish.resolve();
    assert.deepEqual((await older).body, { on: true, saved: true }, name);
    assert.equal((await s.reminders.switches())[other].on, false, name);
  }
});

test("a site without DMs has no switch for them", async (t) => {
  const s = await setup(t, { senders: {} });
  assert.deepEqual(Object.keys((await s.send("GET", "/api/admin")).body.switches), ["sending"]);
  assert.equal((await s.send("PUT", "/api/admin/switch", { input: { name: "dms", on: false } })).status, 400);
});

test("Admin never shows an address, a person or anyone else's letter", async (t) => {
  const s = await setup(t);
  for (const did of [ADMIN, ROBIN]) await s.reminders.setDm(did, true);
  await s.reminders.setEmail(ROBIN, "robin@example.com");
  await s.reminders.set(ROBIN, LETTER, { opensOn: "2027-06-01", timeZone: "UTC" });
  await s.send("POST", "/api/admin/test", { input: { letter: OTHER, timeZone: "UTC" } });
  const text = JSON.stringify((await s.send("GET", "/api/admin")).body);
  assert.ok(text.includes(OTHER));
  for (const secret of [LETTER, "robin@", "did:"]) assert.ok(!text.includes(secret), secret);
});

test("no other way of writing Admin's address reaches it", async (t) => {
  const s = await setup(t);
  const spellings = [
    "/Admin", "/ADMIN", "/%61dmin", "/%2561dmin", "/admin%2f", "/admin/", "/admin//", "//admin", "///admin", "/admin;x", "/admin%00", "/admin%20",
    "/admin.", "/admin.html", "/x%2f..%2fadmin", "/\uff41dmin", "/adm\u0131n",
    "/api//admin", "//api/admin", "/API/admin", "/api/Admin", "/api%2fadmin", "/api/%61dmin", "/api/admin/", "/api/admin//test", "/api;x/admin", "/api/x%2f..%2fadmin",
  ];
  for (const path of spellings) assert.equal(onlyPlain(new Request(`https://talksoon.at${path}`)), ["/admin.", "/admin.html"].includes(path), path);
  for (const path of spellings) assert.deepEqual((await s.send("GET", path)).body, NOWHERE, path);
  // These are Admin's address by the time anything reads them, so its day counts.
  s.openOn = undefined;
  for (const path of ["/x/../admin", "/./admin", "/%2e/admin", "/x/%2e%2e/admin", "/x\\..\\admin", "\\admin", "/ad\tmin", "/admin?x", "/admin?/../", "/admin#x",
    "/x/../api/admin", "/api/x/%2E%2E/admin", "/api/./admin?a=/b"])
    assert.deepEqual((await s.send("GET", path)).body, NOWHERE, path);
});

test("every address we answer is written the plain way", () => {
  const source = ["handler", "real-sign-in", "pretend", "agent-guide", "unsubscribe"].map((n) => readFileSync(new URL(`../src/${n}.js`, import.meta.url), "utf8")).join("\n");
  const found = [...source.matchAll(/["`](?:(?:GET|POST|PUT|DELETE) |)(\/[\w./-]+)["`]/g)].map(([, path]) => path);
  assert.ok(found.length > 30 && found.includes("/admin") && found.includes("/api/admin/test"));
  for (const path of found) assert.ok(onlyPlain(new Request(`https://talksoon.at${path}`)), path);
});

test("if nothing says what to answer, only this computer gets an answer", async (t) => {
  const s = await setup(t, { allows: undefined });
  for (const host of ["talksoon.at", "localhost.talksoon.at", "127.0.0.1.example.com", "talksoon.at:80"])
    for (const path of ["/", "/admin", "/api/admin"]) assert.equal((await s.send("GET", path, { host })).status, 404, `${host}${path}`);
  for (const host of ["localhost:4310", "127.0.0.1:4310"])
    for (const path of ["/", "/admin", "/api/admin"]) assert.equal((await s.send("GET", path, { host })).status, 200, `${host}${path}`);
});

test("Admin has words for each limit and each of Cloudflare's reasons to wait", () => {
  const source = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const words = source("public/app.js").match(/const WAITING = \{[^]+?const whyWaiting = [^;]+;/)[0];
  const why = new Function(`${words} return whyWaiting;`)();
  const ours = source("src/reminders.js").match(/channelFree - now\(\), code: "(\w+)"/)[1];
  assert.equal(why(ours), "we've sent as many as we allow in a day");
  const codes = source("src/email-sender.js").match(/const WAIT = \{[^}]+\}/)[0].match(/\bE_\w+/g);
  assert.equal(codes.length, 8);
  const expected = {
    E_RATE_LIMIT_EXCEEDED: "Cloudflare asked us to slow down",
    E_DAILY_LIMIT_EXCEEDED: "we've reached Cloudflare's daily limit",
  };
  for (const code of codes)
    assert.equal(why(code), expected[code] ?? `Cloudflare says our account or domain isn't ready to send (${code})`);
  assert.equal(why("SomethingNew"), "SomethingNew");
});
