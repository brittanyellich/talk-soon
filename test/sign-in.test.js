import assert from "node:assert/strict";
import test from "node:test";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import { createIdentity } from "../src/identity.js";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { createOpening } from "../src/opening.js";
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
  const reminders = createReminders({ startOn: true, deleted: (did) => sessions.closeAll(did), ledger: ledger ?? openLocalLedger({ now: clock.now }).ledger, db, now: clock.now, senders: createFakeSenders({ people: [], now: clock.now }), appUrl: "http://127.0.0.1:1" });
  const sessions = createSessions({ db, now: clock.now, service: SERVICE, identity });
  let id = 0;
  const token = (did = ROBIN, change = {}, { key = keys[did], head } = {}) => {
    const seconds = Math.floor(now / 1000);
    return sign(key, { iss: did, aud: SERVICE, lxm: SIGN_IN_METHOD, iat: seconds, exp: seconds + 60, jti: `made-up-id-${"0".repeat(10)}${++id}`, ...change }, head);
  };
  const opening = (more) => createOpening({ db, now: clock.now, people: new Set(), keyed: (label, did) => `${label} ${did}`, ...more });
  return { db, reminders, sessions, opening, identity, clock, keys, token, later: (ms) => (now += ms) };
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
async function app(t, { invited = new Set([ROBIN, SAM]), setting, admins = new Set([SAM]), ledger, dmAccount, limits = { request() {}, account() {} } } = {}) {
  const parts = await setup(t, { ledger });
  const origin = `http://127.0.0.1:${++port}`;
  const server = await startApp({
    reminders: parts.reminders, admins, clock: parts.clock, port, dmAccount,
    ...(limits && { limits }), // Most of these sign in more often than people do.
    signIn: createRealSignIn({ origin, service: SERVICE, identity: parts.identity, opening: parts.opening({ people: invited, setting }), sessions: parts.sessions }),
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
  invited.add(SAM); // An admin.
  const sam = await signIn(SAM);
  assert.equal((await call("GET", "/api/admin", { as: SAM, cookie: sam })).status, 200);
  invited.clear();
  assert.equal((await call("GET", "/api/admin", { as: SAM, cookie: sam })).status, 404);
  assert.equal((await call("PUT", "/api/delivery", { as: ROBIN, cookie: robin, input: { on: true } })).status, 403);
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
  assert.equal(JSON.parse(first.body).error, "NotOpen");
  for (const who of [
    "nobody.example.com", ...["broken", "moved", "silent", "endless", "nonsense"].map((name) => `${name}.example.com`),
    stranger, "did:plc:" + "d5".repeat(12), "did:web:nobody.example.com", "did:plc:short", "did:key:zMadeUp",
    "10.0.0.1", ["robin.test"],
  ]) assert.deepEqual(await refused("/api/sign-in", { who }), first, `${JSON.stringify(who)}`);
  // What can't be a whole handle isn't looked up, so this says nothing about anyone.
  const notOne = await refused("/api/sign-in", { who: "robin" });
  assert.deepEqual([notOne.status, JSON.parse(notOne.body).message], [400, "Type your full handle, like name.bsky.social."]);
  for (const who of ["sam", "@robin", "not a handle", "localhost", "robin@example.com", "@robin@example.com", "", undefined, null, 7, {}])
    assert.deepEqual(await refused("/api/sign-in", { who }), notOne, `${JSON.stringify(who)}`);
  // And again after they've been to their host.
  assert.deepEqual(await refused("/api/session", { token: await token(SAM) }), first);
  identity.find = unfound;
  assert.equal((await refused("/api/sign-in", { who: "robin.test" })).status, 200);
});

test("once it's open to everyone, a handle we can't find gets its own answer", async () => {
  const { identity, sessions, opening } = await setup();
  const { routes } = createRealSignIn({ origin: "https://talksoon.at", service: SERVICE, identity, opening: opening({ setting: () => "yes" }), sessions });
  const request = new Request("https://talksoon.at/api/sign-in", { method: "POST", headers: { origin: "https://talksoon.at" } });
  assert.deepEqual(await routes["POST /api/sign-in"](request, { who: "sam.test" }), { value: { did: SAM } });
  await assert.rejects(routes["POST /api/sign-in"](request, { who: "typo.test" }), { status: 404, code: "NotFound" });
});

test("a pasted handle works with what some apps put around it", async (t) => {
  const { call } = await app(t);
  for (const who of ["\u2068@robin.test\u2069", "\u202a@robin.test\u202c", "@\u200erobin.test\u200b", " robin.test\n", "\ufeffrobin.test"])
    assert.deepEqual((await call("POST", "/api/sign-in", { input: { who } })).body, { did: ROBIN }, JSON.stringify(who));
});

test("when no new people can join, trying handles doesn't say who uses Talk Soon", async (t) => {
  let now = "yes";
  const { call, token, signIn, sessions, identity } = await app(t, { invited: new Set(), setting: () => now });
  const robin = await signIn(ROBIN);
  now = "no new people";
  for (const [who, did] of [["robin.test", ROBIN], ["sam.test", SAM]])
    assert.deepEqual((await call("POST", "/api/sign-in", { input: { who } })).body, { did }, who);
  assert.equal((await call("POST", "/api/sign-in", { input: { who: "typo.test" } })).status, 404);
  // A token that isn't really from them gets the same answer, whoever it names.
  const fake = async (did) => `${(await token(did)).split(".").slice(0, 2).join(".")}.${"A".repeat(86)}`;
  const answers = await Promise.all([ROBIN, SAM].map(async (did) => call("POST", "/api/session", { input: { token: await fake(did) } })));
  assert.deepEqual(answers.map(({ status, body }) => [status, body.error]), [[401, "SignInAgain"], [401, "SignInAgain"]]);
  // Only once we know it's them.
  const { status, body } = await call("POST", "/api/session", { input: { token: await token(SAM) } });
  assert.deepEqual([status, body.error], [403, "NotOpen"]);
  assert.match(body.message, /isn't taking new people/);
  const robins = () => call("GET", "/api/reminders", { as: ROBIN, cookie: robin });
  assert.equal((await robins()).status, 200);
  // Changed while we were looking them up.
  now = "yes";
  const { person } = identity;
  identity.person = async (did) => { now = undefined; return person(did); };
  const late = await call("POST", "/api/session", { input: { token: await token(SAM) } });
  assert.deepEqual([late.status, late.cookie], [403, null]);
  assert.match(late.body.message, /isn't open to everyone/);
  assert.equal((await robins()).status, 403);
  assert.equal(sessions.who(robin.split("=")[1]), ROBIN, "it works again once the setting is back");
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
  const { sessions, identity, token, opening } = await setup();
  const online = createRealSignIn({ origin: "https://talksoon.at", service: SERVICE, identity, opening: opening({ people: new Set([ROBIN]) }), sessions });
  const request = new Request("https://talksoon.at/api/session", { method: "POST", headers: { origin: "https://talksoon.at" } });
  const { headers } = await online.routes["POST /api/session"](request, { token: await token() });
  assert.match(headers["set-cookie"], /^__Host-talksoon=[\w-]{43}; Path=\/; .*; Secure$/);
  // Hosts only show a short name for exactly this address.
  const address = "https://talksoon.at/oauth-client-metadata.json";
  assert.deepEqual(Object.keys(online.documents), ["/oauth-client-metadata.json"]);
  const { client_id, redirect_uris, scope } = online.documents["/oauth-client-metadata.json"];
  assert.deepEqual([client_id, redirect_uris, scope], [address, ["https://talksoon.at/"], scopeFor(SERVICE)]);
  assert.equal((await online.routes["GET /api/sign-in"](request)).value.clientId, address);
  for (const origin of ["http://talksoon.at", "http://localhost:4362", "https://talksoon.at/"])
    assert.throws(() => createRealSignIn({ origin, service: SERVICE, identity, opening: opening(), sessions }), origin);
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

test("signing in over and over is refused before anything is looked up", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() }); // So a new minute can't start partway.
  const { call, identity, signIn, token } = await app(t, { limits: null }); // The usual ones.
  let looked = 0;
  const { find } = identity;
  identity.find = (who) => (looked++, find(who));
  const start = (headers) => call("POST", "/api/sign-in", { input: { who: "robin.test" }, headers });
  for (let i = 0; i < 30; i++) assert.equal((await start()).status, 200);
  // Saying it comes from somewhere else doesn't help.
  for (const headers of [{}, { "cf-connecting-ip": "192.0.2.9" }, { "x-forwarded-for": "192.0.2.9" }]) {
    const { status, body, headers: answer } = await start(headers);
    assert.deepEqual([status, body.error, answer.get("retry-after")], [429, "TooManyTries", "60"]);
  }
  assert.equal(looked, 30);

  // Finishing is counted on its own, and a wrong token counts too.
  const cookie = await signIn(ROBIN);
  for (let i = 0; i < 59; i++) assert.equal((await call("POST", "/api/session", { input: { token: "made-up" } })).status, 401);
  assert.equal((await call("POST", "/api/session", { input: { token: await token() } })).status, 429);
  // Whoever is signed in already can carry on, and sign out.
  assert.equal((await call("GET", "/api/settings", { as: ROBIN, cookie })).status, 200);
  assert.equal((await call("DELETE", "/api/session", { as: ROBIN, cookie })).status, 200);
});

test("one account's limit doesn't stop it turning things off, or anyone else", async (t) => {
  const seen = [];
  const { call, signIn, token } = await app(t, { limits: {
    request() {},
    async account(did, method, path, input) {
      seen.push([did, method, path, input]);
      if (did === ROBIN && input?.on !== false) throw Object.assign(new Error("Too many tries."), { status: 429, code: "TooManyTries", retryAfter: 60 });
    },
  } });
  const people = { [ROBIN]: await signIn(ROBIN), [SAM]: await signIn(SAM) };
  const as = (did, method, path, more) => call(method, path, { as: did, cookie: people[did], ...more });
  const proof = await token(ROBIN);
  const on = await as(ROBIN, "PUT", "/api/delivery", { input: { on: true }, headers: { "x-sign-in-proof": proof } });
  assert.deepEqual([on.status, on.headers.get("retry-after")], [429, "60"]);
  assert.equal((await as(ROBIN, "PUT", "/api/delivery", { input: { on: false } })).status, 200);
  assert.equal((await as(SAM, "GET", "/api/settings")).status, 200);
  assert.deepEqual(seen[0], [ROBIN, "PUT", "/api/delivery", { on: true }]);
  // It was refused before the proof was looked at, so that still works.
  assert.equal((await call("POST", "/api/session", { input: { token: proof } })).status, 200);
  // Nobody is counted until we know who they are.
  const before = seen.length;
  assert.equal((await call("GET", "/api/settings", { as: ROBIN, cookie: "talksoon-test=made-up" })).status, 401);
  assert.equal(seen.length, before);
});

test("Admin is counted too, before a proof is looked at, and only for an admin", async (t) => {
  const seen = [];
  const { call, signIn, token } = await app(t, { dmAccount: { did: SAM, documents: {}, status: () => ({}), connect: async () => "https://host.example.com/" }, limits: {
    request() {},
    async account(did, method, path, input) {
      seen.push([did, method, path, input]);
      if (path.endsWith("/connect") || input.on) throw Object.assign(new Error("Too many tries."), { status: 429, code: "TooManyTries", retryAfter: 60 });
    },
  } });
  const people = { [ROBIN]: await signIn(ROBIN), [SAM]: await signIn(SAM) };
  const turn = (did, on) => call("PUT", "/api/admin/switch", { as: did, cookie: people[did], input: { name: "sending", on } });
  assert.equal((await turn(SAM, true)).status, 429);
  assert.deepEqual(seen, [[SAM, "PUT", "/api/admin/switch", { name: "sending", on: true }]]);
  // Connecting an account needs a new proof.
  const proof = await token(SAM);
  assert.equal((await call("POST", "/api/admin/dm-account/connect", { as: SAM, cookie: people[SAM], headers: { "x-sign-in-proof": proof } })).status, 429);
  // The proof still works, so nothing had looked at it.
  assert.equal((await call("POST", "/api/session", { input: { token: proof } })).status, 200);
  assert.equal((await turn(SAM, false)).status, 200);
  assert.equal((await call("GET", "/api/admin", { as: SAM, cookie: people[SAM] })).status, 200);
  assert.equal(seen.length, 4);
  // Anyone else gets the same answer as before, and isn't counted.
  assert.equal((await turn(ROBIN, true)).status, 404);
  assert.equal(seen.length, 4);
});
