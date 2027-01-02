import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { ACCESS_LASTS, ASK_LASTS, CODE_LASTS, CONNECTION_LASTS, createAgentSignIn, TABLES, UNUSED_LASTS } from "../src/agent-sign-in.js";
import { openDatabase } from "../src/node-database.js";
import { AGENT_ACCESS } from "../src/shared/agent-words.js";

const SITE = "https://talksoon.at";
const AGENT = "https://agent.example/back?from=talk-soon";
const robin = "did:plc:" + "a2".repeat(12);
const sam = "did:plc:" + "b3".repeat(12);
const DAY = 24 * 60 * 60_000;
const HALF_HOUR = 30 * 60_000;
const verifier = () => randomBytes(32).toString("base64url");
const challengeOf = (value) => createHash("sha256").update(value).digest("base64url");

function setup(options = {}) {
  const s = { now: Date.parse("2027-01-04T20:00:00Z"), on: true, closed: false, allowed: new Set([robin, sam]), log: [], started: [], person: { did: robin } };
  s.db = openDatabase();
  s.db.exec(TABLES);
  s.host = {
    start: async (ask) => { s.started.push(ask); return `https://host.example/approve?state=${ask.state}&x="y"`; },
    finish: async () => s.person,
  };
  s.signIn = createAgentSignIn({
    db: s.db, now: () => s.now, origin: SITE, isOn: () => s.on, isClosed: () => s.closed, mayConnect: (did) => s.allowed.has(did),
    host: { start: (...a) => s.host.start(...a), finish: (...a) => s.host.finish(...a) }, log: (line) => s.log.push(line), ...options });
  s.send = async (method, path, { form, json, cookie, origin, body = form ? new URLSearchParams(form).toString() : json && JSON.stringify(json), type = form ? "application/x-www-form-urlencoded" : "application/json" } = {}) => {
    const res = await s.signIn.answer(new Request(SITE + path, { method, body, headers: { ...(body !== undefined && { "content-type": type }), ...(cookie && { cookie }), ...(origin && { origin }) } }));
    if (!res) return null;
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, body: res.headers.get("content-type") === "application/json" ? JSON.parse(text) : null };
  };
  s.register = async (input) => (await s.send("POST", "/agents/register", { json: { client_name: "Helper", redirect_uris: [AGENT], ...input } })).body;
  s.link = (client, change = {}) => {
    const all = { response_type: "code", client_id: client, redirect_uri: AGENT, code_challenge: challengeOf(s.verifier), code_challenge_method: "S256", state: "agent's own", resource: `${SITE}/mcp`, ...change };
    return `/agents/authorize?${new URLSearchParams(Object.entries(all).filter(([, v]) => v !== undefined))}`;
  };
  s.open = async (link, cookie) => {
    const res = await s.send("GET", link, { cookie });
    return { ...res, cookie: res.headers.get("set-cookie")?.split(";")[0], proof: /name="proof" value="(\w+)"/.exec(res.text)?.[1] };
  };
  s.say = (link, { cookie, proof }, form = {}, origin = SITE) => s.send("POST", link, { cookie, origin, form: { proof, who: "robin.example", choice: "continue", ...form } });
  // As far as the person's account host, and then back with a code.
  s.ask = async () => {
    s.verifier = verifier();
    s.client ??= (await s.register()).client_id;
    const link = s.link(s.client);
    const page = await s.open(link);
    assert.equal((await s.say(link, page)).status, 200);
    return page.cookie;
  };
  s.back = (cookie, state = s.started.at(-1).state) => s.send("GET", `/agents/callback?state=${state}&code=host-code`, { cookie });
  s.code = async () => new URL((await s.back(await s.ask())).headers.get("location")).searchParams.get("code");
  s.token = (form) => s.send("POST", "/agents/token", { form: { client_id: s.client, ...form } });
  s.useCode = (code, change) => s.token({ grant_type: "authorization_code", code, redirect_uri: AGENT, code_verifier: s.verifier, ...change });
  s.renew = (refresh_token, change) => s.token({ grant_type: "refresh_token", refresh_token, ...change });
  s.connect = async () => (await s.useCode(await s.code())).body;
  s.rows = (table) => s.db.all(`SELECT * FROM ${table}`);
  s.count = (table) => s.rows(table).length;
  return s;
}
const TABLE_NAMES = ["agent_apps", "agent_asks", "agent_codes", "agent_connections", "agent_tokens"];
const refused = (res, error = "invalid_grant", status = 400) => {
  assert.equal(res.status, status);
  assert.equal(res.body.error, error);
};

