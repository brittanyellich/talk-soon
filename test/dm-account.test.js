import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { JoseKey } from "@atproto/jwk-jose";
import { createDmAccount, DM_SCOPE } from "../src/dm-account.js";
import { createDmSender } from "../src/dm-sender.js";
import { openDatabase } from "../src/node-database.js";
import { prepareSchema } from "../src/schema.js";

// Connecting Talk Soon's own account, and keeping it connected, against a
// made-up account host. Every key and token here is made up.
const US = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const SITE = "https://talk.example.com";
const HOST = "https://host.example.com";
const MINUTE = 60_000;
const hash = (text) => createHash("sha256").update(text).digest("base64url");
let clientKey;
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

async function setup(t, { sub = US, scope = DM_SCOPE, lasts = 3600 } = {}) {
  clientKey ??= JSON.stringify((await JoseKey.generate(["ES256"], "made-up")).privateJwk);
  const s = { on: true, asked: [], chats: [], refresh: new Set(), n: 0, nonce: "nonce-1", sub, scope, lasts, now: Date.now(), problem: {} };
  const publicKey = async () => JoseKey.fromJWK(s.account.metadata().jwks.keys[0]);
  // Checks the proof as a host would, and gives the key it was made with.
  const proven = async (request, token) => {
    const proof = request.headers.get("dpop");
    const { jwk } = JSON.parse(Buffer.from(proof.split(".")[0], "base64url"));
    const { payload } = await (await JoseKey.fromJWK(jwk)).verifyJwt(proof);
    const url = new URL(request.url);
    assert.deepEqual([payload.htm, payload.htu], [request.method, url.origin + url.pathname]);
    assert.equal(payload.ath, token && hash(token));
    assert.ok(!("d" in jwk), "the private half stays here");
    return { jwk, fresh: payload.nonce === s.nonce };
  };
  const give = () => {
    const n = ++s.n;
    s.refresh.add(`refresh-${n}`);
    return json({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, token_type: "DPoP", scope: s.scope, sub: s.sub, expires_in: s.lasts });
  };
  const routes = {
    "/.well-known/oauth-protected-resource": () => json({ resource: HOST, authorization_servers: [HOST] }),
    "/.well-known/oauth-authorization-server": () => json({
      issuer: HOST, authorization_endpoint: `${HOST}/authorize`, token_endpoint: `${HOST}/token`, revocation_endpoint: `${HOST}/revoke`,
      pushed_authorization_request_endpoint: `${HOST}/par`, require_pushed_authorization_requests: true,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "private_key_jwt"], token_endpoint_auth_signing_alg_values_supported: ["ES256"],
      scopes_supported: ["atproto"], dpop_signing_alg_values_supported: ["ES256"], authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
    }),
  };
  const auth = {
    "/par": (form) => { s.par = form; return json({ request_uri: "urn:made-up", expires_in: 60 }, 201); },
    "/token": async (form) => {
      await s.duringToken?.();
      if (form.get("grant_type") === "authorization_code") return hash(form.get("code_verifier")) === s.par.get("code_challenge") && form.get("code") === "yes" ? give() : json({ error: "invalid_grant" }, 400);
      // Each one only works once.
      if (!s.refresh.delete(form.get("refresh_token"))) return json({ error: "invalid_grant" }, 400);
      return give();
    },
    "/revoke": async (form) => { s.revoked = form.get("token"); s.refresh.delete(s.revoked.replace("access", "refresh")); return json({}); },
  };
  const fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assert.equal(request.redirect, "error", url.href);
    assert.equal(url.origin, HOST);
    s.asked.push(url.pathname);
    const wrong = s.problem[url.pathname] ?? s.problem.all;
    if (wrong === "lost") throw new TypeError("fetch failed");
    if (routes[url.pathname]) return routes[url.pathname]();
    if (auth[url.pathname]) {
      const form = new URLSearchParams(await request.text());
      await proven(request);
      const { payload } = await (await publicKey()).verifyJwt(form.get("client_assertion"));
      assert.deepEqual([payload.iss, payload.aud], [`${SITE}/oauth/dm-client-metadata.json`, HOST]);
      const answer = await auth[url.pathname](form);
      if (wrong === "answer lost") throw new TypeError("fetch failed");
      return answer;
    }
    const token = request.headers.get("authorization").replace("DPoP ", "");
    const { fresh } = await proven(request, token);
    if (!fresh) return json({ error: "use_dpop_nonce" }, 401, { "dpop-nonce": s.nonce, "www-authenticate": 'DPoP error="use_dpop_nonce"' });
    const answer = s.chatSays?.(url.pathname.split(".").at(-1));
    s.chats.push({ token, path: url.pathname, query: [...url.searchParams], proxy: request.headers.get("atproto-proxy"), body: request.method === "POST" ? await request.json() : null });
    return answer ?? json({ id: "m1" });
  };
  s.db = openDatabase();
  prepareSchema(s.db);
  s.secret = randomBytes(32).toString("base64url");
  s.start = async (more = {}) =>
    (s.account = await createDmAccount({
      db: s.db, did: US, origin: SITE, clientKey, sessionKey: s.secret, fetch, now: () => s.now, isOn: async () => s.on,
      identity: { document: async (did) => { if (s.problem.directory) throw new TypeError("fetch failed"); return ({ id: did, service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: HOST }] }); } }, ...more,
    }));
  s.connect = async (more = {}) => {
    const url = new URL(await s.account.connect());
    assert.equal(url.origin + url.pathname, `${HOST}/authorize`);
    await s.account.finish({ state: s.par.get("state"), iss: HOST, code: "yes", ...more });
  };
  // A whole request, with one more go for a fresh nonce.
  s.chat = async (method = "GET", name = "getConvoAvailability", input = { members: ["did:example:robin", "x"] }) => {
    for (let i = 0; ; i++) {
      const answer = await (await s.account.prepare(method, `chat.bsky.convo.${name}`, input))();
      if (answer.status !== 401 || i) return answer;
    }
  };
  await s.start();
  t.after(() => s.db.close());
  return s;
}
const waits = (code, wait) => ({ refused: true, code, wait });
const ready = (s) => s.account.prepare("GET", "chat.bsky.convo.getMessages", { convoId: "c" });

