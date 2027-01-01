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
const ENV = {
  ORIGIN: "https://talksoon.at", SERVICE_DID: "did:web:talksoon.at", ADMIN_DIDS: ROBIN, DM_ACCOUNT_DID: US,
  LEDGER_KEY: "made-up key ".repeat(4), DM_SESSION_KEY: randomBytes(32).toString("base64url"),
  DM_CLIENT_KEY: JSON.stringify((await JoseKey.generate(["ES256"], "made-up")).privateJwk),
  INVITED_DIDS: ROBIN, ALLOWED_EMAILS: ADDRESS, EMAILS_PER_DAY: "200", ADMIN_OPEN_ON: "2027-01-04",
};

async function setup(t, { env = {}, counters } = {}) {
  const s = { now: Date.parse("2027-01-04T20:00:00Z"), alarm: null, sets: 0, broken: {}, logs: [], emails: [], db: openDatabase(), env: { ...ENV, ...env } };
  const now = () => s.now;
  const log = (line) => s.logs.push(line);
  const ledgerDb = openDatabase();
  s.internet = await createInternet({ now });
  const mail = { async send(message) { await s.meanwhile?.(message); s.emails.push(message); return { messageId: `e${s.emails.length}` }; } };
  const limits = () => createLimits({ counters: counters ?? memoryCounters(now), log });
  // What Cloudflare does when it starts both parts again. Only what's in the
  // databases, the alarm and the settings is still there.
  s.start = async () => {
    s.ledger = createLedger({ db: ledgerDb, now, key: s.env.LEDGER_KEY, forceOff: () => s.env.FORCE_OFF });
    const asked = (name) => async (...input) => {
      if (s.broken.ledger) throw new Error("Made-up secret words");
      await s.asking?.(...input);
      const result = structuredClone(s.ledger[name](...input));
      await s.returning?.(input[1], input[2], result.answer);
      return result;
    };
    const office = (s.office = await createOffice({
      env: s.env, db: s.db, now, ledger: { meet: asked("meet"), ask: asked("ask") }, mail, log, limits: limits(), fetch: s.internet.fetch,
      identity: createIdentity({ fetch: s.internet.fetch }),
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
    for (let i = 0; s.alarm !== null && s.alarm <= time; i++) { assert.ok(i < 100, "alarm loop"); await s.ring(); }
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
  const original = s.db;
  t.after(() => { original.close(); ledgerDb.close(); });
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

const counts = s => [s.internet.tries, s.emails.length];
const time = (s, name) => s.db.get("SELECT at FROM times WHERE name = ?", name)?.at;
const current = async (call, name) => (await ok(call("GET", "/api/admin"))).switches[name];

// Fail if the operation never reaches the intended boundary.
async function hold(start, install, change) {
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  let taken = false;
  install(value => {
    if (taken) return;
    taken = true;
    reached.resolve(value);
    return release.promise;
  });
  const work = start();
  try {
    await change(await Promise.race([reached.promise, work.then(() => assert.fail("boundary not reached"))]));
  } finally {
    release.resolve();
    await work;
  }
  return work;
}

test("a lost alarm is rebuilt from saved work, a repeated alarm cannot send twice", async t => {
  const s = await setup(t);
  const call = await ready(s);
  await addTest(call);
  const due = s.now + 5 * MINUTE;
  assert.equal(time(s, "alarm"), due);
  s.alarm = null;
  await s.start();
  await s.ask("/");
  assert.equal(s.alarm, due);
  await s.ring();
  await s.start();
  await s.office.alarm();
  assert.deepEqual(counts(s), [1, 1]);
  assert.deepEqual(await statuses(call), ["dm sent,email sent"]);
});

for (const name of ["sending", "dms"]) {
  for (const resume of [false, true]) {
    test(name + " pause while the granted DM claim returns, immediate resume " + resume, async t => {
      const s = await setup(t);
      const call = await ready(s);
      await addTest(call);
      const finished = [];
      await hold(s.ring, stop => {
        s.returning = (method, args, answer) => {
          if (method === "finish") finished.push(args[0]);
          if (method === "claim" && args[0].channel === "dm" && answer.ok) return stop(args[0].attempt);
        };
      }, async attempt => {
        s.attempt = attempt;
        assert.equal((await turn(call, name, false)).saved, true);
        if (resume) await turn(call, name, true);
      });
      assert.equal(s.internet.tries, 0);
      assert.ok(finished.some(f => f.attempt === s.attempt && f.status === "not sent"));
      await s.start();
      if (!resume) {
        assert.equal((await current(call, name)).on, false);
        await turn(call, name, true);
      }
      await s.until(s.now + 16 * MINUTE);
      assert.deepEqual(counts(s), [1, 1]);
    });
  }

  test(name + " pause during chat preparation survives an immediate resume", async t => {
    const s = await setup(t);
    const call = await ready(s);
    await addTest(call);
    await hold(s.ring, stop => {
      s.internet.says = method => method === "getConvoForMembers" && stop();
    }, async () => {
      await turn(call, name, false);
      await turn(call, name, true);
    });
    assert.equal(s.internet.tries, 0);
    await s.start();
    await s.until(s.now + 16 * MINUTE);
    assert.deepEqual(counts(s), [1, 1]);
  });

  test(name + " forced off while the ledger is unavailable stays off after restart", async t => {
    const s = await setup(t);
    const call = await ready(s);
    await addTest(call);
    s.env.FORCE_OFF = name;
    s.broken.ledger = true;
    await s.start();
    await s.ring();
    assert.deepEqual(counts(s), [0, 0]);
    delete s.env.FORCE_OFF;
    s.broken.ledger = false;
    await s.start();
    await s.until(s.now + 15 * MINUTE);
    assert.equal((await current(call, name)).on, false);
    assert.deepEqual(counts(s), [0, name === "sending" ? 0 : 1]);
  });
}

for (const resume of [false, true]) test("pause during confirmation, immediate resume " + resume, async t => {
  const s = await setup(t);
  const call = await ready(s);
  await ok(call("DELETE", "/api/email"));
  const confirm = () => call("PUT", "/api/email", { email: ADDRESS });
  const response = await hold(confirm, stop => {
    s.returning = (method, args, answer) => method === "switches" && stop(answer.sending.on);
  }, async on => {
    assert.equal(on, true);
    await turn(call, "sending", false);
    if (resume) await turn(call, "sending", true);
  });
  assert.ok([409, 503].includes(response.status));
  assert.equal(s.emails.length, 0);
  await s.start();
  if (!resume) await turn(call, "sending", true);
  await ok(confirm());
  assert.equal(s.emails.length, 1);
});

// Copy only committed fixture state at the RPC boundary, before the caller
// can see the loss or run any recovery code. The new office has no old tasks.
function snapshot(t, source) {
  const copy = openDatabase();
  t.after(() => copy.close());
  const schema = source.all("SELECT name, type, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid");
  for (const { name, sql, type } of schema.filter(row => row.type === "table")) {
    copy.exec(sql);
    for (const row of source.all('SELECT * FROM "' + name + '"')) {
      const values = Object.values(row);
      copy.run('INSERT INTO "' + name + '" VALUES (' + values.map(() => "?").join(",") + ")", ...values);
    }
  }
  for (const row of schema.filter(row => row.type !== "table")) copy.exec(row.sql);
  return copy;
}

for (const name of ["sending", "dms"]) {
  for (const on of [false, true]) test(name + " interrupted " + (on ? "resume" : "pause") + " cannot undo a pause after restart", async t => {
    const s = await setup(t);
    const call = await ready(s);
    await addTest(call);
    if (on) await turn(call, name, false);
    const number = (await current(call, name)).number;
    let packet, saved;
    // Restart from the exact moment before the request left. Discard any
    // later recovery writes from the old instance, and replay only its packet.
    s.asking = (...input) => {
      const [, method, args] = input;
      if (method === "setSwitch" && args[0] === name) {
        if (!packet) {
          assert.equal(args[1], on);
          packet = structuredClone(input);
          saved = snapshot(t, s.db);
        }
        throw new Error("offline");
      }
    };
    await call("PUT", "/api/admin/switch", { name, on, number });
    assert.ok(saved);
    s.asking = null;
    s.db = saved;
    await s.start();
    if (on) assert.equal((await turn(call, name, false)).saved, true);
    await s.until(s.now + 6 * MINUTE);
    const paused = await current(call, name);
    assert.equal(paused.on, false);
    assert.equal(paused.saved, true);
    s.ledger.ask(...packet);
    assert.equal(s.ledger.switches()[name].on, false);
    await s.start();
    assert.equal((await current(call, name)).on, false);
    assert.deepEqual(counts(s), [0, name === "sending" ? 0 : 1]);
    await turn(call, name, true);
    await s.until(s.now + 10 * MINUTE);
    assert.deepEqual(counts(s), [1, 1]);
  });
}

test("a DM rate limit lasts through restart while email carries on", async t => {
  const s = await setup(t);
  const call = await ready(s);
  await addTest(call);
  s.internet.says = name => name === "sendMessage" && new Response("{}", { status: 429, headers: { "retry-after": "1800" } });
  await s.ring();
  const end = s.now + 30 * MINUTE;
  assert.deepEqual(counts(s), [1, 1]);
  s.internet.says = null;
  await s.start();
  await s.until(end - 1);
  assert.equal(s.alarm, end);
  assert.equal(s.internet.tries, 1);
  await s.ring();
  assert.deepEqual(counts(s), [2, 1]);
  assert.equal(s.internet.dms.length, 1);
});

test("a missing DM answer is checked across restarts without sending again", async t => {
  const s = await setup(t);
  const call = await ready(s);
  await addTest(call);
  let checks = 0;
  s.internet.says = name => {
    if (name === "sendMessage") throw new Error("answer lost");
    if (name === "getMessages") checks++;
  };
  await s.ring();
  const first = s.now;
  for (const delay of [10, 70]) {
    await s.start();
    await s.until(first + delay * MINUTE);
  }
  assert.equal(checks, 3);
  assert.deepEqual(counts(s), [1, 1]);
  assert.deepEqual(await statuses(call), ["dm unsure,email sent"]);
});

test("a failed daily job survives restart and retries ten minutes after tried", async t => {
  const s = await setup(t);
  s.broken.ledger = true;
  await s.ask("/");
  await s.ring();
  const tried = s.now;
  assert.equal(time(s, "tried"), tried);
  assert.equal(time(s, "tidied"), undefined);
  assert.equal(time(s, "rest"), tried + MINUTE);
  s.broken.ledger = false;
  await s.start();
  await s.until(tried + 10 * MINUTE - 1);
  assert.equal(time(s, "tidied"), undefined);
  assert.equal(s.alarm, tried + 10 * MINUTE);
  await s.ring();
  assert.equal(time(s, "tidied"), s.now);
  await s.start();
  await s.ask("/");
  assert.equal(s.alarm, s.now + DAY);
});

test("an alarm already scheduled before a daily failure respects the saved rest", async t => {
  const s = await setup(t);
  const call = await ready(s);
  await addTest(call);
  s.now = s.alarm - 100;
  s.broken.ledger = true;
  await s.start();
  assert.equal(await s.office.daily(), false);
  const rest = s.now + MINUTE;
  assert.equal(time(s, "rest"), rest);
  s.broken.ledger = false;
  await s.start();
  await s.until(rest - 1);
  assert.deepEqual(counts(s), [0, 0]);
  assert.equal(s.alarm, rest);
  await s.ring();
  assert.deepEqual(counts(s), [1, 1]);
});

test("replacing the office loses permission to send and backs off for ten minutes", async t => {
  const s = await setup(t);
  const call = await ready(s);
  await addTest(call);
  const original = s.db;
  const replacement = openDatabase();
  t.after(() => replacement.close());
  s.db = replacement;
  await s.start();
  await s.ring();
  assert.equal(time(s, "rest"), s.now + 10 * MINUTE);
  await s.start();
  await s.ask("/");
  assert.equal(s.alarm, time(s, "rest"));
  await s.ring();
  assert.deepEqual(counts(s), [0, 0]);
  s.db = original;
  await s.start();
  await s.ring();
  assert.deepEqual(counts(s), [1, 1]);
});

test("a restarted office applies the narrower recipient lists to pending work", async t => {
  const s = await setup(t);
  const call = await ready(s);
  await addTest(call);
  s.env.INVITED_DIDS = SAM;
  s.env.ALLOWED_EMAILS = "sam@example.com";
  await s.start();
  await s.ring();
  assert.deepEqual(counts(s), [0, 0]);
  s.env.FORCE_OFF = "sending";
  await s.start();
  await s.ask("/");
  delete s.env.FORCE_OFF;
  s.env.INVITED_DIDS = ROBIN;
  s.env.ALLOWED_EMAILS = ADDRESS;
  await s.start();
  await s.until(s.now + 16 * MINUTE);
  assert.deepEqual(counts(s), [0, 0]);
  assert.equal((await current(call, "sending")).on, false);
});