test("an agent registers, the person approves it, and it gets in", async () => {
  const s = setup();
  s.verifier = verifier();
  const app = await s.register({ token_endpoint_auth_method: "client_secret_basic" });
  s.client = app.client_id;
  assert.equal(app.token_endpoint_auth_method, "none");
  assert.equal(app.client_secret, undefined);
  const link = s.link(app.client_id);
  const page = await s.open(link);
  assert.equal(page.status, 200);
  for (const words of ["Helper", "agent.example", AGENT_ACCESS.replaceAll("'", "&#39;")]) assert.ok(page.text.includes(words), words);
  const set = page.headers.get("set-cookie");
  for (const part of ["__Host-", "HttpOnly", "SameSite=Lax", "Secure", "Path=/"]) assert.ok(set.includes(part), part);
  const onward = await s.say(link, page);
  assert.equal(onward.headers.get("location"), null);
  assert.ok(onward.text.includes(`content="0; url=https://host.example/approve?state=${s.started[0].state}&amp;x=&quot;y&quot;"`));
  assert.equal(s.started[0].who, "robin.example");

  const done = await s.back(page.cookie);
  assert.equal(done.status, 302);
  const to = new URL(done.headers.get("location"));
  assert.equal(to.origin + to.pathname, "https://agent.example/back");
  assert.equal(to.searchParams.get("from"), "talk-soon");
  assert.equal(to.searchParams.get("state"), "agent's own");
  assert.equal(to.searchParams.get("iss"), SITE);

  const tokens = await s.useCode(to.searchParams.get("code"), { resource: `${SITE}/mcp` });
  assert.equal(tokens.status, 200);
  assert.equal(tokens.headers.get("cache-control"), "no-store");
  assert.equal(tokens.body.expires_in, 3600);
  const who = s.signIn.who(tokens.body.access_token);
  assert.equal(who.did, robin);
  assert.equal(who.name, "Helper");
  assert.deepEqual(s.signIn.list(robin).map(({ id, name }) => ({ id, name })), [{ id: who.connection, name: "Helper" }]);
  assert.deepEqual(s.signIn.list(sam), []);
  assert.deepEqual(s.log, []);
});

test("the details we publish are at the addresses that answer", async () => {
  const s = setup();
  const { body } = await s.send("GET", "/.well-known/oauth-authorization-server");
  assert.equal(body.issuer, SITE);
  assert.deepEqual(body.code_challenge_methods_supported, ["S256"]);
  for (const name of ["authorization", "token", "registration", "revocation"]) {
    const url = body[`${name}_endpoint`];
    assert.ok(url.startsWith(SITE), name);
    const res = await s.send("DELETE", url.slice(SITE.length));
    assert.equal(res.status, 405, name);
  }
  assert.equal(await s.send("GET", "/agents"), null);
  assert.equal(await s.send("GET", "/agents/else"), null);
});

test("agents are off unless the setting is exactly on, and closed unless it's exactly open", async () => {
  for (const isOn of [undefined, () => false, () => undefined, () => 1, () => "true"]) {
    const s = setup({ isOn });
    for (const [method, path] of [["GET", "/.well-known/oauth-authorization-server"], ["POST", "/agents/register"], ["GET", "/agents/authorize"], ["GET", "/agents/callback"], ["POST", "/agents/token"], ["DELETE", "/agents/token"]])
      assert.equal(await s.send(method, path), null, `${method} ${path}`);
    assert.equal(s.signIn.who("anything"), null);
  }
  for (const isClosed of [undefined, () => true, () => undefined, () => null, () => 0])
    assert.equal((await setup({ isClosed }).send("GET", "/.well-known/oauth-authorization-server")).status, 503);
});

