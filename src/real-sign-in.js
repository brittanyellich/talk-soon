import { needsProof, scopeFor } from "./shared/permissions.js";

const problem = (status, message, code = "Error") => Object.assign(new Error(message), { status, code });

// Signing in with a real account. The browser talks to the person's account
// host; our server only learns who they are.
export function createRealSignIn({ origin, service, sessions, identity, invited, everyone = false, plcUrl, connect = "https:" }) {
  const url = new URL(origin);
  const local = url.protocol === "http:";
  if (url.origin !== origin || (local && url.hostname !== "127.0.0.1")) throw new Error("ORIGIN must be https, or http://127.0.0.1 for testing.");
  const scope = scopeFor(service);
  // At exactly this address, account hosts show our name as just "talksoon.at".
  // Anywhere else, they show the whole address. Moving it signs everyone out.
  const address = "/oauth-client-metadata.json";
  const metadata = {
    client_id: local
      ? `http://localhost?${new URLSearchParams({ redirect_uri: `${origin}/`, scope })}`
      : `${origin}${address}`,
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
  const cookieOf = (request) => (request.headers.get("cookie") ?? "").split(/; */).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
  const setCookie = (value, age) =>
    ({ "set-cookie": `${name}=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Strict${local ? "" : "; Secure"}` });
  // Someone who isn't invited and someone who doesn't exist get the same answer,
  // so trying handles says nothing more than who can sign in.
  const notInvited = () =>
    problem(403, "We couldn't find an invitation for that account. Talk Soon is invitation only for now. Check the handle and try again.", "NotInvited");
  const mayUse = (did) => {
    if (!everyone && !invited.has(did)) throw notInvited();
  };
  const fromOurPage = (request) => {
    if (request.headers.get("origin") !== origin) throw problem(403, "Wrong origin");
  };

  const routes = {
    "GET /api/sign-in": async () => ({ value: { clientId: metadata.client_id, service, plcUrl, local } }),
    // Before anyone is sent to their account host.
    "POST /api/sign-in": async (request, { who }) => {
      const did = await identity.find(who);
      if (!did && !everyone) throw notInvited();
      if (!did) throw problem(404, "We couldn't find that account. Check the handle and try again.", "NotFound");
      mayUse(did);
      return { value: { did } };
    },
    "POST /api/session": async (request, { token }) => {
      const { did, handle } = await sessions.check(token, mayUse);
      sessions.close(cookieOf(request));
      return { value: { did, handle }, headers: setCookie(sessions.open(did), 12 * 60 * 60) };
    },
    "DELETE /api/session": async (request) => {
      sessions.close(cookieOf(request));
      return { value: {}, headers: setCookie("", 0) };
    },
  };
  return {
    origin,
    files: { "/session.js": "dist/session.js" },
    // Their account host can be anywhere, so the page may connect to any.
    connect,
    documents: local ? {} : { [address]: metadata },
    routes: Object.fromEntries(Object.entries(routes).map(([route, work]) => [route, async (request, input) => {
      if (!route.startsWith("GET ")) fromOurPage(request);
      return work(request, input);
    }])),
    // Checked on every request. The page says who it thinks is signed in, because
    // two tabs share one cookie and could be different people.
    caller(request) {
      if (request.method !== "GET") fromOurPage(request);
      const did = sessions.who(cookieOf(request));
      if (!did || request.headers.get("x-person") !== did) throw problem(401, "Sign in again.", "SignInAgain");
      mayUse(did);
      return did;
    },
    async prove(request, did, path, input) {
      if (!needsProof(request.method, path, input)) return;
      await sessions.check(request.headers.get("x-sign-in-proof") ?? "", (from) => {
        if (from !== did) throw problem(401, "Sign in again.", "SignInAgain");
      });
    },
    forget: (did) => sessions.closeAll(did),
  };
}
