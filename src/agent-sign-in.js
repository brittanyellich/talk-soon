import { createHash, randomBytes } from "node:crypto";
import { consentPage, onThisDevice, onwardPage, problemPage } from "./agent-consent.js";

// How an agent gets in: our own OAuth server, which only ever lets one into
// Talk Soon's /mcp. Nothing uses this yet.
//
// Every code and token is random, kept only as a hash, and looked up here each
// time it's used. So deleting a row ends it at once, and emptying these tables
// ends everything.
export const TABLES = `
  -- Apps that have registered. Anyone can, and an app picks its own name.
  CREATE TABLE agent_apps (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, redirects TEXT NOT NULL,
    used INTEGER NOT NULL) STRICT;
  -- People who said yes on our page and are now at their account host.
  CREATE TABLE agent_asks (
    id TEXT PRIMARY KEY, browser TEXT NOT NULL, app TEXT NOT NULL,
    redirect TEXT NOT NULL, challenge TEXT NOT NULL, state TEXT,
    ends INTEGER NOT NULL) STRICT;
  -- connection is set once the code has been used.
  CREATE TABLE agent_codes (
    id TEXT PRIMARY KEY, app TEXT NOT NULL, did TEXT NOT NULL,
    redirect TEXT NOT NULL, challenge TEXT NOT NULL, ends INTEGER NOT NULL,
    connection TEXT) STRICT;
  CREATE INDEX agent_codes_did ON agent_codes (did);
  CREATE TABLE agent_connections (
    id TEXT PRIMARY KEY, did TEXT NOT NULL, app TEXT NOT NULL,
    name TEXT NOT NULL, added INTEGER NOT NULL, ends INTEGER NOT NULL) STRICT;
  CREATE INDEX agent_connections_did ON agent_connections (did);
  -- Tokens come in pairs. state is new until the agent uses either one, then
  -- live, then spent once a newer pair has been used.
  CREATE TABLE agent_tokens (
    refresh TEXT PRIMARY KEY, access TEXT NOT NULL UNIQUE,
    connection TEXT NOT NULL, state TEXT NOT NULL,
    access_ends INTEGER NOT NULL, ends INTEGER NOT NULL) STRICT;
  CREATE INDEX agent_tokens_connection ON agent_tokens (connection);`;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const ASK_LASTS = 15 * MINUTE;
export const CODE_LASTS = MINUTE;
export const ACCESS_LASTS = 60 * MINUTE;
// The same as the permission at the person's account host.
export const UNUSED_LASTS = 90 * DAY;
export const CONNECTION_LASTS = 2 * 365 * DAY;
// How long we'd still notice that a used code or an old refresh token came back.
const USED_CODE_KEPT = 10 * MINUTE;
const SPENT_KEPT = 30 * DAY;
const UNUSED_APP_KEPT = 30 * DAY;

const MAX_BODY = 16 * 1024;
const SCOPE = "letters";
const PATHS = {
  metadata: "/.well-known/oauth-authorization-server",
  register: "/agents/register",
  authorize: "/agents/authorize",
  callback: "/agents/callback",
  token: "/agents/token",
  revoke: "/agents/revoke",
};

const random = () => randomBytes(32).toString("base64url");
// `kind` keeps one sort of secret from ever standing in for another.
const hash = (kind, value) => createHash("sha256").update(`${kind}\n${value}`).digest("hex");
const sha256 = (value) => createHash("sha256").update(value).digest("base64url");