test("turning agents off stops the ones already connected, and they can still be removed", async () => {
  const s = setup();
  const { access_token, refresh_token } = await s.connect();
  s.on = false;
  assert.equal(s.signIn.who(access_token), null);
  assert.equal(await s.renew(refresh_token), null);
  const [{ id }] = s.signIn.list(robin);
  s.signIn.remove(robin, id);
  s.on = true;
  assert.equal(s.signIn.who(access_token), null);
  refused(await s.renew(refresh_token));
});

test("only https and this device can be registered as somewhere to go back to", async () => {
  const s = setup();
  const good = ["https://a.example/x", "http://localhost:33418/cb", "http://127.0.0.1:1/", "http://[::1]:9/cb"];
  assert.deepEqual((await s.register({ redirect_uris: good })).redirect_uris, good);
  for (const redirect_uris of [
    undefined, [], "https://a.example", ["http://a.example/"], ["http://localhost.evil.example/"], ["javascript:alert(1)"], ["data:text/html,x"], ["app://x"],
    ["https://a.example/#x"], ["https://a.example/#"], ["https://me:pass@a.example/"], ["https://a.example/\n"], [" https://a.example/"], ["https://a.example/é"],
    ["nonsense"], [null], ["https://a.example/", "http://a.example/"], Array(11).fill("https://a.example/"), [`https://a.example/${"x".repeat(1000)}`]])
    assert.equal((await s.register({ redirect_uris })).error, "invalid_redirect_uri", JSON.stringify(redirect_uris)?.slice(0, 60));
  for (const body of ["", "null", "[]", "{", "1", "x".repeat(20_000)]) refused(await s.send("POST", "/agents/register", { body }), "invalid_redirect_uri");
  assert.equal(s.count("agent_apps"), 1);
});

test("an agent's name can't change the page around it", async () => {
  const s = setup();
  s.verifier = verifier();
  for (const [client_name, shown] of [
    ["<b>Nice</b>", "&lt;b&gt;Nice&lt;/b&gt;"], ["A\u202Eevil\u2066 one\n\u200bB", "A evil one B"], ["\u202E", "Unnamed agent"], [undefined, "Unnamed agent"], [{}, "Unnamed agent"], ["😀".repeat(80), "😀".repeat(60)],
  ]) {
    const { client_id } = await s.register({ client_name });
    const { text } = await s.open(s.link(client_id));
    assert.ok(text.includes(`<strong>${shown}</strong>`), shown);
  }
  const { client_id } = await s.register({ redirect_uris: ["http://localhost:5/"] });
  assert.ok((await s.open(s.link(client_id, { redirect_uri: "http://localhost:5/" }))).text.includes("an app on this device"));
  const page = await s.open(s.link(client_id, { redirect_uri: "http://localhost:5/" }));
  const csp = page.headers.get("content-security-policy");
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.ok(csp.includes(createHash("sha256").update(/<style>([^]*?)<\/style>/.exec(page.text)[1]).digest("base64")));
});

test("a wrong link shows a problem, and never sends anyone on", async () => {
  const s = setup();
  s.verifier = verifier();
  const { client_id } = await s.register();
  for (const change of [
    { client_id: undefined }, { client_id: "made-up" }, { redirect_uri: undefined }, { redirect_uri: "https://agent.example/back" }, { redirect_uri: `${AGENT}&more=1` },
    { response_type: "token" }, { code_challenge: undefined }, { code_challenge: "short" }, { code_challenge_method: "plain" }, { code_challenge_method: undefined },
    { resource: "https://other.example/mcp" }, { state: "x".repeat(2001) },
  ]) {
    const page = await s.open(s.link(client_id, change));
    assert.equal(page.status, 400, JSON.stringify(change));
    assert.equal(page.headers.get("location"), null);
    assert.ok(!page.text.includes("agent.example") && !page.proof && !page.cookie);
  }
  for (const twice of ["state=b", "redirect_uri=https://agent.example/other", `client_id=${client_id}`])
    assert.equal((await s.open(`${s.link(client_id)}&${twice}`)).status, 400);
});

