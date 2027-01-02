import { NO_NEW_PEOPLE, OPEN } from "./opening.js";
import { tidyHandle } from "./identity.js";
import { needsProof, scopeFor } from "./shared/permissions.js";

const problem = (status, message, code = "Error") => Object.assign(new Error(message), { status, code });

// Signing in with a real account. The browser talks to the person's account
// host; our server only learns who they are.
// `opening` says who can sign in: see opening.js. `signedIn(did)` runs when someone
// has, but not when their page only needs a new session.
export function createRealSignIn({ origin, service, sessions, identity, opening, signedIn = () => {}, finishLeaving = async () => false, plcUrl, connect = "https:" }) {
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
  const notOpen = () => opening.state() === NO_NEW_PEOPLE
    ? problem(403, "Talk Soon isn't taking new people right now. Only people who already use it can sign in.", "NotOpen")
    : problem(403, "We can't sign you in with that account. Talk Soon isn't open to everyone right now. If you were invited, check the handle.", "NotOpen");
  const mayUse = (did) => {
    if (!opening.mayUse(did)) throw notOpen();
  };
  // Before we know it's really them. While only the invite list counts, someone
  // who isn't on it and someone who doesn't exist get the same answer, so trying
  // handles says nothing more than who can sign in. When no new people can join,
  // this lets everyone go on, or trying handles would say who uses Talk Soon.
  const onlyListed = () => ![OPEN, NO_NEW_PEOPLE].includes(opening.state());
  const mayTry = (did) => {
    if (onlyListed()) mayUse(did);
  };
  const fromOurPage = (request) => {
    if (request.headers.get("origin") !== origin) throw problem(403, "Wrong origin");
  };

  const routes = {
    "GET /api/sign-in": async () => ({ value: { clientId: metadata.client_id, service, plcUrl, local } }),
    // Before anyone is sent to their account host.
    "POST /api/sign-in": async (request, { who }) => {
      const typed = tidyHandle(who);
      if (!typed.startsWith("did:") && (!typed.includes(".") || typed.includes("@")))
        throw problem(400, "Type your full handle, like name.bsky.social.", "NotAHandle");
      const did = await identity.find(typed);
      if (!did && onlyListed()) throw notOpen();
      if (!did) throw problem(404, "We couldn't find that account. Check the handle and try again.", "NotFound");
      mayTry(did);
      return { value: { did } };
    },
    // `again` is from a page that was already signed in and needs a new session. It
    // can't add someone who has deleted their account: only signing in can.
    "POST /api/session": (request, { token, again }) => opening.arrive(async (arriving) => {
      const { did, handle } = await sessions.check(token, (from) => {
        arriving.did = from;
        mayTry(from);
      }, (from) => {
        if (again === true && !opening.hasJoined(from)) throw problem(401, "Sign in again.", "SignInEnded");
        mayUse(from);
      });
      // Deleted while we were checking.
      const refused = () => problem(401, "Sign in again.", "SignInAgain");
      if (arriving.gone || arriving.asked) throw refused();
      // A deletion they asked for before comes first, or this is refused. Then it's a
      // new start, if they can still join.
      const isNew = await finishLeaving(did);
      if (arriving.asked || (arriving.gone && !isNew)) throw refused();
      if (isNew) {
        if (again === true) throw problem(401, "Sign in again.", "SignInEnded");
        mayUse(did);
      }
      sessions.close(cookieOf(request));
      const cookie = sessions.open(did);
      opening.join(did);
      if (again !== true) signedIn(did);
      return { value: { did, handle }, headers: setCookie(cookie, 12 * 60 * 60) };
    }),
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
    // `always` also gives someone who can't use the site now: see mayUse.
    caller(request, always = false) {
      if (request.method !== "GET") fromOurPage(request);
      const did = sessions.who(cookieOf(request));
      if (!did || request.headers.get("x-person") !== did) throw problem(401, "Sign in again.", "SignInAgain");
      if (!always) mayUse(did);
      return did;
    },
    // Refuses someone who can't use the site now. They can still see their settings,
    // turn things off and delete their account.
    mayUse,
    async prove(request, did, path, input) {
      if (!needsProof(request.method, path, input)) return;
      await sessions.check(request.headers.get("x-sign-in-proof") ?? "", (from) => {
        if (from !== did) throw problem(401, "Sign in again.", "SignInAgain");
      });
    },
  };
}
