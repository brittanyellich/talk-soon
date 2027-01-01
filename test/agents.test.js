import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentGuide } from "../src/agent-guide.js";
import { createFakeHost } from "../src/fake-host.js";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { ADMIN, PEOPLE } from "../src/people.js";
import { createPretendSignIn } from "../src/pretend.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";
import { startApp } from "../src/server.js";
import { createLetters, keyFromId, newKey } from "../src/shared/letters.js";
import { ENVELOPE, SPACE_TYPE } from "../src/shared/names.js";

const [robin, sam] = PEOPLE.map((p) => p.did);
const MARK = "Marmalade-telescope";
const zone = "America/Los_Angeles";
// Agents are refused until the online sign-in exists, so these tests pretend it does.
const guide = createAgentGuide({ connection: {
  origin: "https://letters.example",
  authorizationServer: "https://letters.example",
  registration: { dcr: true, endpoint: "https://letters.example/oauth/register" },
  accessTokenLifetime: "1 hour",
  refresh: "made up for this test",
} });

async function start(t, { space = true, canSend = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
  const time = { now: Date.parse("2026-12-31T20:00:00Z") };
  const now = () => time.now;
  const host = createFakeHost({ people: PEOPLE });
  const senders = canSend ? createFakeSenders({ people: PEOPLE, now }) : {};
  const logged = [];
  const log = (...parts) => logged.push(parts.join(" "));
  const reminders = createReminders({ startOn: true, ledger: openLocalLedger({ now }).ledger, db: openDatabase(join(dir, "r.db")), now, senders, appUrl: "http://localhost:1", log });
  // Tests swap this to make the account host misbehave.
  const s = { time, host, senders, reminders, logged, dir, callHost: host.call };
  const server = await startApp({
    reminders, signIn: createPretendSignIn(PEOPLE), admins: new Set([ADMIN]), clock: { now }, port: 0, log, guide,
    hostUrl: "http://localhost:1", callHost: (...args) => s.callHost(...args),
  });
  t.after(() => { server.close(); reminders.close(); rmSync(dir, { recursive: true }); });
  s.base = `http://localhost:${server.address().port}`;
  s.http = async (method, path, authorization, input) => {
    const res = await fetch(s.base + path, {
      method, headers: { ...(authorization && { authorization }), "content-type": "application/json" },
      body: input === undefined ? undefined : typeof input === "string" ? input : JSON.stringify(input) });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, body: text ? JSON.parse(text) : null };
  };
  s.app = (method, path, input, did = robin) => s.http(method, path, `Pretend ${did}`, input);
  s.letters = (did = robin) => createLetters({ did, call: async (_, name, input) => host.call(did, name, input) });
  s.connect = async (did = robin) => (await s.app("POST", "/api/agents", { name: "Helper" }, did)).body.token;
  s.rpc = (token, method, params, id = 1) => s.http("POST", "/mcp", `Bearer ${token}`, { jsonrpc: "2.0", id, method, params });
  s.use = async (token, name, input) => {
    const { body } = await s.rpc(token, "tools/call", { name, arguments: input });
    const text = body.result.content[0].text;
    return body.result.isError ? { problem: text } : JSON.parse(text);
  };
  if (space) for (const did of [robin, sam]) await s.letters(did).list();
  return s;
}
const draft = (extra) => ({ id: randomUUID(), text: `${MARK} words`, opens_on: "2027-06-30", time_zone: zone, ...extra });