test("saying yes only counts from our own page, in that browser, for that link", async () => {
  const s = setup();
  s.verifier = verifier();
  const { client_id } = await s.register();
  const link = s.link(client_id);
  const page = await s.open(link);
  const other = await s.open(link);
  assert.notEqual(page.cookie, other.cookie);
  const other_link = s.link(client_id, { state: "different" });
  for (const res of [
    await s.say(link, page, {}, "https://evil.example"), await s.say(link, page, {}, "null"), await s.say(link, page, {}, ""),
    await s.say(link, { proof: page.proof }), await s.say(link, { ...page, cookie: other.cookie }), await s.say(link, { ...page, proof: "0" }),
    await s.say(other_link, page), await s.send("POST", link, { cookie: page.cookie, origin: SITE, json: { proof: page.proof, choice: "continue" } }),
    await s.say(link, page, { choice: "cancel" }, "https://evil.example"),
  ]) assert.equal(res.status, 403);
  assert.deepEqual(s.started, []);
  assert.equal(s.count("agent_asks"), 0);
  // Two tabs in one browser both work.
  const second = await s.open(other_link, page.cookie);
  assert.equal(second.cookie, page.cookie);
  assert.equal((await s.say(link, page)).status, 200);
  assert.equal((await s.say(other_link, second)).status, 200);
});