const json = (status, value, headers) =>
  new Response(value === undefined ? null : JSON.stringify(value), {
    status, headers: { ...(value !== undefined && { "content-type": "application/json" }), "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers } });
const refusal = (error, error_description, status = 400) => ({ status, value: { error, error_description } });

// Null if it's too big or isn't text.
async function textOf(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(await new Blob(chunks).arrayBuffer());
  } catch {
    return null;
  }
}
// What a form or an address says, or null if it says one thing twice.
function fields(text) {
  const pairs = [...new URLSearchParams(text)];
  const found = new Map(pairs);
  return found.size === pairs.length ? found : null;
}
async function formOf(request) {
  if (!/^application\/x-www-form-urlencoded\s*(;|$)/i.test(request.headers.get("content-type") ?? "")) return null;
  const text = await textOf(request);
  return text === null ? null : fields(text);
}

// https, or an app on the person's own device. Nobody else can receive those.
function goodRedirect(value) {
  if (typeof value !== "string" || value.length > 1000 || !/^[\x21-\x7e]+$/.test(value) || value.includes("#") || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username || url.password) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && onThisDevice(url));
}
// Nothing invisible, or that could turn the text around it backwards.
const tidyName = (value) =>
  (typeof value === "string" ? [...value.replace(/[\p{C}\p{Z}\s]+/gu, " ").trim()].slice(0, 60).join("").trim() : "") || "Unnamed agent";

// `host` is the person's account host:
// - `start({ who, state })` gives the address to send them to.
// - `finish(params)` gives `{ did }` once they've approved it, or null if they said no.
// An error with a `status` has a message they can read.
//
// `isOn` is the setting for agents, and `isClosed` is whether the site is closed
// for a restore. Only exactly true turns agents on, and only exactly false means open.
// `mayConnect(did)` says whether this person can connect an agent now.
export function createAgentSignIn({ db, now, origin, host, mayConnect, isOn = () => false, isClosed = () => true, log = () => {} }) {
  const address = new URL(origin);
  const local = address.protocol === "http:";
  if (address.origin !== origin || (local && address.hostname !== "127.0.0.1")) throw new Error("origin must be https, or http://127.0.0.1 for testing.");
  const resource = `${origin}/mcp`;
  const on = () => isOn() === true;
  const closed = () => isClosed() !== false;
  const appOf = (id) => db.get("SELECT * FROM agent_apps WHERE id = ?", id ?? "");

  // Browsers only accept a "__Host-" cookie over https. Not "Strict": it has to
  // come back with the person from their account host.
  const cookieName = local ? "talksoon-agent-test" : "__Host-talksoon-agent";
  const browserOf = (request) => {
    const value = (request.headers.get("cookie") ?? "").split(/; */).find((c) => c.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    return /^[\w-]{43}$/.test(value ?? "") ? value : null;
  };
  const setCookie = (value) =>
    ({ "set-cookie": `${cookieName}=${value}; Path=/; Max-Age=${ASK_LASTS / 1000}; HttpOnly; SameSite=Lax${local ? "" : "; Secure"}` });

  const metadata = {
    issuer: origin,
    authorization_endpoint: origin + PATHS.authorize,
    token_endpoint: origin + PATHS.token,
    registration_endpoint: origin + PATHS.register,
    revocation_endpoint: origin + PATHS.revoke,
    scopes_supported: [SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
  };

  const remove = (connection) => {
    db.run("DELETE FROM agent_tokens WHERE connection = ?", connection);
    db.run("DELETE FROM agent_codes WHERE connection = ?", connection);
    db.run("DELETE FROM agent_connections WHERE id = ?", connection);
  };

  function tidy() {
    const time = now();
    db.together(() => {
      db.run("DELETE FROM agent_asks WHERE ends <= ?", time);
      db.run("DELETE FROM agent_codes WHERE ends <= ?", time - USED_CODE_KEPT);
      db.run("DELETE FROM agent_tokens WHERE ends <= ?", time);
      db.run("DELETE FROM agent_connections WHERE ends <= ? OR id NOT IN (SELECT connection FROM agent_tokens)", time);
      db.run("DELETE FROM agent_tokens WHERE connection NOT IN (SELECT id FROM agent_connections)");
      db.run(`DELETE FROM agent_apps WHERE used <= ? AND id NOT IN (SELECT app FROM agent_connections)
        AND id NOT IN (SELECT app FROM agent_asks) AND id NOT IN (SELECT app FROM agent_codes)`, time - UNUSED_APP_KEPT);
    });
  }

  // --- Registering

  function register(text) {
    let input = null;
    try {
      input = JSON.parse(text);
    } catch {}
    const redirects = input?.redirect_uris;
    if (!Array.isArray(redirects) || !redirects.length || redirects.length > 10 || !redirects.every(goodRedirect))
      return refusal("invalid_redirect_uri", "Send 1 to 10 redirect_uris. Each must be https, or http on localhost, with no fragment.");
    const app = { id: random(), name: tidyName(input.client_name) };
    db.run("INSERT INTO agent_apps (id, name, redirects, used) VALUES (?, ?, ?, ?)", app.id, app.name, JSON.stringify(redirects), now());
    return { status: 201, value: {
      client_id: app.id, client_id_issued_at: Math.floor(now() / 1000), client_name: app.name, redirect_uris: redirects,
      grant_types: metadata.grant_types_supported, response_types: ["code"], token_endpoint_auth_method: "none", scope: SCOPE } };
  }

  // --- Our consent page

  // What an agent asked for in the address, or what's wrong with it. We show the
  // problem and never send it on: anyone can register an address, so a link to us
  // could otherwise send people anywhere.
  function asked(search) {
    const params = fields(search);
    if (!params) return { problem: "Its link says the same thing twice." };
    const app = appOf(params.get("client_id"));
    if (!app) return { problem: "We don't know this agent. Remove Talk Soon from your AI app, then add it again." };
    const redirect = params.get("redirect_uri");
    if (!JSON.parse(app.redirects).includes(redirect)) return { problem: "It asked to send you to an address it didn't register." };
    const challenge = params.get("code_challenge") ?? "";
    if (params.get("response_type") !== "code" || params.get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(challenge))
      return { problem: "It didn't ask in a way we support." };
    if (params.has("resource") && params.get("resource") !== resource) return { problem: "It asked for something other than Talk Soon." };
    const state = params.get("state") ?? null;
    if (state?.length > 2000) return { problem: "Its link is too long." };
    return { app, redirect, challenge, state };
  }
  const cantConnect = (problem) => problemPage(400, `This agent can't connect. ${problem}`);
  // Shows that a form came from the page we made for this browser and this link.
  const proofFor = (browser, search) => hash("agent consent", `${browser}\n${search}`);
  const back = ({ redirect, state }, answer) => {
    const url = new URL(redirect);
    for (const [name, value] of Object.entries({ ...answer, state, iss: origin }))
      if (value !== null) url.searchParams.set(name, value);
    return url.href;
  };

  function showConsent(request) {
    const { search } = new URL(request.url);
    const ask = asked(search);
    if (ask.problem) return cantConnect(ask.problem);
    const browser = browserOf(request) ?? random();
    return consentPage({ name: ask.app.name, redirect: ask.redirect, proof: proofFor(browser, search), headers: setCookie(browser) });
  }

  async function answerConsent(request) {
    const { search } = new URL(request.url);
    const browser = browserOf(request);
    const form = await formOf(request);
    const refused = gone();
    if (refused) return refused;
    const proof = browser && proofFor(browser, search);
    if (request.headers.get("origin") !== origin || !proof || form?.get("proof") !== proof)
      return problemPage(403, "This page is out of date. Go back to your AI app and connect again.");
    const ask = asked(search);
    if (ask.problem) return cantConnect(ask.problem);
    if (form.get("choice") !== "continue") return onwardPage(back(ask, { error: "access_denied" }));

    const who = (form.get("who") ?? "").trim().slice(0, 300);
    const again = (status, problem) =>
      consentPage({ status, name: ask.app.name, redirect: ask.redirect, proof, who, problem, headers: setCookie(browser) });
    if (!who) return again(400, "Type your full handle, like name.bsky.social.");
    const state = random();
    let url;
    try {
      url = await host.start({ who, state });
    } catch (error) {
      if (error?.status) return again(error.status, error.message);
      log(`agent sign-in couldn't start: ${error?.name}`);
      return again(503, "We couldn't reach your account host. Try again in a minute.");
    }
    return gone() ?? db.together(() => {
      // It may have been removed while we waited.
      if (!appOf(ask.app.id)) return cantConnect("Go back to your AI app and connect again.");
      db.run("UPDATE agent_apps SET used = ? WHERE id = ?", now(), ask.app.id);
      db.run("INSERT INTO agent_asks (id, browser, app, redirect, challenge, state, ends) VALUES (?, ?, ?, ?, ?, ?, ?)",
        hash("agent ask", state), hash("agent browser", browser), ask.app.id, ask.redirect, ask.challenge, ask.state, now() + ASK_LASTS);
      return onwardPage(url);
    });
  }

  // --- Back from the account host

  async function callback(request) {
    const startAgain = (status) => problemPage(status, "We couldn't finish connecting. Go back to your AI app and connect again.");
    const params = fields(new URL(request.url).search);
    const browser = browserOf(request);
    if (!params || !browser) return startAgain(400);
    // It works once, and only in the browser that said yes on our page. Otherwise
    // someone could start this, then send another person the second half.
    const ask = db.get("DELETE FROM agent_asks WHERE id = ? AND browser = ? AND ends > ? RETURNING *",
      hash("agent ask", params.get("state") ?? ""), hash("agent browser", browser), now());
    if (!ask) return startAgain(400);
    let person;
    try {
      person = await host.finish(params);
    } catch (error) {
      log(`agent sign-in couldn't finish: ${error?.name}`);
      return startAgain(503);
    }
    const refused = gone();
    if (refused) return refused;
    const goTo = (answer) => new Response(null, { status: 302, headers: { location: back(ask, answer), "cache-control": "no-store", "referrer-policy": "no-referrer" } });
    if (!person) return goTo({ error: "access_denied" });
    if (mayConnect(person.did) !== true)
      return problemPage(403, "Sign in to Talk Soon and write one letter first. Then connect your agent again.");
    const code = random();
    db.run("INSERT INTO agent_codes (id, app, did, redirect, challenge, ends) VALUES (?, ?, ?, ?, ?, ?)",
      hash("agent code", code), ask.app, person.did, ask.redirect, ask.challenge, now() + CODE_LASTS);
    return goTo({ code });
  }

  // --- Tokens

  // At most one new pair for each connection, so a lost answer can be asked for
  // again without leaving a spare. No token lasts longer than its connection.
  function issue({ id, ends }) {
    db.run("DELETE FROM agent_tokens WHERE connection = ? AND state = 'new'", id);
    const access = random();
    const refresh = random();
    const accessEnds = Math.min(now() + ACCESS_LASTS, ends);
    db.run("INSERT INTO agent_tokens (refresh, access, connection, state, access_ends, ends) VALUES (?, ?, ?, 'new', ?, ?)",
      hash("agent refresh", refresh), hash("agent access", access), id, accessEnds, Math.min(now() + UNUSED_LASTS, ends));
    return { status: 200, value: { access_token: access, token_type: "Bearer", expires_in: Math.floor((accessEnds - now()) / 1000), refresh_token: refresh, scope: SCOPE } };
  }
  // The agent has this pair, so the ones before it are finished with.
  function confirm(pair) {
    if (pair.state !== "new") return;
    db.run("UPDATE agent_tokens SET state = 'spent', ends = min(ends, ?) WHERE connection = ? AND state = 'live'", now() + SPENT_KEPT, pair.connection);
    db.run("UPDATE agent_tokens SET state = 'live' WHERE refresh = ?", pair.refresh);
  }

  const invalid = () => refusal("invalid_grant", "This isn't valid any more. Ask the person to connect you again.");
  function useCode(form, app) {
    const code = db.get("SELECT * FROM agent_codes WHERE id = ?", hash("agent code", form.get("code") ?? ""));
    if (!code || code.app !== app.id || code.redirect !== form.get("redirect_uri") || code.challenge !== sha256(form.get("code_verifier") ?? "")) return invalid();
    // Used twice, so someone else may have it. Neither keeps access.
    if (code.connection) {
      remove(code.connection);
      return invalid();
    }
    if (code.ends <= now() || mayConnect(code.did) !== true) return invalid();
    const connection = { id: random(), ends: now() + CONNECTION_LASTS };
    db.run("INSERT INTO agent_connections (id, did, app, name, added, ends) VALUES (?, ?, ?, ?, ?, ?)", connection.id, code.did, app.id, app.name, now(), connection.ends);
    db.run("UPDATE agent_codes SET connection = ? WHERE id = ?", connection.id, code.id);
    return issue(connection);
  }
  function renew(form, app) {
    const pair = db.get("SELECT * FROM agent_tokens WHERE refresh = ?", hash("agent refresh", form.get("refresh_token") ?? ""));
    const connection = pair && db.get("SELECT * FROM agent_connections WHERE id = ?", pair.connection);
    if (!connection || connection.app !== app.id || pair.ends <= now()) return invalid();
    // The agent already moved on from this one, so someone else may have it.
    if (pair.state === "spent") {
      remove(connection.id);
      return invalid();
    }
    confirm(pair);
    return issue(connection);
  }
  function exchange(form) {
    if (!form) return refusal("invalid_request", "Send a form, with each field once.");
    const app = appOf(form.get("client_id"));
    // Tells the agent to register again, which it has to after a restore.
    if (!app) return refusal("invalid_client", "Register again.", 401);
    if (form.has("resource") && form.get("resource") !== resource) return refusal("invalid_target", `The only resource is ${resource}.`);
    const grant = new Map([["authorization_code", useCode], ["refresh_token", renew]]).get(form.get("grant_type"));
    return grant ? grant(form, app) : refusal("unsupported_grant_type", "Use authorization_code or refresh_token.");
  }
  // Having either token is enough to end the connection.
  function revoke(form) {
    const token = form?.get("token");
    if (!token) return refusal("invalid_request", "Send the token to revoke.");
    const pair = db.get("SELECT connection FROM agent_tokens WHERE refresh = ? OR access = ?", hash("agent refresh", token), hash("agent access", token));
    if (pair) remove(pair.connection);
    return { status: 200 };
  }

  // --- All of it

  // If agents were turned off or the site closed, the answer to give instead. It's
  // checked first, and again after every wait, before anything is used up or saved.
  const gone = (forAgents = false) => {
    if (!on()) return forAgents ? json(404, { error: "NotFound", message: "Not found." }) : problemPage(404, "Agents can't connect to Talk Soon right now.");
    if (!closed()) return null;
    const wait = { "retry-after": "60" };
    return forAgents
      ? json(503, { error: "temporarily_unavailable", error_description: "Talk Soon is closed for a moment. Try the same request again later." }, wait)
      : problemPage(503, "Talk Soon is closed for a moment. Try again in a few minutes.", wait);
  };
  // Nothing waits between checking and saving, and all of it is saved or none.
  const forAgents = (read, work) => async (request) => {
    const input = await read(request);
    const refused = gone(true);
    if (refused) return refused;
    const { status, value } = db.together(() => work(input));
    return json(status, value);
  };
  const routes = {
    [`GET ${PATHS.metadata}`]: () => json(200, metadata),
    [`POST ${PATHS.register}`]: forAgents(textOf, register),
    [`GET ${PATHS.authorize}`]: showConsent,
    [`POST ${PATHS.authorize}`]: answerConsent,
    [`GET ${PATHS.callback}`]: callback,
    [`POST ${PATHS.token}`]: forAgents(formOf, exchange),
    [`POST ${PATHS.revoke}`]: forAgents(formOf, revoke),
  };

  return {
    // Gives null for anything that isn't ours, and for all of it while agents are
    // off, so these addresses look like any other that doesn't exist.
    async answer(request) {
      const { pathname } = new URL(request.url);
      if (!on() || !Object.values(PATHS).includes(pathname)) return null;
      const route = `${request.method} ${pathname}`;
      if (!Object.hasOwn(routes, route)) {
        const allow = Object.keys(routes).filter((r) => r.endsWith(` ${pathname}`)).map((r) => r.split(" ")[0]).join(", ");
        return json(405, { error: "MethodNotAllowed", message: `Use ${allow}.` }, { allow });
      }
      return gone(![PATHS.authorize, PATHS.callback].includes(pathname)) ?? routes[route](request);
    },
    // Whose agent this is, or null. Ask on every request, and again after any wait.
    // While the site is closed this throws instead: an agent that's refused may
    // throw its tokens away.
    who(token) {
      if (!on()) return null;
      if (closed()) throw Object.assign(new Error("Talk Soon is closed for a moment. Try again later."), { status: 503, retryAfter: 60 });
      return db.together(() => {
        const pair = db.get("SELECT * FROM agent_tokens WHERE access = ?", hash("agent access", token ?? ""));
        const connection = pair && pair.state !== "spent" && pair.access_ends > now() && db.get("SELECT * FROM agent_connections WHERE id = ?", pair.connection);
        if (!connection) return null;
        confirm(pair);
        return { did: connection.did, connection: connection.id, name: connection.name };
      });
    },
    // These work even while agents are off, so nobody is stuck with one.
    list: (did) => db.all("SELECT id, name, added FROM agent_connections WHERE did = ? AND ends > ? ORDER BY added, id", did, now()),
    remove(did, id) {
      db.together(() => {
        if (db.get("SELECT 1 FROM agent_connections WHERE id = ? AND did = ?", id, did)) remove(id);
      });
    },
    // For deleting an account. Call it inside the step that deletes everything else.
    removeAll(did) {
      for (const { id } of db.all("SELECT id FROM agent_connections WHERE did = ?", did)) remove(id);
      db.run("DELETE FROM agent_codes WHERE did = ?", did);
    },
    tidy,
  };
}
