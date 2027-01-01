import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import test from "node:test";
import { JoseKey } from "@atproto/jwk-jose";
import { readEvents } from "../src/bounces.js";
import { FROM, SENDING_DOMAIN } from "../src/emails.js";
import { createIdentity } from "../src/identity.js";
import { createLedger } from "../src/ledger.js";
import { createLimits, memoryCounters } from "../src/limits.js";
import { openDatabase } from "../src/node-database.js";
import { createOffice } from "../src/office.js";
import { ROBIN, US } from "./made-up/internet.js";

// From Cloudflare's queue to the address being gone. All of it is made up.
const MINUTE = 60_000;
const ADDRESS = "robin@example.com";
const ENV = {
  ORIGIN: "https://talksoon.at", SERVICE_DID: "did:web:talksoon.at", ADMIN_DIDS: ROBIN, DM_ACCOUNT_DID: US,
  LEDGER_KEY: "made-up key ".repeat(4), DM_SESSION_KEY: randomBytes(32).toString("base64url"),
  DM_CLIENT_KEY: JSON.stringify((await JoseKey.generate(["ES256"], "made-up")).privateJwk),
  INVITED_DIDS: ROBIN, ALLOWED_EMAILS: ADDRESS, EMAILS_PER_DAY: "200",
};
const complaint = (at, domain = SENDING_DOMAIN) => ({
  type: "cf.email.sending.message.complained", source: { type: "email.sending", domain },
  payload: { recipient: ADDRESS, subject: "made-up" }, metadata: { eventTimestamp: new Date(at).toISOString() },
});
const message = (body, attempts = 1) => {
  const m = { body, attempts, did: [] };
  m.ack = () => m.did.push("ack");
  m.retry = ({ delaySeconds }) => m.did.push(delaySeconds);
  return m;
};

// The Worker's own file, with stand-ins for what only Cloudflare has.
const standIns = { "cloudflare:workers": "export class DurableObject {}", "site:files": "export default {}" };
registerHooks({
  resolve: (name, context, next) =>
    Object.hasOwn(standIns, name) ? { url: `data:text/javascript,${standIns[name]}`, format: "module", shortCircuit: true } : next(name, context),
});
const { default: worker } = await import("../src/worker.js");

async function setup(t) {
  const s = { now: Date.parse("2027-01-04T20:00:00Z"), alarm: null, logs: [], db: openDatabase() };
  const ledgerDb = openDatabase();
  t.after(() => { s.db.close(); ledgerDb.close(); });
  const now = () => s.now;
  const ledger = createLedger({ db: ledgerDb, now, key: ENV.LEDGER_KEY, forceOff: () => undefined });
  const asked = (name) => async (...input) => {
    if (s.broken) throw new Error(`Made-up ${ADDRESS}`);
    return structuredClone(ledger[name](...input));
  };
  const nothing = async () => assert.fail("nothing is sent");
  s.office = await createOffice({
    env: ENV, db: s.db, now, ledger: { meet: asked("meet"), ask: asked("ask") }, mail: { send: nothing }, fetch: nothing,
    log: (line) => s.logs.push(line), limits: createLimits({ counters: memoryCounters(now) }), identity: createIdentity({ fetch: nothing }),
    alarms: { get: async () => s.alarm, set: async (at) => { s.alarm = at; } },
    read: (file) => readFile(new URL(`../${file}`, import.meta.url)),
  });
  s.db.run("INSERT INTO people (did, email, email_since) VALUES (?, ?, ?)", ROBIN, ADDRESS, s.now - MINUTE);
  s.address = () => s.db.get("SELECT email FROM people WHERE did = ?", ROBIN)?.email ?? null;
  s.env = { OFFICE: { getByName: (name) => { assert.equal(name, "office"); return s.office; } } };
  return s;
}

test("an event from the queue removes the address, and is done with", async (t) => {
  const s = await setup(t);
  const m = message(complaint(s.now));
  await worker.queue({ messages: [m] }, s.env);
  assert.equal(s.address(), null);
  assert.deepEqual(m.did, ["ack"]);
  assert.deepEqual(s.logs, ["email: removed an address that can't be emailed"]);
  assert.ok(s.alarm !== null, "the alarm is set");
});

test("the domain is the one we send from, and no other counts", async (t) => {
  assert.ok(FROM.endsWith(`@${SENDING_DOMAIN}>`));
  const s = await setup(t);
  const m = message(complaint(s.now, "example.com"));
  await worker.queue({ messages: [m] }, s.env);
  assert.equal(s.address(), ADDRESS);
  assert.deepEqual(m.did, ["ack"]);
  // Said in the log, but not whose it was, what it said or where it came from.
  assert.deepEqual(s.logs, ["email: ignored an event that isn't from our sending domain"]);
});

test("the last try, 13 hours later, keeps an address that was added again", async (t) => {
  const s = await setup(t);
  const event = complaint(s.now);
  s.broken = true;
  const first = message(event);
  await worker.queue({ messages: [first] }, s.env);
  assert.deepEqual(first.did, [60]);
  s.broken = false;
  s.db.run("UPDATE people SET email_since = ? WHERE did = ?", s.now + MINUTE, ROBIN);
  s.now += (13 * 60 + 1) * MINUTE;
  s.alarm = null; // Lost.
  const last = message(event, 4);
  await worker.queue({ messages: [last] }, s.env);
  assert.equal(s.address(), ADDRESS);
  assert.deepEqual(last.did, ["ack"]);
  assert.equal(s.alarm, s.now);
});

test("it comes back later if the ledger doesn't answer, and the address isn't logged", async (t) => {
  const s = await setup(t);
  s.broken = true;
  const [first, second] = [message(complaint(s.now)), message(complaint(s.now), 2)];
  await worker.queue({ messages: [first] }, s.env);
  assert.equal(s.address(), ADDRESS);
  assert.deepEqual(first.did, [60]);
  assert.ok(s.logs.length && s.logs.every((line) => /^email event failed: \w+$/.test(line)), s.logs[0]);
  s.broken = false;
  await worker.queue({ messages: [second] }, s.env);
  assert.equal(s.address(), null);
  assert.deepEqual(second.did, ["ack"]);
});

test("each try waits longer, all within a day", async () => {
  const waits = [];
  for (const attempts of [1, 2, 3, 4]) {
    const m = message({}, attempts);
    await readEvents([m], async () => false);
    waits.push(...m.did);
  }
  assert.deepEqual(waits, [60, 3600, 43_200, 43_200]);
  assert.ok(waits.slice(0, 3).reduce((a, b) => a + b) < 24 * 60 * 60);
});

test("one that fails doesn't hold up or repeat the others", async () => {
  const logs = [];
  const all = ["fine", "broken", "no answer", "fine"].map((body) => message(body));
  await readEvents(all, async (body) => {
    if (body === "broken") throw new TypeError(`Made-up ${ADDRESS}`);
    return body === "fine" || undefined;
  }, (line) => logs.push(line));
  assert.deepEqual(all.map((m) => m.did), [["ack"], [60], [60], ["ack"]]);
  assert.deepEqual(logs, ["email event failed: TypeError"]);
});