test("Cancel tells the agent no, and so does saying no at the account host", async () => {
  const s = setup();
  s.verifier = verifier();
  s.client = (await s.register()).client_id;
  const link = s.link(s.client);
  const page = await s.open(link);
  for (const choice of ["cancel", "other", ""]) {
    const { text } = await s.say(link, page, { choice });
    const to = new URL(/url=([^"]+)"/.exec(text)[1].replaceAll("&amp;", "&"));
    assert.equal(to.searchParams.get("error"), "access_denied");
    assert.equal(to.searchParams.get("state"), "agent's own");
  }
  assert.deepEqual(s.started, []);
  const cookie = await s.ask();
  s.person = null;
  const to = new URL((await s.back(cookie)).headers.get("location"));
  assert.equal(to.searchParams.get("error"), "access_denied");
  assert.equal(to.searchParams.get("code"), null);
  assert.equal(s.count("agent_codes"), 0);
});

test("a handle that doesn't work can be fixed on the same page", async () => {
  const s = setup();
  s.verifier = verifier();
  const link = s.link((await s.register()).client_id);
  const page = await s.open(link);
  assert.equal((await s.say(link, page, { who: " " })).status, 400);
  s.host.start = async () => { throw Object.assign(new Error("We couldn't find that account."), { status: 404 }); };
  const wrong = await s.say(link, page, { who: '"><script>' });
  assert.equal(wrong.status, 404);
  assert.ok(wrong.text.includes("find that account") && wrong.text.includes('value="&quot;&gt;&lt;script&gt;"') && !wrong.text.includes("<script>"));
  s.host.start = async () => { throw new TypeError("secret detail"); };
  const down = await s.say(link, page);
  assert.equal(down.status, 503);
  assert.ok(!down.text.includes("secret") && !s.log.join().includes("secret"));
  assert.equal(s.count("agent_asks"), 0);
});

test("coming back from the account host works once, in time, in the same browser", async () => {
  const s = setup();
  const cookie = await s.ask();
  const { state } = s.started.at(-1);
  const stranger = `__Host-talksoon-agent=${verifier()}`;
  for (const [c, st] of [[undefined, state], [stranger, state], [cookie, "made-up"]]) assert.equal((await s.back(c, st)).status, 400);
  assert.equal((await s.back(cookie)).status, 302);
  assert.equal((await s.back(cookie)).status, 400);
  const late = await s.ask();
  s.now += ASK_LASTS;
  assert.equal((await s.back(late)).status, 400);
  assert.equal(s.count("agent_codes"), 1);
});

test("someone who can't use Talk Soon can't connect an agent", async () => {
  const s = setup();
  const cookie = await s.ask();
  s.allowed.delete(robin);
  assert.equal((await s.back(cookie)).status, 403);
  s.allowed.add(robin);
  const code = await s.code();
  s.allowed.delete(robin);
  refused(await s.useCode(code));
  assert.equal(s.count("agent_connections"), 0);
});

test("a code needs everything it was made with, and works once", async () => {
  const s = setup();
  const code = await s.code();
  const other = (await s.register()).client_id;
  for (const change of [{ code: "made-up" }, { code_verifier: verifier() }, { code_verifier: "" }, { redirect_uri: "https://agent.example/back" }, { client_id: other }]) refused(await s.useCode(code, change));
  refused(await s.useCode(code, { client_id: "made-up" }), "invalid_client", 401);
  refused(await s.useCode(code, { resource: "https://other.example/mcp" }), "invalid_target");
  refused(await s.useCode(code, { grant_type: "password" }), "unsupported_grant_type");
  refused(await s.useCode(code, { grant_type: "constructor" }), "unsupported_grant_type");
  const { access_token, refresh_token } = (await s.useCode(code)).body;
  assert.ok(s.signIn.who(access_token));
  // Someone who only saw the code can't end the connection with it.
  refused(await s.useCode(code, { code_verifier: verifier() }));
  assert.ok(s.signIn.who(access_token));
  refused(await s.useCode(code));
  assert.equal(s.signIn.who(access_token), null);
  refused(await s.renew(refresh_token));
});

test("a code ends after a minute", async () => {
  const s = setup();
  const code = await s.code();
  s.now += CODE_LASTS - 1;
  assert.equal((await s.useCode(code)).status, 200);
  const late = await s.code();
  s.now += CODE_LASTS;
  refused(await s.useCode(late));
});

test("the token address only takes a form with each field once", async () => {
  const s = setup();
  const code = await s.code();
  const form = { client_id: s.client, grant_type: "authorization_code", code, redirect_uri: AGENT, code_verifier: s.verifier };
  refused(await s.send("POST", "/agents/token", { json: form }), "invalid_request");
  refused(await s.send("POST", "/agents/token", { form: [...Object.entries(form), ["code", code]] }), "invalid_request");
  refused(await s.send("POST", "/agents/token", { form: { ...form, more: "x".repeat(20_000) } }), "invalid_request");
  assert.equal((await s.send("POST", "/agents/token", { form })).status, 200);
});

test("renewing gives a new pair, and the old one ends once the new one is used", async () => {
  const s = setup();
  const first = await s.connect();
  assert.ok(s.signIn.who(first.access_token));
  s.now += ACCESS_LASTS;
  assert.equal(s.signIn.who(first.access_token), null);
  const other = (await s.register()).client_id;
  refused(await s.renew(first.refresh_token, { client_id: other }));
  refused(await s.renew(first.access_token));
  const lost = (await s.renew(first.refresh_token)).body;
  // That answer never arrived, so the agent asks again.
  const second = (await s.renew(first.refresh_token)).body;
  assert.equal(s.signIn.who(lost.access_token), null);
  refused(await s.renew(lost.refresh_token));
  assert.ok(s.signIn.who(second.access_token));
  assert.equal(s.count("agent_connections"), 1);
  // The old one coming back now means someone else has it.
  refused(await s.renew(first.refresh_token));
  assert.equal(s.signIn.who(second.access_token), null);
  refused(await s.renew(second.refresh_token));
  assert.equal(s.count("agent_connections"), 0);
});

test("the old access token stops as soon as the new pair is used", async () => {
  const s = setup();
  const first = await s.connect();
  const second = (await s.renew(first.refresh_token)).body;
  assert.ok(s.signIn.who(first.access_token));
  assert.ok(s.signIn.who(second.access_token));
  assert.equal(s.signIn.who(first.access_token), null);
});

test("renewing twice in a row also counts as using the new pair", async () => {
  const s = setup();
  const first = await s.connect();
  const second = (await s.renew(first.refresh_token)).body;
  const third = (await s.renew(second.refresh_token)).body;
  assert.ok(s.signIn.who(third.access_token));
  refused(await s.renew(second.refresh_token));
  assert.equal(s.signIn.who(third.access_token), null);
});

test("a refresh token isn't an access token", async () => {
  const s = setup();
  const { refresh_token } = await s.connect();
  for (const token of [refresh_token, "", undefined, "made-up"]) assert.equal(s.signIn.who(token), null);
});

test("a connection ends when it isn't used for 90 days, and after two years whatever happens", async () => {
  const s = setup();
  const first = await s.connect();
  s.now += UNUSED_LASTS;
  refused(await s.renew(first.refresh_token));
  let pair = await s.connect();
  const ends = s.now + CONNECTION_LASTS;
  while (s.now + 60 * DAY < ends) {
    s.now += 60 * DAY;
    pair = (await s.renew(pair.refresh_token)).body;
    assert.ok(s.signIn.who(pair.access_token));
  }
  s.now = ends - HALF_HOUR;
  pair = (await s.renew(pair.refresh_token)).body;
  assert.equal(pair.expires_in, HALF_HOUR / 1000);
  s.now = ends;
  assert.equal(s.signIn.who(pair.access_token), null);
  refused(await s.renew(pair.refresh_token));
  assert.deepEqual(s.signIn.list(robin), []);
});

test("either token can end the connection, and the answer never says if it did", async () => {
  const s = setup();
  for (const which of ["access_token", "refresh_token"]) {
    const pair = await s.connect();
    for (const token of ["made-up", pair[which], pair[which]]) {
      const res = await s.send("POST", "/agents/revoke", { form: { token } });
      assert.deepEqual([res.status, res.text], [200, ""]);
    }
    assert.equal(s.signIn.who(pair.access_token), null);
    refused(await s.renew(pair.refresh_token));
  }
  refused(await s.send("POST", "/agents/revoke", { form: { other: "x" } }), "invalid_request");
});

test("people can only remove their own, and deleting an account removes everything", async () => {
  const s = setup();
  const robins = await s.connect();
  const code = await s.code();
  const robinsVerifier = s.verifier;
  s.person = { did: sam };
  const sams = await s.connect();
  const [{ id }] = s.signIn.list(robin);
  s.signIn.remove(sam, id);
  assert.ok(s.signIn.who(robins.access_token));
  s.db.together(() => s.signIn.removeAll(robin));
  assert.equal(s.signIn.who(robins.access_token), null);
  refused(await s.renew(robins.refresh_token));
  refused(await s.useCode(code, { code_verifier: robinsVerifier }));
  assert.ok(s.signIn.who(sams.access_token));
  for (const table of TABLE_NAMES) assert.ok(!JSON.stringify(s.rows(table)).includes(robin), table);
  const [mine] = s.signIn.list(sam);
  s.signIn.remove(sam, mine.id);
  assert.equal(s.signIn.who(sams.access_token), null);
});

test("while the site is closed nothing is used up, and the same request works afterwards", async () => {
  const s = setup();
  const pair = await s.connect();
  const cookie = await s.ask();
  const code = await s.code();
  const before = JSON.stringify(TABLE_NAMES.map(s.rows));
  s.closed = true;
  for (const res of [await s.useCode(code), await s.renew(pair.refresh_token), await s.send("POST", "/agents/revoke", { form: { token: pair.access_token } }), await s.send("POST", "/agents/register", { json: { redirect_uris: [AGENT] } })]) {
    refused(res, "temporarily_unavailable", 503);
    assert.ok(Number(res.headers.get("retry-after")) > 0);
  }
  assert.equal((await s.back(cookie, s.started[1].state)).status, 503);
  assert.throws(() => s.signIn.who(pair.access_token), (error) => error.status === 503 && error.retryAfter > 0);
  assert.equal(JSON.stringify(TABLE_NAMES.map(s.rows)), before);
  s.closed = false;
  assert.ok(s.signIn.who(pair.access_token));
  assert.equal((await s.useCode(code)).status, 200);
  assert.equal((await s.renew(pair.refresh_token)).status, 200);
  assert.equal((await s.back(cookie, s.started[1].state)).status, 302);
});

test("closing or turning off halfway through a request stops it too", async () => {
  for (const [change, status] of [[(s) => { s.closed = true; }, 503], [(s) => { s.on = false; }, 404]]) {
    const s = setup();
    const { refresh_token } = await s.connect();
    // The body arrives after the change.
    const slow = (path, text, headers) => s.signIn.answer(new Request(SITE + path, { method: "POST", duplex: "half", headers,
      body: new ReadableStream({ pull(c) { change(s); c.enqueue(new TextEncoder().encode(text)); c.close(); } }, { highWaterMark: 0 }) }));
    const rows = JSON.stringify(s.rows("agent_tokens"));
    const form = { "content-type": "application/x-www-form-urlencoded" };
    assert.equal((await slow("/agents/token", `grant_type=refresh_token&client_id=${s.client}&refresh_token=${refresh_token}`, form)).status, status);
    assert.equal(JSON.stringify(s.rows("agent_tokens")), rows);
    Object.assign(s, { on: true, closed: false });
    // While we ask the account host where to send them.
    s.verifier = verifier();
    const link = s.link(s.client);
    const page = await s.open(link);
    const { start, finish } = s.host;
    s.host.start = async (ask) => { const url = await start(ask); change(s); return url; };
    assert.equal((await s.say(link, page)).status, status);
    assert.equal(s.count("agent_asks"), 0);
    Object.assign(s, { on: true, closed: false });
    s.host.start = start;
    const cookie = await s.ask();
    s.host.finish = async () => { const person = await finish(); change(s); return person; };
    assert.equal((await s.back(cookie)).status, status);
    assert.equal(s.rows("agent_codes").filter((c) => !c.connection).length, 0);
  }
});

test("emptying the tables ends every connection, and the agent is told to register again", async () => {
  const s = setup();
  const pair = await s.connect();
  const code = await s.code();
  for (const table of TABLE_NAMES) s.db.run(`DELETE FROM ${table}`);
  assert.equal(s.signIn.who(pair.access_token), null);
  refused(await s.renew(pair.refresh_token), "invalid_client", 401);
  refused(await s.useCode(code), "invalid_client", 401);
  const names = s.db.all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((t) => t.name);
  assert.deepEqual(names, TABLE_NAMES);
});

test("no code, token, cookie or state we made is kept as it is", async () => {
  const s = setup();
  const cookie = await s.ask();
  const code = await s.code();
  const { access_token, refresh_token } = (await s.useCode(code)).body;
  const kept = JSON.stringify(TABLE_NAMES.map(s.rows));
  for (const [name, secret] of Object.entries({ cookie: cookie.split("=")[1], code, access_token, refresh_token, state: s.started[0].state })) assert.ok(secret && !kept.includes(secret), name);
  assert.deepEqual(s.log, []);
});

test("tidying removes only what can't be used any more", async () => {
  const s = setup();
  const pair = await s.connect();
  await s.ask();
  const kept = TABLE_NAMES.map(s.count);
  s.signIn.tidy();
  assert.deepEqual(TABLE_NAMES.map(s.count), kept);
  s.now += DAY;
  s.signIn.tidy();
  assert.deepEqual(TABLE_NAMES.map(s.count), [1, 0, 0, 1, 1]);
  const next = (await s.renew(pair.refresh_token)).body;
  assert.ok(s.signIn.who(next.access_token));
  s.now += 31 * DAY;
  await s.register();
  s.signIn.tidy();
  assert.deepEqual(TABLE_NAMES.map(s.count), [2, 0, 0, 1, 1]);
  assert.equal((await s.renew(next.refresh_token)).status, 200);
  s.now += UNUSED_LASTS;
  s.signIn.tidy();
  assert.deepEqual(TABLE_NAMES.map(s.count), [0, 0, 0, 0, 0]);
});