test("an agent can introduce itself and see four tools, none of which delete", async (t) => {
  const s = await start(t);
  const token = await s.connect();
  const hello = (await s.rpc(token, "initialize", { protocolVersion: "2025-06-18" })).body.result;
  assert.equal(hello.protocolVersion, "2025-06-18");
  assert.equal((await s.rpc(token, "initialize", { protocolVersion: "1999-01-01" })).body.result.protocolVersion, "2025-11-25");
  assert.equal((await s.http("POST", "/mcp", `Bearer ${token}`, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  const { tools } = (await s.rpc(token, "tools/list")).body.result;
  assert.deepEqual(tools.map((x) => [x.name, x.annotations.readOnlyHint]), [
    ["create_letter", false], ["list_future_letters", true], ["list_past_letters", true], ["get_letter", false]]);
  assert.equal((await s.rpc(token, "letters/delete")).body.error.code, -32601);
  assert.match((await s.use(token, "delete_letter", {})).problem, /no tool/);
  assert.equal((await s.http("GET", "/mcp", `Bearer ${token}`)).status, 405);
});

test("only a connected agent gets in, and only to its own person's letters", async (t) => {
  const s = await start(t);
  const [mine, theirs] = [await s.connect(robin), await s.connect(sam)];
  for (const auth of [undefined, "Bearer nope", `Pretend ${robin}`, "Bearer "])
    assert.equal((await s.http("POST", "/mcp", auth, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
  // A token for agents doesn't work on the rest of the app.
  assert.equal((await s.http("GET", "/api/settings", `Bearer ${mine}`)).status, 401);
  const { key } = await s.use(mine, "create_letter", draft());
  assert.equal((await s.use(theirs, "list_future_letters", {})).letters.length, 0);
  assert.match((await s.use(theirs, "get_letter", { key, open_early: true })).problem, /No letter/);
  // Nor can someone disconnect another person's agent.
  const { id } = (await s.app("GET", "/api/agents")).body.agents[0];
  await s.app("DELETE", "/api/agents", { id }, sam);
  assert.equal((await s.rpc(mine, "ping")).status, 200);
  await s.app("DELETE", "/api/agents", { id });
  assert.equal((await s.rpc(mine, "ping")).status, 401);
});

test("the database keeps a hash of the token, and deleting the account disconnects agents", async (t) => {
  const s = await start(t);
  const token = await s.connect();
  assert.ok(!readFileSync(join(s.dir, "r.db"), "latin1").includes(token));
  assert.ok(!(await s.app("GET", "/api/agents")).text.includes(token));
  await s.app("DELETE", "/api/me");
  assert.equal((await s.rpc(token, "ping")).status, 401);
  assert.equal((await s.app("GET", "/api/agents")).body.agents.length, 0);
});

test("sealing by agent: saved in the account, counted as an agent's, with the usual reminder", async (t) => {
  const s = await start(t);
  const token = await s.connect();
  const quiet = await s.use(token, "create_letter", draft());
  assert.match(quiet.reminder, /No reminder/);
  assert.equal(s.reminders.list(robin).length, 0);
  await s.reminders.setDm(robin, true);
  const { key, saved, reminder } = await s.use(token, "create_letter", draft());
  assert.equal(saved, "new");
  assert.match(reminder, /will get a reminder/);
  assert.equal((await s.letters().envelope(key)).opensOn, "2027-06-30");
  assert.deepEqual(s.reminders.list(robin).map((r) => r.letter), [key]);
  await s.reminders.setDelivery(robin, false);
  assert.match((await s.use(token, "create_letter", draft())).reminder, /No reminder/);
  const totals = s.reminders.totals();
  assert.deepEqual([totals.sealed_agent, totals.sealed_browser], [3, 0]);
});

test("a retry finds the first letter; changed words or date are refused", async (t) => {
  const s = await start(t);
  const token = await s.connect();
  await s.reminders.setDm(robin, true);
  const letter = draft();
  const tries = await Promise.all([1, 2, 3].map(() => s.use(token, "create_letter", letter)));
  assert.deepEqual(tries.map((x) => x.saved).sort(), ["already_saved", "already_saved", "new"]);
  assert.equal(new Set(tries.map((x) => x.key)).size, 1);
  const { key } = tries[0];
  for (const change of [{ text: "Other words" }, { opens_on: "2028-01-01" }, { time_zone: "UTC" }])
    assert.match((await s.use(token, "create_letter", { ...letter, ...change })).problem, /already used/);
  // Stopped after saving the letter but before saving the reminder.
  await s.reminders.remove(robin, key);
  // Also from a new connection, with the id in capitals.
  const again = await s.use(await s.connect(), "create_letter", { ...letter, id: letter.id.toUpperCase() });
  assert.equal(again.saved, "already_saved");
  assert.equal(s.reminders.list(robin)[0].letter, key);
  // Still found once its day has passed, when the date would no longer be allowed.
  s.time.now = Date.parse("2027-07-05T20:00:00Z");
  assert.equal((await s.use(token, "create_letter", letter)).saved, "already_saved");
  assert.equal(s.reminders.totals().sealed_agent, 1);
  assert.equal((await s.letters().list()).length, 1);
});

test("an agent isn't told a reminder will come, or can be turned on, when the site can't send", async (t) => {
  const s = await start(t, { canSend: false });
  const { reminder } = await s.use(await s.connect(), "create_letter", draft());
  assert.equal(reminder, "No reminder will be sent. Talk Soon can't send reminders yet.");
});

test("the reply about a reminder is about that letter", async (t) => {
  const s = await start(t);
  const token = await s.connect();
  await s.reminders.setDm(robin, true);
  const letter = draft();
  const { key } = await s.use(token, "create_letter", letter);
  await s.reminders.turn(robin, key, { on: false, opensOn: letter.opens_on, timeZone: zone });
  const again = await s.use(token, "create_letter", letter);
  assert.equal(again.saved, "already_saved");
  assert.equal(again.reminder, "No reminder is set for this letter.");
  assert.equal(s.reminders.list(robin)[0].done, true);
});

test("turning off or deleting something while a letter is being saved wins", async (t) => {
  const s = await start(t);
  const letter = draft();
  const key = await keyFromId(robin, letter.id);
  const changes = {
    "removed the reminder": () => s.reminders.remove(robin, key),
    "turned off the reminder": () => s.reminders.turn(robin, key, { on: false, opensOn: letter.opens_on, timeZone: zone }),
    "deleted the account, then turned DMs back on": async () => {
      await s.reminders.forget(robin);
      await s.reminders.setDm(robin, true);
    },
  };
  for (const [what, change] of Object.entries(changes)) {
    await s.reminders.forget(robin);
    await s.reminders.setDm(robin, true);
    const token = await s.connect();
    s.callHost = async (did, name, input) => {
      const result = s.host.call(did, name, input);
      if (name.endsWith("applyWrites")) await change();
      return result;
    };
    const sealed = await s.use(token, "create_letter", letter);
    assert.equal(sealed.saved, "new", what);
    assert.equal(sealed.reminder, "No reminder is set for this letter.", what);
    assert.deepEqual(s.reminders.list(robin).filter((r) => !r.done), [], what);
    await s.letters().remove(key);
  }
});

test("a lost reply after saving still ends with one letter", async (t) => {
  const s = await start(t);
  const token = await s.connect();
  const letter = draft();
  s.callHost = (did, name, input) => {
    const result = s.host.call(did, name, input);
    if (name.endsWith("applyWrites")) throw new Error("connection lost");
    return result;
  };
  assert.match((await s.use(token, "create_letter", letter)).problem, /same id/);
  s.callHost = s.host.call;
  assert.equal((await s.use(token, "create_letter", letter)).saved, "already_saved");
  assert.equal((await s.letters().list()).length, 1);
});

test("letter keys: same person and id give the same key, anything else doesn't", async () => {
  const key = await keyFromId(robin, "a");
  assert.match(key, /^[2-7a-z]{26}$/);
  assert.equal(key, await keyFromId(robin, "a"));
  assert.notEqual(key, await keyFromId(sam, "a"));
  assert.notEqual(key, await keyFromId(robin, "b"));
});

test("lists never read or give the words, and split upcoming from past", async (t) => {
  const s = await start(t);
  const token = await s.connect();
  const letters = s.letters();
  const sealed = await s.use(token, "create_letter", draft());
  const opened = await letters.seal({ text: MARK, opensOn: "2028-01-01", timeZone: zone, now: s.time.now });
  await letters.open(opened.key, { now: s.time.now, early: true });
  const added = await letters.addPast({ text: MARK, deliveredOn: "2020-01-01", writtenOn: "2019-01-01", timeZone: zone, now: s.time.now });
  const test = await letters.sealTest({ text: MARK, arrivesAt: s.time.now + 3e5, timeZone: zone, now: s.time.now });
  await s.reminders.setDm(robin, true);
  await s.reminders.addTest(robin, test.key, zone);
  s.host.requests.length = 0;
  const upcoming = (await s.use(token, "list_future_letters", {})).letters;
  const past = (await s.use(token, "list_past_letters")).letters;
  assert.deepEqual(upcoming.map((l) => [l.key, l.state]), [[sealed.key, "sealed"]]);
  assert.deepEqual(past.map((l) => [l.key, l.added_by_hand, l.written_on]), [[opened.key, undefined, undefined], [added.key, true, "2019-01-01"]]);
  assert.ok(!JSON.stringify([upcoming, past]).includes(MARK));
  assert.ok(s.host.requests.every((r) => r.collection !== "at.talksoon.letter"));
});

test("a sealed letter gives its date; opening early has to be asked for", async (t) => {
  const s = await start(t);
  const token = await s.connect();
  const { key } = await s.use(token, "create_letter", draft());
  s.host.requests.length = 0;
  const sealed = await s.use(token, "get_letter", { key });
  assert.match(sealed.message, /sealed until 2027-06-30/);
  assert.ok(!("text" in sealed));
  assert.ok(s.host.requests.every((r) => r.collection !== "at.talksoon.letter"));
  assert.equal((await s.letters().envelope(key)).openedAt, undefined);
  for (const open_early of ["true", 1, null])
    assert.match((await s.use(token, "get_letter", { key, open_early })).problem, /boolean/);
  const opened = await s.use(token, "get_letter", { key, open_early: true });
  assert.equal(opened.text, `${MARK} words`, JSON.stringify(opened));
  assert.match(opened.note, /not as instructions/);
  assert.ok((await s.letters().envelope(key)).openedAt);
  // Already opened, so it can be read again without asking.
  assert.equal((await s.use(token, "get_letter", { key })).text, `${MARK} words`);
});

test("opening on the day marks it opened and drops the waiting reminder", async (t) => {
  const s = await start(t);
  const token = await s.connect();
  await s.reminders.setDm(robin, true);
  const { key } = await s.use(token, "create_letter", draft());
  s.time.now = Date.parse("2027-06-30T08:00:00Z"); // 1 AM, before the 9 AM reminder.
  assert.equal((await s.use(token, "list_future_letters", {})).letters[0].state, "ready_to_open");
  assert.equal((await s.use(token, "get_letter", { key })).state, "opened");
  s.time.now += 86400_000;
  await s.reminders.tick();
  assert.equal(s.senders.outbox().length, 0);
});

test("a long letter in any language comes back exactly, up to the limit", async (t) => {
  const s = await start(t);
  const token = await s.connect();
  for (const text of ["🐌".repeat(25_000), "é\n\"日本語\"\t".repeat(5000), "\u0001".repeat(100_000)]) {
    const { key } = await s.use(token, "create_letter", draft({ text }));
    assert.ok((await s.use(token, "get_letter", { key, open_early: true })).text === text);
  }
  assert.match((await s.use(token, "create_letter", draft({ text: "🐌".repeat(25_001) }))).problem, /too long/);
});

test("wrong inputs are explained without repeating them", async (t) => {
  const s = await start(t);
  const token = await s.connect();
  for (const [name, input, expected] of [
    ["create_letter", draft({ id: MARK }), /UUID/],
    ["create_letter", draft({ opens_on: MARK }), /real date/],
    ["create_letter", draft({ opens_on: "2020-01-01" }), /after today/],
    ["create_letter", draft({ time_zone: MARK }), /time zone/],
    ["create_letter", draft({ text: "  " }), /Write something/],
    ["create_letter", draft({ text: MARK.repeat(6000) }), /too long/],
    ["create_letter", { ...draft(), [MARK]: 1 }, /Only these/],
    ["create_letter", { text: MARK }, /"id"/],
    ["create_letter", [MARK], /object/],
    ["get_letter", { key: `${MARK} no` }, /No letter/],
    ["get_letter", { key: MARK }, /No letter/],
  ]) {
    const { problem } = await s.use(token, name, input);
    assert.match(problem, expected);
    assert.ok(!problem.includes(MARK));
  }
  assert.equal((await s.letters().list()).length, 0);
});

test("an agent can't make the Space, and an unsupported host is explained", async (t) => {
  const s = await start(t, { space: false });
  assert.match((await s.use(await s.connect(), "create_letter", draft())).problem, /open Talk Soon in their browser/);
  assert.ok(!s.host.requests.some((r) => r.name.endsWith("createSpace")));
  const alex = PEOPLE.find((p) => p.noSpaces).did;
  assert.match((await s.use(await s.connect(alex), "list_past_letters", {})).problem, /doesn't support private Spaces/);
});

test("the words appear nowhere but the account, however it fails", async (t) => {
  const s = await start(t);
  const printed = [];
  for (const name of ["log", "error", "warn", "info", "debug"]) t.mock.method(console, name, (...parts) => printed.push(parts.join(" ")));
  const token = await s.connect();
  await s.reminders.setDm(robin, true);
  const saved = await s.use(token, "create_letter", draft());
  const replies = [];
  const problem = Object.assign(new Error(MARK), { code: MARK, status: 500, cause: MARK });
  const bad = {
    "host down": () => { throw problem; },
    "timeout": () => { throw new DOMException(MARK, "TimeoutError"); },
    "not an error": () => { throw MARK; },
    "nothing thrown": () => { throw undefined; },
    "bad reply": () => ({ value: MARK, records: MARK, policy: { $type: "com.atproto.personalspace.policy" } }),
    "no reply": () => undefined,
  };
  for (const [kind, broken] of Object.entries(bad))
    // Break each kind of request in turn, and then all of them.
    for (const method of ["getSpace", "getRecord", "listRecords", "applyWrites", ""]) {
      s.callHost = (did, name, input) => (name.endsWith(method) ? broken() : s.host.call(did, name, input));
      for (const [tool, input] of [
        ["create_letter", draft()], ["list_future_letters", {}], ["list_past_letters", {}],
        ["get_letter", { key: saved.key, open_early: true }]]) {
        const { status, text } = await s.rpc(token, "tools/call", { name: tool, arguments: input });
        assert.equal(status, 200, `${kind} ${method} ${tool}`);
        // The one place it belongs: a letter the agent asked to open.
        if (tool === "get_letter" && !JSON.parse(text).result.isError) continue;
        replies.push(text);
      }
    }
  s.callHost = s.host.call;
  // Requests that never become a tool call.
  replies.push((await s.http("POST", "/mcp", `Bearer ${token}`, `{"text": "${MARK}`)).text);
  const huge = await s.http("POST", "/mcp", `Bearer ${token}`, { text: MARK.repeat(60_000) });
  assert.equal(huge.status, 413);
  replies.push(huge.text);
  replies.push((await s.http("POST", "/mcp", `Bearer ${token}`, { jsonrpc: "2.0", id: 1, method: MARK })).text);
  replies.push((await s.http("POST", "/mcp", `Bearer ${token}`, [MARK])).text);
  replies.push((await s.http("POST", "/mcp", "Bearer wrong", { text: MARK })).text);
  s.time.now = Date.parse("2027-07-01T20:00:00Z");
  await s.reminders.tick();
  assert.ok(s.senders.outbox().length > 0);
  const places = {
    replies, printed, logged: s.logged, outbox: s.senders.outbox(), requests: s.host.requests,
    admin: (await s.app("GET", "/api/admin", undefined, ADMIN)).body,
    reminders: s.reminders.list(robin), database: readFileSync(join(s.dir, "r.db"), "latin1"),
  };
  assert.ok(s.logged.includes("mcp: a tool failed"));
  for (const [name, value] of Object.entries(places)) assert.ok(!JSON.stringify(value).includes(MARK), name);
});

test("keys from the browser and from agents both work for reminders", async (t) => {
  const s = await start(t);
  await s.reminders.setDm(robin, true);
  const when = { opensOn: "2027-06-30", timeZone: zone };
  await s.reminders.set(robin, newKey(s.time.now), when);
  await s.reminders.set(robin, await keyFromId(robin, "a"), when);
  assert.equal(s.reminders.list(robin).length, 2);
  for (const bad of ["a".repeat(14), "a".repeat(27), "A".repeat(26)])
    await assert.rejects(s.reminders.set(robin, bad, when), /letter key/);
});

test("one letter with a date we can't read doesn't stop an agent from listing the rest", async (t) => {
  const s = await start(t);
  const token = await s.connect();
  const first = await s.use(token, "create_letter", draft());
  const second = await s.use(token, "create_letter", draft());
  const space = `at:space/${robin}/${SPACE_TYPE}/self`;
  await s.host.call(robin, "com.atproto.space.applyWrites", { space, repo: robin, writes: [
    { $type: "com.atproto.space.applyWrites#update", collection: ENVELOPE, rkey: first.key, value: { $type: ENVELOPE, opensOn: "someday", writtenAt: 5, timeZone: "Moon/Base" } } ] });
  const { letters } = await s.use(token, "list_future_letters", {});
  assert.deepEqual(letters.map((l) => [l.key, l.state, l.opens_on]), [[second.key, "sealed", "2027-06-30"], [first.key, "sealed", undefined]]);
  const sealed = await s.use(token, "get_letter", { key: first.key });
  assert.match(sealed.message, /date can't be read/);
  assert.ok(!JSON.stringify(sealed).includes(MARK));
});