test("connecting, then asking and sending, with access to four chat methods only", async (t) => {
  const s = await setup(t);
  assert.deepEqual(s.account.status(), { connected: false, renewed: null });
  await s.connect();
  assert.deepEqual(s.account.status(), { connected: true, renewed: s.now });
  assert.equal(s.par.get("scope"), DM_SCOPE);
  assert.ok(!/transition|repo|\*/.test(DM_SCOPE));
  assert.equal(s.par.get("login_hint"), US);

  assert.deepEqual((await s.chat()).body, { id: "m1" });
  await s.chat("POST", "sendMessage", { convoId: "c", message: { text: "hi" } });
  const [asked, sent] = s.chats;
  assert.deepEqual(asked.query, [["members", "did:example:robin"], ["members", "x"]]);
  assert.deepEqual([asked.proxy, sent.path, sent.body], ["did:web:api.bsky.chat#bsky_chat", "/xrpc/chat.bsky.convo.sendMessage", { convoId: "c", message: { text: "hi" } }]);
  await assert.rejects(s.account.prepare("GET", "chat.bsky.convo.leaveConvo", {}), /Not one of ours/);
});

test("the sender and the account work together", async (t) => {
  const s = await setup(t);
  const { prepare } = s.account;
  const sender = createDmSender({ did: US, prepare });
  const [robin, letter] = ["did:example:robin", "3kabcdefghij2"];
  const text = `Ready to open: ${SITE}/#/letter/${letter}`;
  const message = { to: robin, text, askLedger: async () => {}, stillAllowed: () => true };
  await assert.rejects(sender.send(message), waits("NotConnected", 60 * MINUTE));
  await s.connect();
  const messages = [];
  s.chatSays = (name) => {
    if (name === "sendMessage") messages.push({ sender: { did: US }, text });
    return json({ getConvoAvailability: { canChat: true, convo: { id: "c" } }, getConvoForMembers: { convo: { id: "c" } }, getMessages: { messages }, sendMessage: { id: "m1" } }[name]);
  };
  // The host wants a fresh nonce first, which never costs us the message.
  assert.equal(await sender.canSend(robin), true);
  assert.equal(await sender.find(`${robin}/${letter}/dm`), false);
  s.nonce = "nonce-2";
  await sender.send(message);
  assert.equal(await sender.find(`${robin}/${letter}/dm`), true);
  assert.deepEqual([messages.length, s.chats.find((c) => c.body).body.message.text], [1, text]);
});

test("the public page about it has no private key", async (t) => {
  const s = await setup(t);
  const text = JSON.stringify(s.account.metadata());
  const { d } = JSON.parse(clientKey);
  assert.ok(!text.includes(d) && !text.includes('"d"'));
  assert.equal(s.account.metadata().client_id, `${SITE}/oauth/dm-client-metadata.json`);
});

test("what's prepared goes straight away, and only once", async (t) => {
  const s = await setup(t);
  await s.connect();
  await s.chat();
  const go = await s.account.prepare("POST", "chat.bsky.convo.sendMessage", { convoId: "c" });
  const before = s.asked.length;
  const going = go();
  assert.equal(s.asked.length, before + 1, "asked before anything else could run");
  await going;
  await assert.rejects(go(), /Already sent/);
  assert.equal(s.asked.length, before + 1);
});

