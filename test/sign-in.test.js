import assert from "node:assert/strict";
import test from "node:test";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import { createIdentity } from "../src/identity.js";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { createRealSignIn } from "../src/real-sign-in.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";
import { startApp } from "../src/server.js";
import { SESSION_LENGTH, createSessions } from "../src/sessions.js";
import { SERVICE, SIGN_IN_METHOD, grantedAll, needsProof, scopeFor } from "../src/shared/permissions.js";

// Made-up accounts. The keys are made for each run.
const ROBIN = "did:plc:" + "a2".repeat(12);
const SAM = "did:plc:" + "b3".repeat(12);
const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
async function sign(key, body, head = {}) {
  const text = `${part({ typ: "JWT", alg: key.jwtAlg, ...head })}.${part(body)}`;
  return `${text}.${Buffer.from(await key.sign(new TextEncoder().encode(text))).toString("base64url")}`;
}

async function setup(t, { ledger } = {}) {
  let now = Date.parse("2026-12-31T20:00:00Z");
  const keys = { [ROBIN]: await Secp256k1Keypair.create(), [SAM]: await P256Keypair.create() };
  const identity = {
    find: async (who) => ({ "robin.test": ROBIN, "sam.test": SAM, "stranger.test": "did:plc:" + "c4".repeat(12) })[who] ?? null,
    person: async (did) => {
      if (!keys[did]) throw new Error("Unknown");
      return { key: keys[did].did(), handle: did === ROBIN ? "robin.test" : null };
    },
  };
  const db = openDatabase();
  const clock = { now: () => now };
  const reminders = createReminders({ startOn: true, ledger: ledger ?? openLocalLedger({ now: clock.now }).ledger, db, now: clock.now, senders: createFakeSenders({ people: [], now: clock.now }), appUrl: "http://127.0.0.1:1" });
  const sessions = createSessions({ db, now: clock.now, service: SERVICE, identity });
  let id = 0;
  const token = (did = ROBIN, change = {}, { key = keys[did], head } = {}) => {
    const seconds = Math.floor(now / 1000);
    return sign(key, { iss: did, aud: SERVICE, lxm: SIGN_IN_METHOD, iat: seconds, exp: seconds + 60, jti: `made-up-id-${"0".repeat(10)}${++id}`, ...change }, head);
  };
  return { db, reminders, sessions, identity, clock, keys, token, later: (ms) => (now += ms) };
}

test("a sign-in token works once, for either kind of key", async () => {
  const { sessions, token } = await setup();
  for (const did of [ROBIN, SAM]) {
    const once = await token(did);
    assert.equal((await sessions.check(once)).did, did);
    await assert.rejects(sessions.check(once), { status: 401 });
  }
});

