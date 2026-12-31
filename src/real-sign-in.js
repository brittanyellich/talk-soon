import { needsProof, scopeFor } from "./shared/permissions.js";

const problem = (status, message, code = "Error") => Object.assign(new Error(message), { status, code });

// Signing in with a real account. The browser talks to the person's account
// host; our server only learns who they are.
export function createRealSignIn({ origin, service, sessions, identity, invited, everyone = false, plcUrl, connect = "https:" }) {
  const url = new URL(origin);
  const local = url.protocol === "http:";
  if (url.origin !== origin || (local && url.hostname !== "127.0.0.1")) throw new Error("ORIGIN must be https, or http://127.0.0.1 for testing.");
  const scope = scopeFor(service);
  const metadata = {
    client_id: local
      ? `http://localhost?${new URLSearchParams({ redirect_uri: `${origin}/`, scope })}`
      : `${origin}/oauth/client-metadata.json`,
    client_name: "Talk Soon",
    client_uri: origin,
    redirect_uris: [`${origin}/`],
    scope,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    application_type: "web",
    dpop_bound_access_tokens: true,
  };
  // Browsers only accept a "__Host-" cookie over https.
  const name = local ? "talksoon-test" : "__Host-talksoon";
  const cookieOf = (req) => (req.headers.cookie ?? "").split(/; */).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
  const setCookie = (value, age) =>
    ({ "set-cookie": `${name}=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Strict${local ? "" : "; Secure"}` });
  const mayUse = (did) => {
    if (!everyone && !invited.has(did)) throw problem(403, "Talk Soon is invitation only for now.", "NotInvited");
  };
  const fromOurPage = (req) => {
    if (req.headers.origin !== origin) throw problem(403, "Wrong origin");
  };

  const routes = {
    "GET /api/sign-in": async () => ({ value: { clientId: metadata.client_id, service, plcUrl, local } }),
    // Before anyone is sent to their account host.
    "POST /api/sign-in": async (req, { who }) => {
      const did = await identity.find(who);
      if (!did) throw problem(404, "We couldn't find that account. Check the handle and try again.", "NotFound");
      mayUse(did);
      return { value: { did } };
    },
    "POST /api/session": async (req, { token }) => {
      const { did, handle } = await sessions.check(token);
      mayUse(did);
      sessions.close(cookieOf(req));
      return { value: { did, handle }, headers: setCookie(sessions.open(did), 12 * 60 * 60) };
    },
    "DELETE /api/session": async (req) => {
      sessions.close(cookieOf(req));
      return { value: {}, headers: setCookie("", 0) };
    },
  };
  return {
    origin,
    files: { "/session.js": "dist/session.js" },
    // Their account host can be anywhere, so the page may connect to any.
    connect,
    documents: local ? {} : { "/oauth/client-metadata.json": metadata },
    routes: Object.fromEntries(Object.entries(routes).map(([route, work]) => [route, async (req, input) => {
      if (!route.startsWith("GET ")) fromOurPage(req);
      return work(req, input);
    }])),
    // Checked on every request. The page says who it thinks is signed in, because
    // two tabs share one cookie and could be different people.
    caller(req) {
      if (req.method !== "GET") fromOurPage(req);
      const did = sessions.who(cookieOf(req));
      if (!did || req.headers["x-person"] !== did) throw problem(401, "Sign in again.", "SignInAgain");
      mayUse(did);
      return did;
    },
    async prove(req, did, path, input) {
      if (!needsProof(req.method, path, input)) return;
      const person = await sessions.check(req.headers["x-sign-in-proof"] ?? "");
      if (person.did !== did) throw problem(401, "Sign in again.", "SignInAgain");
    },
    forget: (did) => sessions.closeAll(did),
  };
}
