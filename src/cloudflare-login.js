import { refuseRedirects } from "./shared/requests.js";

// Checks that a request came through Cloudflare's login, which sits in front of
// Admin, and in front of everything on practice and staging. Cloudflare signs a
// token for each request it lets in. If anything is missing or wrong, the answer
// is no, so a login that's set up badly closes a page instead of opening it.
// This never says who someone is: our own sign-in does that as well.
const HEADER = "cf-access-jwt-assertion";
const HOUR = 60 * 60_000;
const MINUTE = 60_000;
const PAUSE = 5000; // After failing to get the keys, before asking again.
const SLACK = 5; // Seconds. The two clocks can differ.

// `locked` sites have a login for everything except these paths and /unsubscribe.
const SITES = { practice: { locked: true }, staging: { locked: true }, live: { locked: false } };
const PUBLIC = new Set(["/.well-known/did.json", "/oauth/client-metadata.json", "/oauth/dm-client-metadata.json"]);

// The link in our emails has to work without a login, and so does the request a
// mail app sends to it.
const isPublic = (method, path) =>
  (method === "GET" && PUBLIC.has(path)) || (["GET", "POST"].includes(method) && path === "/unsubscribe");

const isAdmin = (path) => path === "/admin" || path === "/api/admin" || path.startsWith("/api/admin/");
// Every address we have looks like this. Cloudflare and our code could read
// anything else differently: capitals, "%61dmin", two slashes, or one at the end.
const isPlain = (path) => /^\/([a-z0-9._-]+(\/[a-z0-9._-]+)*)?$/.test(path);
const isLoginId = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

const bytes = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const read = (text) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes(text)));

// `team` is the Cloudflare team's name. `adminLogin` and `siteLogin` are the IDs
// of the two logins. Gives a function that says whether to answer a request.
export function createCloudflareLogin({ site, team, adminLogin, siteLogin, fetch, now = Date.now }) {
  const { locked } = (Object.hasOwn(SITES, site) && SITES[site]) || {};
  const issuer = typeof team === "string" && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(team) && `https://${team}.cloudflareaccess.com`;
  const send = refuseRedirects(fetch);

  // Cloudflare replaces its keys every few weeks, or sooner if asked.
  let keys = new Map();
  let fetchedAt = -Infinity;
  let failed = false;
  let triedAt = -Infinity;
  async function fetchKeys() {
    const res = await send(`${issuer}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5000) });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error("No keys");
    }
    const found = (await res.json()).keys.filter((k) => k.kty === "RSA" && typeof k.kid === "string");
    return new Map(found.map(({ kid, kty, n, e }) => [kid, { kty, n, e }]));
  }
  // Requests never wait for each other's answer here: on Cloudflare, one can't
  // use another's connection.
  async function keyFor(id) {
    const age = now() - fetchedAt;
    if (age >= HOUR || (!keys.has(id) && age >= MINUTE)) {
      // After a failure, one request at a time tries again. The rest are refused.
      if (failed && now() - triedAt < PAUSE) throw new Error("No keys");
      triedAt = now();
      try {
        keys = await fetchKeys();
      } catch (error) {
        failed = true;
        triedAt = now();
        throw error;
      }
      failed = false;
      fetchedAt = now();
    }
    return keys.get(id);
  }

  async function isFrom(login, token) {
    if (!issuer || !isLoginId(login) || !token) return false;
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const [head, body] = parts.slice(0, 2).map(read);
    const seconds = now() / 1000;
    const fine =
      head.alg === "RS256" && typeof head.kid === "string" && head.crit === undefined &&
      body.iss === issuer && Array.isArray(body.aud) && body.aud.length === 1 && body.aud[0] === login &&
      // For a page, not for signing in to the team. And for a person, not a program.
      body.type === "app" && typeof body.sub === "string" && body.sub !== "" &&
      [body.exp, body.iat, body.nbf].every(Number.isFinite) &&
      body.exp > seconds && body.iat <= seconds + SLACK && body.nbf <= seconds + SLACK;
    if (!fine) return false;
    const jwk = await keyFor(head.kid);
    if (!jwk) return false;
    const kind = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("jwk", jwk, kind, false, ["verify"]);
    return crypto.subtle.verify(kind, key, bytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  }

  return async function allows(request) {
    // The same reading of the address that picks what to answer. So however
    // Cloudflare read it, Admin is only ever given for Admin's own login.
    const path = new URL(request.url).pathname;
    if (locked === undefined || !isPlain(path)) return false;
    const admin = isAdmin(path);
    if (!admin && (!locked || isPublic(request.method, path))) return true;
    // One login can't stand in for the other.
    if (adminLogin === siteLogin) return false;
    try {
      return await isFrom(admin ? adminLogin : siteLogin, request.headers.get(HEADER));
    } catch {
      return false;
    }
  };
}

// For running on one computer, where there's no Cloudflare. It's what's used if
// no login is given, so forgetting one on a real site closes the whole site.
export const onlyThisComputer = (request) => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(request.headers.get("host") ?? "");