test("it's saved encrypted, and only opens with its own key and in its own place", async (t) => {
  const s = await setup(t);
  await s.account.connect();
  const connecting = s.db.get("SELECT value FROM dm_account").value;
  await s.connect();
  const rows = s.db.all("SELECT * FROM dm_account");
  assert.deepEqual(rows.map((r) => r.name), ["session"], "nothing is left from connecting");
  for (const word of ["access-1", "refresh-1", US]) assert.ok(!Buffer.from(rows[0].value.split(".")[1], "base64url").includes(word) && !rows[0].value.includes(word));
  await s.start();
  await ready(s);

  // What's saved for one thing doesn't open as another, even with the right key.
  s.db.run("UPDATE dm_account SET value = ?", connecting);
  await assert.rejects(ready(s), waits("CantOpen", 60 * MINUTE));
  s.db.run("UPDATE dm_account SET value = ?", rows[0].value);
  s.secret = randomBytes(32).toString("base64url");
  await s.start();
  await assert.rejects(ready(s), waits("CantOpen", 60 * MINUTE));
  // It can still be connected again.
  await s.connect();
  await ready(s);
  await assert.rejects(s.start({ sessionKey: "short" }), /32 bytes/);
});

test("another account, missing access, or a wrong answer connects nothing", async (t) => {
  const other = await setup(t, { sub: OTHER });
  await assert.rejects(other.connect());
  assert.equal(other.account.status().connected, false);

  for (const scope of ["atproto", DM_SCOPE.replace("lxm=chat.bsky.convo.sendMessage&", ""), DM_SCOPE.replace("api.bsky.chat", "elsewhere.example")]) {
    const s = await setup(t, { scope });
    await assert.rejects(s.connect(), { status: 409, code: "NoChatAccess" });
    assert.equal(s.account.status().connected, false);
    assert.ok(s.revoked);
  }
  // The same access, said another way.
  const names = [...DM_SCOPE.matchAll(/lxm=([^&]+)/g)].map((m) => m[1]);
  const split = await setup(t, { scope: `atproto ${names.map((n) => `rpc:${n}?aud=did:web:api.bsky.chat%23bsky_chat`).join(" ")}` });
  await split.connect();
  assert.equal(split.account.status().connected, true);

  const s = await setup(t);
  for (const wrong of [{ code: "no" }, { state: "made-up" }, { iss: "https://elsewhere.example" }, { code: "", error: "access_denied" }]) await assert.rejects(s.connect(wrong), JSON.stringify(wrong));
  assert.equal(s.account.status().connected, false);
  // An answer only works once, and not after ten minutes.
  await s.account.connect();
  const answer = { state: s.par.get("state"), iss: HOST, code: "yes" };
  s.now += 10 * MINUTE;
  await assert.rejects(s.account.finish(answer));
  await s.connect();
  await assert.rejects(s.account.finish(answer));
  assert.equal(s.account.status().connected, true);
});

test("it's renewed before it ends, once, however many ask", async (t) => {
  const s = await setup(t, { lasts: 1 });
  await s.connect();
  await s.chat();
  s.lasts = 3600;
  const n = s.n;
  await Promise.all([ready(s), ready(s), ready(s)]);
  assert.equal(s.n, n + 1);
  await s.start();
  await ready(s);
  assert.equal(s.n, n + 1, "the renewed one was saved");
});

test("if a renewal doesn't get through, it waits. If it's over, someone has to connect again", async (t) => {
  const s = await setup(t, { lasts: 1 });
  await s.connect();
  for (const path of ["/token", "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server", "directory"]) {
    s.problem[path] = "lost";
    await s.start(); // So it remembers nothing about the host.
    await assert.rejects(ready(s), waits("NoAnswer", 10 * MINUTE), path);
    assert.equal(s.account.status().connected, true, path);
    s.problem = {};
  }
  await ready(s);

  // The host renewed it, but we never heard. The old one no longer works.
  s.problem["/token"] = "answer lost";
  await assert.rejects(ready(s), waits("NoAnswer", 10 * MINUTE));
  s.problem = {};
  await assert.rejects(ready(s), waits("NotConnected", 60 * MINUTE));
  assert.equal(s.account.status().connected, false);
  s.lasts = 3600;
  await s.connect();
  await ready(s);
});

test("with DMs switched off or nothing connected, Bluesky isn't asked", async (t) => {
  const s = await setup(t, { lasts: 1 });
  await assert.rejects(ready(s), waits("NotConnected", 60 * MINUTE));
  assert.deepEqual(s.asked, []);
  await s.connect();
  s.asked = [];
  for (const off of [false, undefined, "true"]) {
    s.on = off;
    await assert.rejects(ready(s), waits("SwitchedOff", 10 * MINUTE));
  }
  assert.deepEqual(s.asked, [], "not even to renew");
});

