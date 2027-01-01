import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createCloudflareLogin } from "../src/cloudflare-login.js";
import { createApp } from "../src/handler.js";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { ADMIN, PEOPLE } from "../src/people.js";
import { createPretendSignIn } from "../src/pretend.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";

// A made-up team, with keys made for each run. Nothing here reaches Cloudflare.
const ADMIN_LOGIN = "a1".repeat(32);
const SITE_LOGIN = "b2".repeat(32);
const TEAM = "https://made-up.cloudflareaccess.com";
const ADMIN_PATHS = ["/admin", "/api/admin", "/api/admin/", "/api/admin/test", "/api/admin/anything/else"];
const PUBLIC_PATHS = ["/.well-known/did.json", "/oauth/client-metadata.json", "/oauth/dm-client-metadata.json"];
const KIND = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const makeKey = async (kid) => {
  const pair = await crypto.subtle.generateKey({ ...KIND, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"]);
  return { kid, pair, jwk: { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid, use: "sig" } };
};
const [ours, next, theirs] = await Promise.all([makeKey("one"), makeKey("two"), makeKey("one")]);

function setup(settings = {}) {
  const s = { now: Date.parse("2027-01-04T20:00:00Z"), keys: [ours.jwk], asked: [], answer: null };
  const fetch = async (url, init) => {
    s.asked.push([url, init.redirect]);
    return s.answer ? s.answer() : Response.json({ keys: s.keys });
  };
  s.allows = createCloudflareLogin({
    site: "practice", team: "made-up", adminLogin: ADMIN_LOGIN, siteLogin: SITE_LOGIN, fetch, now: () => s.now, ...settings });
  s.token = async (login, change = {}, { key = ours, head = {} } = {}) => {
    const at = Math.floor(s.now / 1000);
    const text = `${part({ alg: "RS256", kid: key.kid, typ: "JWT", ...head })}.${part({
      aud: [login], iss: TEAM, type: "app", sub: "made-up-person", email: "robin@example.test", iat: at, nbf: at, exp: at + 900, ...change })}`;
    return `${text}.${Buffer.from(await crypto.subtle.sign(KIND, key.pair.privateKey, new TextEncoder().encode(text))).toString("base64url")}`;
  };
  s.ask = (path, token, method = "GET") =>
    s.allows(new Request(`https://talksoon.at${path}`, { method, headers: token === undefined ? {} : { "cf-access-jwt-assertion": token } }));
  return s;
}

test("Admin's login opens Admin, the site's login opens the rest, and neither stands in for the other", async () => {
  for (const site of ["practice", "staging"]) {
    const { ask, token } = setup({ site });
    const [admin, whole] = [await token(ADMIN_LOGIN), await token(SITE_LOGIN)];
    for (const path of ADMIN_PATHS.filter((p) => p !== "/api/admin/"))
      assert.deepEqual([await ask(path, admin), await ask(path, whole), await ask(path)], [true, false, false], path);
    for (const path of ["/", "/app.js", "/api/settings", "/api/sign-in", "/health", "/mcp", "/administrator", "/api/administrator", "/admin.js"])
      assert.deepEqual([await ask(path, whole), await ask(path, admin), await ask(path)], [true, false, false], path);
  }
});

test("the unsubscribe link works without the site's login, to open and to use", async () => {
  const { ask } = setup();
  for (const method of ["GET", "POST"])
    for (const path of ["/unsubscribe", "/unsubscribe?t=made-up"]) assert.equal(await ask(path, undefined, method), true, `${method} ${path}`);
  for (const method of ["PUT", "DELETE", "HEAD", "OPTIONS", "PATCH"]) assert.equal(await ask("/unsubscribe", undefined, method), false, method);
  for (const near of ["/unsubscribe/", "/unsubscribex", "/x/unsubscribe", "//unsubscribe", "/Unsubscribe", "/%75nsubscribe", "/unsubscribe/more", "/unsubscribe;x"])
    for (const method of ["GET", "POST"]) assert.equal(await ask(near, undefined, method), false, near);
});

test("only three other exact paths skip the site's login, and only to be read", async () => {
  const { ask } = setup();
  for (const path of PUBLIC_PATHS) {
    assert.equal(await ask(path), true, path);
    assert.equal(await ask(`${path}?a=b`), true, path);
    for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS"]) assert.equal(await ask(path, undefined, method), false, `${method} ${path}`);
    for (const near of [`${path}/`, `${path}x`, `/x${path}`, `/${path}`, path.toUpperCase(), path.replace(".json", "%2ejson"), `${path}/more`, `${path};x`, `${path}%00`])
      assert.equal(await ask(near), false, near);
  }
});

test("on the live site, only Admin needs a login", async () => {
  const { ask, token } = setup({ site: "live", siteLogin: undefined });
  for (const path of ["/", "/app.js", "/api/settings", "/health", ...PUBLIC_PATHS]) assert.equal(await ask(path), true, path);
  for (const path of ADMIN_PATHS) assert.equal(await ask(path), false, path);
  assert.equal(await ask("/admin", await token(ADMIN_LOGIN)), true);
  assert.equal(await ask("/admin", await token(SITE_LOGIN)), false);
});

test("an unknown site answers nothing at all", async () => {
  for (const site of [undefined, "", "Live", "live ", "production", "toString", "__proto__", null, ["live"].concat("x")]) {
    const { ask, token } = setup({ site });
    for (const path of ["/", "/admin", "/health", ...PUBLIC_PATHS])
      for (const login of [ADMIN_LOGIN, SITE_LOGIN]) assert.equal(await ask(path, await token(login)), false, `${site} ${path}`);
  }
});

test("a login that isn't set up closes what's behind it", async () => {
  const placeholder = "<the Admin login's ID>";
  for (const settings of [
    { adminLogin: undefined }, { adminLogin: "" }, { adminLogin: placeholder }, { adminLogin: ADMIN_LOGIN.slice(1) },
    { team: undefined }, { team: "" }, { team: "<Cloudflare team name>" }, { team: "made-up.example.com/" }, { team: "Made-Up" },
    { adminLogin: SITE_LOGIN },
  ]) {
    const { ask, token } = setup(settings);
    for (const login of [ADMIN_LOGIN, SITE_LOGIN, settings.adminLogin]) assert.equal(await ask("/admin", await token(login)), false, JSON.stringify(settings));
  }
  const { ask, token } = setup({ siteLogin: undefined });
  for (const login of [SITE_LOGIN, undefined]) assert.equal(await ask("/", await token(login)), false);
});

test("a token that's wrong in any way is refused", async () => {
  const { ask, token, now } = setup();
  const at = now / 1000;
  const good = await token(ADMIN_LOGIN);
  const [head, body, signature] = good.split(".");
  const wrong = {
    "from another team": token(ADMIN_LOGIN, { iss: "https://someone-else.cloudflareaccess.com" }),
    "from no team": token(ADMIN_LOGIN, { iss: undefined }),
    "from nearly our team": token(ADMIN_LOGIN, { iss: `${TEAM}/` }),
    "for no login": token(ADMIN_LOGIN, { aud: undefined }),
    "for both logins": token(ADMIN_LOGIN, { aud: [ADMIN_LOGIN, SITE_LOGIN] }),
    "for a login inside some text": token(ADMIN_LOGIN, { aud: `${ADMIN_LOGIN}x` }),
    "just ended": token(ADMIN_LOGIN, { exp: at }),
    "with no end": token(ADMIN_LOGIN, { exp: undefined }),
    "with words for its end": token(ADMIN_LOGIN, { exp: `${at + 900}` }),
    "not started": token(ADMIN_LOGIN, { nbf: at + 60 }),
    "with no start": token(ADMIN_LOGIN, { nbf: undefined }),
    "made in the future": token(ADMIN_LOGIN, { iat: at + 60 }),
    "for signing in to the team": token(ADMIN_LOGIN, { type: "org" }),
    "for a program": token(ADMIN_LOGIN, { sub: "", common_name: "made-up.access" }),
    "signed by someone else": token(ADMIN_LOGIN, {}, { key: theirs }),
    "signed with an unknown key": token(ADMIN_LOGIN, {}, { key: next }),
    "with no key named": token(ADMIN_LOGIN, {}, { head: { kid: undefined } }),
    "saying it isn't signed": token(ADMIN_LOGIN, {}, { head: { alg: "none" } }),
    "saying it's signed another way": token(ADMIN_LOGIN, {}, { head: { alg: "HS256" } }),
    "with rules we don't know": token(ADMIN_LOGIN, {}, { head: { crit: ["made-up"] } }),
    "not signed": `${head}.${body}.`,
    "with changed words": `${head}.${part({ ...JSON.parse(Buffer.from(body, "base64url")), email: "sam@example.test" })}.${signature}`,
    "with an extra part": `${good}.extra`,
    "sent twice": `${good}, ${good}`,
    "a word": "yes", "three words": "a.b.c", "empty parts": "..", nulls: `${part(null)}.${part(null)}.`, blank: "",
  };
  for (const [what, value] of Object.entries(wrong)) assert.equal(await ask("/admin", await value), false, what);
  assert.equal(await ask("/admin", good), true);
});

test("only Cloudflare's header counts, not the cookie the browser sends", async () => {
  const { allows, token } = setup();
  const good = await token(ADMIN_LOGIN);
  for (const headers of [{ cookie: `CF_Authorization=${good}` }, { authorization: `Bearer ${good}` }, { "x-cf-access-jwt-assertion": good }])
    assert.equal(await allows(new Request("https://talksoon.at/admin", { headers })), false);
});

test("keys are kept for an hour, and a new one is found when Cloudflare changes them", async () => {
  const s = setup();
  const ask = async (key) => s.ask("/admin", await s.token(ADMIN_LOGIN, {}, { key }));
  assert.equal(await ask(ours), true);
  assert.equal(await ask(ours), true);
  assert.deepEqual(s.asked, [[`${TEAM}/cdn-cgi/access/certs`, "error"]]);
  // Made-up key names can't make us ask over and over.
  for (let i = 0; i < 5; i++) assert.equal(await ask(next), false);
  assert.equal(s.asked.length, 1);
  s.keys = [next.jwk, ours.jwk];
  s.now += 60_000;
  assert.deepEqual([await ask(next), await ask(ours)], [true, true]);
  assert.equal(s.asked.length, 2);
  // One that's been taken away stops working within the hour.
  s.keys = [next.jwk];
  s.now += 60 * 60_000;
  assert.deepEqual([await ask(ours), await ask(next)], [false, true]);
});

test("without Cloudflare's keys, everything behind a login is closed, and it opens again by itself", async () => {
  const s = setup();
  for (const answer of [
    () => { throw new TypeError("no connection"); },
    () => new Response("Busy", { status: 503 }),
    () => new Response("<html>"),
    () => Response.json({}),
    () => Response.json({ keys: [], public_certs: [] }),
  ]) {
    s.answer = answer;
    s.now += 2 * 60 * 60_000;
    assert.equal(await s.ask("/admin", await s.token(ADMIN_LOGIN)), false);
    assert.equal(await s.ask("/", await s.token(SITE_LOGIN)), false);
    assert.equal(await s.ask(PUBLIC_PATHS[0]), true);
  }
  s.answer = null;
  s.now += 60_000;
  assert.equal(await s.ask("/admin", await s.token(ADMIN_LOGIN)), true);
});

test("while Cloudflare's keys can't be fetched, we ask again only every few seconds", async () => {
  const s = setup();
  const good = await s.token(ADMIN_LOGIN);
  const ask = () => s.ask("/admin", good);
  const many = async () => assert.deepEqual(await Promise.all(Array.from({ length: 50 }, ask)), Array(50).fill(false));
  s.answer = () => new Response("Busy", { status: 503 });
  assert.equal(await ask(), false);
  for (let i = 0; i < 50; i++) assert.equal(await ask(), false);
  assert.equal(s.asked.length, 1);
  s.now += 4999;
  await many();
  assert.equal(s.asked.length, 1);
  // Then once more, even if many arrive together.
  s.now += 1;
  await many();
  assert.equal(s.asked.length, 2);
  // Working again: refused until the pause is over, then open.
  s.answer = null;
  assert.equal(await ask(), false);
  s.now += 5000;
  assert.equal(await ask(), true);
  assert.equal(await ask(), true);
  assert.equal(s.asked.length, 3);
});

test("once the keys have been fetched again, an old failure doesn't refuse anyone", async () => {
  const s = setup();
  s.answer = () => new Response("Busy", { status: 503 });
  assert.equal(await s.ask("/admin", await s.token(ADMIN_LOGIN)), false);
  s.answer = null;
  s.now += 5000;
  assert.equal(await s.ask("/admin", await s.token(ADMIN_LOGIN)), true);
  // The keys are an hour old, so these arrive while they're being fetched again.
  s.now += 3_600_000;
  const good = await s.token(ADMIN_LOGIN);
  assert.deepEqual(await Promise.all(Array.from({ length: 5 }, () => s.ask("/admin", good))), Array(5).fill(true));
});

test("a token naming a key we don't have can't close the page to everyone else", async () => {
  const s = setup();
  const good = await s.token(ADMIN_LOGIN);
  assert.equal(await s.ask("/admin", good), true);
  s.answer = () => new Response("Busy", { status: 503 });
  s.now += 60_000;
  for (let i = 0; i < 5; i++) assert.equal(await s.ask("/admin", await s.token(ADMIN_LOGIN, {}, { key: next })), false);
  assert.equal(s.asked.length, 2);
  assert.equal(await s.ask("/admin", good), true);
});

test("several requests at once all get in, even the first ones", async () => {
  const s = setup();
  const good = await s.token(ADMIN_LOGIN);
  assert.deepEqual(await Promise.all(Array.from({ length: 5 }, () => s.ask("/admin", good))), Array(5).fill(true));
});

// The whole app behind the login.
function app(t, settings) {
  const s = setup(settings);
  const reminders = createReminders({ startOn: true, ledger: openLocalLedger({ now: () => s.now }).ledger,
    db: openDatabase(), now: () => s.now, senders: createFakeSenders({ people: PEOPLE, now: () => s.now }), appUrl: "https://talksoon.at", keyed: () => "made-up" });
  t.after(() => reminders.close());
  const handle = createApp({
    reminders, signIn: createPretendSignIn(PEOPLE), admins: new Set([ADMIN]), clock: { now: () => s.now }, hostUrl: "https://host.test",
    read: (file) => readFile(new URL(`../${file}`, import.meta.url)), ...("allows" in settings ? settings : { allows: s.allows }) });
  s.send = async (path, { did, token, method = "GET", input, host = "talksoon.at" } = {}) => {
    const res = await handle(new Request(`https://${host}${path}`, {
      method,
      headers: { host, ...(did && { authorization: `Pretend ${did}` }), ...(token && { "cf-access-jwt-assertion": token }) },
      ...(method !== "GET" && { body: JSON.stringify(input ?? {}) }),
    }), [host]);
    return { status: res.status, headers: [...res.headers], text: await res.text() };
  };
  return s;
}

test("Admin needs the login, our own sign-in and a place on the list, or it doesn't exist", async (t) => {
  for (const site of ["live", "practice"]) {
    const { send, token } = app(t, { site });
    const [admin, whole] = [await token(ADMIN_LOGIN), await token(SITE_LOGIN)];
    const nowhere = await send("/nothing-here", { token: whole });
    assert.equal(nowhere.status, 404);
    for (const [path, method] of [["/api/admin"], ["/api/admin/test", "POST"], ["/api/admin/test", "DELETE"]])
      for (const who of [{ did: ADMIN }, { did: ADMIN, token: whole }, { did: PEOPLE[0].did, token: admin }, { token: admin }, {}])
        assert.deepEqual(await send(path, { ...who, method }), nowhere, `${site} ${method} ${path}`);
    for (const who of [{}, { token: whole }, { did: ADMIN }]) assert.deepEqual(await send("/admin", who), nowhere);
    assert.equal((await send("/api/admin", { did: ADMIN, token: admin })).status, 200);
    assert.match((await send("/admin", { token: admin })).text, /<title>Talk Soon/);
  }
});

test("no other way of writing Admin's address reaches it", async (t) => {
  const page = (text) => text.includes("<title>Talk Soon") || text.includes("totals");
  const { send, token } = app(t, { site: "live" });
  const [admin, whole] = [await token(ADMIN_LOGIN), await token(SITE_LOGIN)];
  const spellings = [
    "/Admin", "/ADMIN", "/%61dmin", "/%2561dmin", "/admin%2f", "/admin/", "/admin//", "//admin", "///admin", "/admin;x", "/admin%00", "/admin%20",
    "/admin.", "/admin.html", "/x%2f..%2fadmin", "/\uff41dmin", "/adm\u0131n",
    "/api//admin", "//api/admin", "/API/admin", "/api/Admin", "/api%2fadmin", "/api/%61dmin", "/api/admin/", "/api/admin//test", "/api;x/admin", "/api/x%2f..%2fadmin",
  ];
  for (const path of spellings)
    for (const proof of [undefined, whole, admin]) {
      const { status, text } = await send(path, { did: ADMIN, token: proof });
      assert.deepEqual([status, page(text)], [404, false], path);
    }
  // These are Admin's address by the time anything reads them, so they need its login.
  for (const path of ["/x/../admin", "/./admin", "/%2e/admin", "/x/%2e%2e/admin", "/x\\..\\admin", "\\admin", "/ad\tmin", "/admin?x", "/admin?/../", "/admin#x",
    "/.well-known/did.json/../../admin", "/x/../api/admin", "/api/x/%2E%2E/admin", "/api/./admin?a=/b"])
    for (const proof of [undefined, whole]) assert.equal((await send(path, { did: ADMIN, token: proof })).status, 404, path);
});

test("practice shows a stranger nothing but those paths", async (t) => {
  const { send, token } = app(t, { site: "practice" });
  const nowhere = await send("/nothing-here", { token: await token(SITE_LOGIN) });
  for (const path of ["/", "/app.js", "/api/settings", "/health", "/llms.txt", "/mcp", "/nothing-here", "/admin"])
    for (const method of ["GET", "POST"]) assert.deepEqual(await send(path, { did: ADMIN, method }), nowhere, `${method} ${path}`);
  assert.equal((await send("/", { token: await token(SITE_LOGIN) })).status, 200);
});

test("every address we answer is written the plain way, so the login can't hide it", async () => {
  const { ask, token } = setup();
  const source = ["handler", "real-sign-in", "pretend", "agent-guide"].map((n) => readFileSync(new URL(`../src/${n}.js`, import.meta.url), "utf8")).join("\n");
  const found = [...source.matchAll(/["`](?:(?:GET|POST|PUT|DELETE) |)(\/[\w./-]+)["`]/g)].map(([, path]) => path);
  assert.ok(found.length > 30 && found.includes("/admin") && found.includes("/api/admin/test"));
  const [admin, whole] = [await token(ADMIN_LOGIN), await token(SITE_LOGIN)];
  for (const path of found) assert.ok((await ask(path, whole)) || (await ask(path, admin)), path);
});

test("with no login given, only this computer gets an answer", async (t) => {
  const { send } = app(t, { allows: undefined });
  for (const host of ["talksoon.at", "localhost.talksoon.at", "127.0.0.1.example.com", "talksoon.at:80"])
    for (const path of ["/", "/admin", "/api/admin"]) assert.equal((await send(path, { did: ADMIN, host })).status, 404, `${host}${path}`);
  for (const host of ["localhost:4310", "127.0.0.1:4310"])
    for (const path of ["/", "/admin", "/api/admin"]) assert.equal((await send(path, { did: ADMIN, host })).status, 200, `${host}${path}`);
  assert.equal((await send("/api/admin", { did: PEOPLE[0].did, host: "localhost:4310" })).status, 404);
});