test("two requests with one token: only one gets in", async () => {
  const { sessions, token } = await setup();
  const once = await token();
  const results = await Promise.allSettled([sessions.check(once), sessions.check(once), sessions.check(once)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
});

test("a sign-in token that's wrong in any way is refused, always with the same answer", async () => {
  const { sessions, token, keys, clock } = await setup();
  const s = Math.floor(clock.now() / 1000);
  const good = await token();
  const [head, , signature] = good.split(".");
  const wrong = {
    "for another service": token(ROBIN, { aud: "did:web:example.com#talksoon" }),
    "for our bare name": token(ROBIN, { aud: "did:web:talksoon.at" }),
    "for a list of services": token(ROBIN, { aud: [SERVICE] }),
    "for another method": token(ROBIN, { lxm: "com.atproto.server.getSession" }),
    "for any method": token(ROBIN, { lxm: undefined }),
    old: token(ROBIN, { iat: s - 120, exp: s - 60 }),
    "just ended": token(ROBIN, { iat: s - 60, exp: s }),
    "for too long": token(ROBIN, { exp: s + 3600 }),
    "long, but nearly over": token(ROBIN, { iat: s - 3600, exp: s + 30 }),
    "from the future": token(ROBIN, { iat: s + 600, exp: s + 660 }),
    "with no end": token(ROBIN, { exp: undefined }),
    "with no start": token(ROBIN, { iat: undefined }),
    "with words for times": token(ROBIN, { exp: `${s + 60}` }),
    "with no id": token(ROBIN, { jti: undefined }),
    "with a short id": token(ROBIN, { jti: "1" }),
    "with no person": token(ROBIN, { iss: undefined }),
    "for one part of a person's account": token(ROBIN, { iss: `${ROBIN}#atproto_labeler` }),
    "signed by someone else": token(ROBIN, {}, { key: keys[SAM] }),
    "saying it's signed another way": token(ROBIN, {}, { head: { alg: "ES256" } }),
    "not signed": token(ROBIN, {}, { head: { alg: "none" } }),
    "another kind of token": token(ROBIN, {}, { head: { typ: "at+jwt" } }),
    "with changed words": `${head}.${part({ iss: SAM, aud: SERVICE, lxm: SIGN_IN_METHOD, iat: s, exp: s + 60, jti: "x".repeat(20) })}.${signature}`,
    "with an extra part": `${good}.extra`,
    blank: "", nonsense: "a.b.c", missing: undefined, "an object": {},
  };
  for (const [what, value] of Object.entries(wrong))
    await assert.rejects(async () => sessions.check(await value), { status: 401, message: "Sign in again." }, what);
  await sessions.check(good);
});

test("nobody is looked up unless we expect them", async (t) => {
  const { call, token, signIn, identity } = await app(t, { invited: new Set([ROBIN]) });
  const cookie = await signIn(ROBIN);
  const asked = [];
  const { person } = identity;
  identity.person = (did) => (asked.push(did), person(did));
  assert.equal((await call("POST", "/api/session", { input: { token: await token(SAM) } })).status, 403);
  assert.equal((await call("DELETE", "/api/me", { as: ROBIN, cookie, headers: { "x-sign-in-proof": await token(SAM) } })).status, 401);
  assert.deepEqual(asked, []);
  assert.equal((await call("DELETE", "/api/me", { as: ROBIN, cookie, headers: { "x-sign-in-proof": await token() } })).status, 200);
  assert.deepEqual(asked, [ROBIN]);
});

test("a replaced key stops working straight away", async () => {
  const { sessions, token, keys } = await setup();
  const before = await token();
  keys[ROBIN] = await Secp256k1Keypair.create();
  await assert.rejects(sessions.check(before), { status: 401 });
});

test("sessions end by themselves, and only a hash of the cookie is kept", async () => {
  const { sessions, db, later } = await setup();
  const cookie = sessions.open(ROBIN);
  assert.equal(sessions.who(cookie), ROBIN);
  assert.ok(!JSON.stringify(db.all("SELECT * FROM sessions")).includes(cookie));
  later(SESSION_LENGTH);
  assert.equal(sessions.who(cookie), undefined);
  assert.equal(sessions.who(undefined), undefined);
  // Settings says it's deleted by then, even if nobody else signs in.
  sessions.tidy();
  assert.deepEqual(db.all("SELECT * FROM sessions"), []);
  const [one, two] = [sessions.open(ROBIN), sessions.open(ROBIN)];
  sessions.close(one);
  assert.equal(sessions.who(one), undefined);
  assert.equal(sessions.who(two), ROBIN);
});

test("we ask for only what we use, and notice anything that wasn't granted", () => {
  const scope = scopeFor(SERVICE);
  assert.ok(!scope.includes("transition"));
  // Nobody needs to change a letter's words.
  assert.ok(!/letter[^ ]*action=update/.test(scope));
  const all = { did: ROBIN, service: SERVICE };
  assert.ok(grantedAll(scope, all));
  // A host may fill in whose Space it is.
  assert.ok(grantedAll(scope.replaceAll("?skey", `?authority=${ROBIN}&skey`), all));
  assert.ok(!grantedAll(scope.replaceAll("?skey", `?authority=${SAM}&skey`), all));
  const parts = scope.split(" ");
  for (const missing of parts.slice(1)) assert.ok(!grantedAll(parts.filter((p) => p !== missing).join(" "), all), missing);
  for (const right of scope.match(/&(action|manage)=\w+/g)) assert.ok(!grantedAll(scope.replaceAll(right, ""), all), right);
  assert.ok(!grantedAll("atproto", all));
});

test("changes that need a new proof", () => {
  assert.ok(needsProof("PUT", "/api/email", { email: "robin@example.test" }));
  assert.ok(needsProof("PUT", "/api/delivery", { on: true }));
  assert.ok(needsProof("DELETE", "/api/me"));
  assert.ok(!needsProof("PUT", "/api/delivery", { on: false }));
  assert.ok(!needsProof("DELETE", "/api/email"));
  assert.ok(!needsProof("PUT", "/api/reminder", {}));
});

// The address has to be known first, so each test has its own port.
let port = 4390;
async function app(t, { invited = new Set([ROBIN, SAM]), admins = new Set([SAM]), ledger, dmAccount } = {}) {
  const parts = await setup(t, { ledger });
  const origin = `http://127.0.0.1:${++port}`;
  const server = await startApp({
    reminders: parts.reminders, admins, clock: parts.clock, port, dmAccount,
    signIn: createRealSignIn({ origin, service: SERVICE, identity: parts.identity, invited, sessions: parts.sessions }),
  });
  t.after(() => server.close());
  const call = async (method, path, { as, cookie, input, headers = {} } = {}) => {
    const res = await fetch(origin + path, {
      method,
      headers: { ...(method !== "GET" && { origin }), ...(cookie && { cookie }), ...(as && { "x-person": as }), ...headers },
      body: method === "GET" ? undefined : JSON.stringify(input ?? {}),
    });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers, cookie: res.headers.get("set-cookie") };
  };
  const signIn = async (did) => (await call("POST", "/api/session", { input: { token: await parts.token(did) } })).cookie.split(";")[0];
  return { ...parts, call, signIn, origin };
}

test("signing in, using a session and signing out", async (t) => {
  const { call, token, signIn, origin } = await app(t);
  assert.equal((await call("GET", "/api/settings", { as: ROBIN })).status, 401);
  const { status, body, cookie } = await call("POST", "/api/session", { input: { token: await token() } });
  assert.equal(status, 200);
  assert.deepEqual(body, { did: ROBIN, handle: "robin.test" });
  assert.match(cookie, /; HttpOnly; SameSite=Strict$/);
  const robin = cookie.split(";")[0];
  assert.equal((await call("GET", "/api/settings", { as: ROBIN, cookie: robin })).status, 200);
  // The page and the cookie have to agree on who this is.
  assert.equal((await call("GET", "/api/settings", { as: SAM, cookie: robin })).status, 401);
  assert.equal((await call("GET", "/api/settings", { cookie: robin })).status, 401);
  // Only from our own page.
  for (const headers of [{ origin: "https://example.com" }, { origin: "null" }])
    assert.equal((await call("PUT", "/api/dm", { as: ROBIN, cookie: robin, input: { on: true }, headers })).status, 403);
  assert.equal((await fetch(`${origin}/api/dm`, { method: "PUT", headers: { cookie: robin, "x-person": ROBIN }, body: "{}" })).status, 403);
  assert.equal((await call("GET", "/api/admin", { as: ROBIN, cookie: robin })).status, 404);
  assert.equal((await call("GET", "/api/admin", { as: SAM, cookie: await signIn(SAM) })).status, 200);

  const out = await call("DELETE", "/api/session", { cookie: robin });
  assert.match(out.cookie, /=; .*Max-Age=0/);
  assert.equal((await call("GET", "/api/settings", { as: ROBIN, cookie: robin })).status, 401);
});

test("the made-up sign-in and test controls aren't there", async (t) => {
  const { call } = await app(t);
  for (const path of ["/test/state", "/pretend.js", "/public/pretend.js", "/agents", "/api/agents"])
    assert.equal((await call("GET", path)).status, 404, path);
  for (const path of ["/test/clock", "/test/start-over", "/test/asleep", "/test/real-time", "/mcp"])
    assert.equal((await call("POST", path)).status, 404, path);
  assert.equal((await call("GET", "/api/settings", { headers: { authorization: `Pretend ${ROBIN}` } })).status, 401);
});

test("only invited people can sign in, and an invitation can be taken back", async (t) => {
  const invited = new Set([ROBIN]);
  const { call, token, signIn } = await app(t, { invited });
  assert.deepEqual((await call("POST", "/api/sign-in", { input: { who: "robin.test" } })).body, { did: ROBIN });
  assert.equal((await call("POST", "/api/session", { input: { token: await token(SAM) } })).status, 403);
  const robin = await signIn(ROBIN);
  invited.clear();
  assert.equal((await call("GET", "/api/settings", { as: ROBIN, cookie: robin })).status, 403);
});

test("everyone who isn't invited gets exactly the same answer, whether or not they exist", async (t) => {
  const stranger = "did:plc:" + "c4".repeat(12);
  const pages = {
    "https://stranger.example.com/.well-known/atproto-did": () => new Response(stranger),
    "https://broken.example.com/.well-known/atproto-did": () => new Response("Broken", { status: 500 }),
    "https://moved.example.com/.well-known/atproto-did": () => { throw new TypeError("redirected"); },
    "https://silent.example.com/.well-known/atproto-did": () => { throw new DOMException("Too slow", "TimeoutError"); },
    "https://endless.example.com/.well-known/atproto-did": () => new Response("x".repeat(70_000)),
    "https://nonsense.example.com/.well-known/atproto-did": () => new Response("<html>"),
  };
  const real = createIdentity({ fetch: async (url) => (pages[url] ?? (() => new Response("", { status: 404 })))() });
  const { identity, token, origin } = await app(t, { invited: new Set([ROBIN]) });
  const refused = async (path, input) => {
    const res = await fetch(origin + path, { method: "POST", headers: { origin }, body: JSON.stringify(input) });
    const headers = [...res.headers].filter(([name]) => name !== "date");
    return { status: res.status, words: res.statusText, headers, body: await res.text() };
  };
  const unfound = identity.find;
  identity.find = real.find;
  const first = await refused("/api/sign-in", { who: "stranger.example.com" });
  assert.equal(first.status, 403);
  assert.equal(JSON.parse(first.body).error, "NotInvited");
  for (const who of [
    "nobody.example.com", ...["broken", "moved", "silent", "endless", "nonsense"].map((name) => `${name}.example.com`),
    stranger, "did:plc:" + "d5".repeat(12), "did:web:nobody.example.com", "did:plc:short", "did:key:zMadeUp",
    "not a handle", "localhost", "10.0.0.1", "", undefined, null, 7, {}, ["robin.test"],
  ]) assert.deepEqual(await refused("/api/sign-in", { who }), first, `${JSON.stringify(who)}`);
  // And again after they've been to their host.
  assert.deepEqual(await refused("/api/session", { token: await token(SAM) }), first);
  identity.find = unfound;
  assert.equal((await refused("/api/sign-in", { who: "robin.test" })).status, 200);
});

test("once it's open to everyone, a handle we can't find gets its own answer", async () => {
  const { identity, sessions } = await setup();
  const { routes } = createRealSignIn({ origin: "https://talksoon.at", service: SERVICE, identity, invited: new Set(), everyone: true, sessions });
  const request = new Request("https://talksoon.at/api/sign-in", { method: "POST", headers: { origin: "https://talksoon.at" } });
  assert.deepEqual(await routes["POST /api/sign-in"](request, { who: "sam.test" }), { value: { did: SAM } });
  await assert.rejects(routes["POST /api/sign-in"](request, { who: "typo.test" }), { status: 404, code: "NotFound" });
});

test("a new address, turning delivery on and deleting need a new proof, for the same person", async (t) => {
  const { call, token, signIn, sessions } = await app(t);
  const cookie = await signIn(ROBIN);
  const as = (proof) => ({ as: ROBIN, cookie, headers: proof && { "x-sign-in-proof": proof } });
  const email = { input: { email: "robin@example.test" } };
  assert.equal((await call("PUT", "/api/email", { ...as(), ...email })).status, 401);
  assert.equal((await call("PUT", "/api/email", { ...as(await token(SAM)), ...email })).status, 401);
  const proof = await token();
  assert.equal((await call("PUT", "/api/email", { ...as(proof), ...email })).status, 200);
  assert.equal((await call("PUT", "/api/email", { ...as(proof), ...email })).status, 401);
  // Turning things off is always easy.
  assert.equal((await call("PUT", "/api/delivery", { ...as(), input: { on: false } })).status, 200);
  assert.equal((await call("PUT", "/api/delivery", { ...as(), input: { on: true } })).status, 401);
  assert.equal((await call("PUT", "/api/delivery", { ...as(), input: {} })).status, 401);

  assert.equal((await call("DELETE", "/api/me", as())).status, 401);
  const other = await signIn(ROBIN);
  const sams = await signIn(SAM);
  assert.equal((await call("DELETE", "/api/me", as(await token()))).status, 200);
  for (const old of [cookie, other]) assert.equal(sessions.who(old.split("=")[1]), undefined);
  assert.equal(sessions.who(sams.split("=")[1]), SAM);
});

test("online, the cookie is locked to our https address and the details are public", async () => {
  const { sessions, identity, token } = await setup();
  const online = createRealSignIn({ origin: "https://talksoon.at", service: SERVICE, identity, invited: new Set([ROBIN]), sessions });
  const request = new Request("https://talksoon.at/api/session", { method: "POST", headers: { origin: "https://talksoon.at" } });
  const { headers } = await online.routes["POST /api/session"](request, { token: await token() });
  assert.match(headers["set-cookie"], /^__Host-talksoon=[\w-]{43}; Path=\/; .*; Secure$/);
  assert.equal(online.documents["/oauth/client-metadata.json"].client_id, "https://talksoon.at/oauth/client-metadata.json");
  for (const origin of ["http://talksoon.at", "http://localhost:4362", "https://talksoon.at/"])
    assert.throws(() => createRealSignIn({ origin, service: SERVICE, identity, invited: new Set(), sessions }), origin);
});

test("looking someone up only goes to public addresses, stays small, and won't be sent elsewhere", async () => {
  const asked = [];
  const doc = { id: ROBIN, alsoKnownAs: ["at://robin.example.com"], verificationMethod: [{ id: `${ROBIN}#atproto`, type: "Multikey", controller: ROBIN, publicKeyMultibase: "zMadeUp" }] };
  const pages = { [`https://plc.directory/${ROBIN}`]: JSON.stringify(doc), "https://robin.example.com/.well-known/atproto-did": `${ROBIN}\n` };
  const fetch = async (url, options) => {
    asked.push(url);
    assert.equal(options.redirect, "error");
    return pages[url] ? new Response(pages[url]) : new Response("", { status: url.includes("moved") ? 302 : 404 });
  };
  const identity = createIdentity({ fetch });
  assert.equal(await identity.find(" @Robin.Example.com "), ROBIN);
  assert.deepEqual(await identity.person(ROBIN), { key: "did:key:zMadeUp", handle: "robin.example.com" });
  asked.length = 0;
  for (const who of ["localhost", "127.0.0.1", "10.0.0.1", "router.local", "app.internal", "a.com:8080", "a.com/x", "user@a.com", "[::1]", "", undefined, "did:key:zMadeUp"])
    assert.equal(await identity.find(who), null, who);
  for (const did of ["did:web:localhost", "did:web:127.0.0.1", "did:web:a.com%3A8080", "did:web:a.com:path", "did:web:x.internal", "did:plc:short"])
    await assert.rejects(identity.person(did), undefined, did);
  assert.deepEqual(asked, []);
  assert.equal(await identity.find("moved.example.com"), null);
  // Someone else's handle isn't shown as theirs.
  pages["https://robin.example.com/.well-known/atproto-did"] = SAM;
  assert.equal((await identity.person(ROBIN)).handle, null);
  pages[`https://plc.directory/${ROBIN}`] = JSON.stringify({ ...doc, id: SAM });
  await assert.rejects(identity.person(ROBIN), /Wrong DID/);
  pages[`https://plc.directory/${ROBIN}`] = " ".repeat(70_000);
  await assert.rejects(identity.person(ROBIN), /too large/);
});

test("with another office's ledger, nobody can sign in, and the page still loads", async (t) => {
  const { ledger } = openLocalLedger({ now: () => Date.parse("2026-12-31T20:00:00Z") });
  ledger.meet("another office");
  const { call, token } = await app(t, { ledger });
  for (const [method, path, input] of [["POST", "/api/sign-in", { who: "robin.test" }], ["POST", "/api/session", { token: await token() }], ["GET", "/api/settings"]]) {
    const { status, body, cookie } = await call(method, path, { input, as: ROBIN });
    assert.deepEqual([status, cookie], [503, null], path);
    assert.match(body.message, /closed while we fix something/);
  }
  assert.equal((await call("GET", "/")).status, 200);
});

test("only an admin can connect the account our DMs come from, and each time with a new proof", async (t) => {
  const did = "did:plc:" + "d5".repeat(12);
  const document = { client_id: "https://talk.example.com/oauth/dm-client-metadata.json" };
  const asked = [];
  let connected = false;
  const admins = new Set([SAM]);
  const { call, signIn, token, db, clock } = await app(t, { admins, dmAccount: {
    did, documents: { "/oauth/dm-client-metadata.json": document },
    status: () => ({ connected, renewed: connected ? 5 : null }),
    connect: async () => (asked.push("connect"), "https://host.example.com/authorize"),
    finish: async (answer, allowed) => {
      asked.push(answer);
      assert.equal(allowed(), true);
      if (answer.code === "late") {
        admins.delete(SAM);
        assert.equal(allowed(), false, "it can ask again, right before it saves");
        admins.add(SAM);
      }
      if (answer.code !== "yes") throw Object.assign(new Error("Connecting didn't finish. Try again."), { status: 409, code: "NotFinished" });
      connected = true;
    },
  } });
  const people = { [ROBIN]: await signIn(ROBIN), [SAM]: await signIn(SAM) };
  const as = async (who, method, path, { proof, ...more } = {}) =>
    call(method, `/api/admin${path}`, { as: who, cookie: people[who], ...more, headers: { ...(proof && { "x-sign-in-proof": await token(proof) }), ...more.headers } });
  const CONNECT = ["POST", "/dm-account/connect"], FINISH = ["POST", "/dm-account/finish"];

  for (const [method, path] of [CONNECT, FINISH]) {
    assert.equal((await as(ROBIN, method, path, { proof: ROBIN })).status, 404, path);
    assert.equal((await call(method, `/api/admin${path}`, {})).status, 404, path);
    assert.equal((await as(SAM, method, path, { proof: SAM, headers: { origin: "https://elsewhere.example" } })).status, 403, path);
  }
  for (const [method, path] of [CONNECT, FINISH])
    for (const proof of [undefined, ROBIN]) assert.equal((await as(SAM, method, path, { proof })).status, 401, path);
  assert.deepEqual(asked, [], "none of those reached the account");

  const waiting = (reason) => db.run("INSERT OR REPLACE INTO waits (channel, until, reason) VALUES ('dm', ?, ?)", clock.now() + 60_000, reason);
  waiting("NotConnected");
  assert.deepEqual((await as(SAM, ...CONNECT, { proof: SAM })).body, { url: "https://host.example.com/authorize" });
  const wrong = await as(SAM, ...FINISH, { proof: SAM, input: { state: "s", code: "no" } });
  assert.deepEqual([wrong.status, wrong.body.message], [409, "Connecting didn't finish. Try again."]);
  let seen = (await as(SAM, "GET", "")).body;
  assert.deepEqual(seen.dmAccount, { did, connected: false, renewed: null });
  assert.equal(seen.waits[0].reason, "NotConnected");
  assert.equal((await as(SAM, ...FINISH, { proof: SAM, input: { state: "s", iss: "i", code: "yes" } })).status, 200);
  assert.deepEqual(asked.at(-1), { state: "s", iss: "i", code: "yes" });
  seen = (await as(SAM, "GET", "")).body;
  assert.deepEqual([seen.dmAccount.connected, seen.waits], [true, []], "DMs that waited for it can go");
  await as(SAM, ...FINISH, { proof: SAM, input: { code: "late" } });
  assert.equal(asked.at(-1).code, "late");
  // Bluesky asked us to slow down. Connecting again doesn't change that.
  waiting("SlowDown");
  await as(SAM, ...FINISH, { proof: SAM, input: { code: "yes" } });
  assert.equal((await as(SAM, "GET", "")).body.waits[0].reason, "SlowDown");
  // There's no way to disconnect it from here. Pausing DMs is enough.
  assert.equal((await as(SAM, "DELETE", "/dm-account", { proof: SAM })).status, 404);
  assert.equal(connected, true);

  // The account's host reads this without signing in.
  assert.deepEqual((await call("GET", "/oauth/dm-client-metadata.json")).body, document);
});

test("a site without DMs has nothing to connect", async (t) => {
  const { call, signIn, token } = await app(t);
  const cookie = await signIn(SAM);
  assert.ok(!("dmAccount" in (await call("GET", "/api/admin", { as: SAM, cookie })).body));
  for (const [method, path] of [["POST", "/connect"], ["POST", "/finish"], ["DELETE", ""]])
    assert.equal((await call(method, `/api/admin/dm-account${path}`, { as: SAM, cookie, headers: { "x-sign-in-proof": await token(SAM) } })).status, 404);
  assert.equal((await call("GET", "/oauth/dm-client-metadata.json")).status, 404);
});