test("whatever goes wrong while connecting again, the connection we had stays and keeps working", async (t) => {
  const s = await setup(t, { lasts: 1 });
  await s.connect();
  const saved = () => s.db.get("SELECT value FROM dm_account WHERE name = 'session'").value;
  const good = s.scope;
  for (const [what, go] of Object.entries({
    "nobody came back": () => s.account.connect(),
    "they said no": () => assert.rejects(s.connect({ code: undefined, error: "access_denied" }), { code: "Refused" }),
    "a wrong code": () => assert.rejects(s.connect({ code: "no" }), { code: "NotFinished" }),
    "a made-up answer": () => assert.rejects(s.account.finish({ state: "made-up", iss: HOST, code: "yes" }), { code: "NotFinished" }),
    "another account": async () => { s.sub = OTHER; await assert.rejects(s.connect(), { code: "NotFinished" }); s.sub = US; },
    "no access to chats": async () => { s.scope = "atproto"; await assert.rejects(s.connect(), { code: "NoChatAccess" }); s.scope = good; },
    "the host can't be reached": async () => { s.problem.all = "lost"; await s.start(); await assert.rejects(s.account.connect(), { code: "Unreachable" }); s.problem = {}; },
    "the answer got lost": async () => { s.problem["/token"] = "answer lost"; await assert.rejects(s.connect(), { code: "NotFinished" }); s.problem = {}; },
    "taking back the new one doesn't work either": async () => { s.scope = "atproto"; s.problem["/revoke"] = "lost"; await assert.rejects(s.connect(), { code: "NoChatAccess", message: /nothing changed/ }); Object.assign(s, { scope: good, problem: {} }); },
    "Admin closed meanwhile": async () => { await s.account.connect(); await assert.rejects(s.account.finish({ state: s.par.get("state"), iss: HOST, code: "yes" }, () => false), { status: 404 }); },
  })) {
    const before = saved();
    await go();
    assert.equal(saved(), before, what);
    await ready(s); // It has to be renewed each time, so this asks the host.
    assert.notEqual(saved(), before, what);
  }
});

test("a new sign-in is taken back if it isn't kept", async (t) => {
  const s = await setup(t);
  await s.connect();
  await s.account.connect();
  await assert.rejects(s.account.finish({ state: s.par.get("state"), iss: HOST, code: "yes" }, () => false));
  assert.equal(s.revoked, "access-2");
  await s.chat();
  assert.equal(s.chats.at(-1).token, "access-1");
});

for (const works of [true, false])
  test(`a renewal that was on its way can't ${works ? "replace" : "remove"} a newer connection`, async (t) => {
    const s = await setup(t, { lasts: 1 });
    await s.connect();
    // Starts a renewal just before the new connection is saved, and holds the
    // host's answer to it until after.
    const held = Promise.withResolvers();
    const asked = Promise.withResolvers();
    const { encrypt } = crypto.subtle;
    t.after(() => { delete crypto.subtle.encrypt; });
    let renewal;
    s.duringToken = () => {
      s.lasts = 3600;
      s.duringToken = () => (asked.resolve(), held.promise);
      crypto.subtle.encrypt = async (...input) => {
        delete crypto.subtle.encrypt;
        renewal = ready(s).catch((error) => error.code);
        await asked.promise;
        return encrypt.apply(crypto.subtle, input);
      };
    };
    await s.connect();
    s.duringToken = null;
    const newest = s.db.get("SELECT value FROM dm_account").value;
    if (!works) s.refresh.delete("refresh-1");
    held.resolve();
    await renewal;
    assert.equal(s.db.get("SELECT value FROM dm_account").value, newest);
    await s.chat();
    assert.equal(s.chats.at(-1).token, "access-2");
  });

test("when connecting doesn't work, the admin hears why, and nothing the host said", async (t) => {
  const s = await setup(t);
  s.problem.all = "lost";
  await assert.rejects(s.account.connect(), { status: 502, code: "Unreachable" });
  s.problem = {};
  await assert.rejects(s.connect({ code: undefined, error: "access_denied", error_description: "made-up" }), { status: 409, code: "Refused" });
  for (const wrong of [{ code: "no" }, { state: "made-up" }, { state: undefined }, { code: ["yes"] }, { iss: 5 }])
    await assert.rejects(s.connect(wrong), { status: 409, code: "NotFinished", message: "Connecting didn't finish, so nothing changed. Try again." }, JSON.stringify(wrong));
});
