import { createAgentGuide } from "./agent-guide.js";
import { onlyThisComputer } from "./addresses.js";
import { answer } from "./mcp.js";
import { turnsOff } from "./limits.js";
import { pageFor } from "./page.js";
import { answerUnsubscribe, UNSUBSCRIBE } from "./unsubscribe.js";

// Everything our server answers, as functions that take a web Request and give
// a Response. Nothing here knows what it runs on: server.js connects it to Node.
const TYPES = {
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};
export const FILES = new Map([
  ...["ernest.webp", "ernest-wave.webp", "ernest-smile.webp", "post.webp", "preview.png", "favicon.ico", "site.webmanifest",
    ...[16, 32, 48, 180, 192, 512].map((size) => `icon-${size}.png`)].map((n) => [
    `/${n}`,
    `public/${n}`,
  ]),
  ["/", "public/index.html"],
  // The same page. app.js shows Admin there, and its numbers need more than this.
  ["/admin", "public/index.html"],
  ["/style.css", "public/style.css"],
  ["/start.js", "public/start.js"],
  ["/home.css", "public/home.css"],
  ["/home.js", "public/home.js"],
  ["/app.js", "public/app.js"],
  ["/agents.js", "public/agents.js"],
  ...["names", "dates", "letters", "person", "agent-words", "choices", "draft"].map((n) => [
    `/shared/${n}.js`,
    `src/shared/${n}.js`,
  ]),
]);

// Each page is part of "/", such as "/#/privacy". These are for people who type
// the plain address. Nothing from the address they typed is ever copied, and
// pages that need something more in the link, such as a letter, aren't here.
const PLAIN = new Map(["privacy", "about", "letters", "settings", "write", "sign-in"]
  .flatMap((page) => [`/${page}`, `/${page}/`].map((path) => [path, `/#/${page}`])));

// Nothing the app sends us is near this. Letters go to the person's own account.
const MAX_BODY = 16 * 1024;
const MAX_LETTER_BODY = 1_000_000; // For what can have a whole letter in it.
async function body(request, max = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    // Read a little past the limit without keeping it, so the answer gets
    // through. Hang up on anything far bigger.
    if (size > 10 * max) break;
    if (size <= max) chunks.push(chunk);
  }
  if (size > max) throw Object.assign(new Error("Too large"), { status: 413 });
  // Joined first: a character can be split between two chunks.
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await new Blob(chunks).arrayBuffer());
  if (!text) return {};
  let value = null;
  try {
    value = JSON.parse(text);
  } catch {}
  if (value === null) throw Object.assign(new Error("Bad request"), { status: 400 });
  return value;
}

const reply = (status, value, headers = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });

// Refuse other hostnames and other sites, so a web page can't drive this.
const guard = (request, hosts, origin, anyOrigin = false) => {
  if (!hosts.includes(request.headers.get("host")))
    throw Object.assign(new Error("Wrong address"), { status: 403 });
  if (!anyOrigin && request.headers.get("origin") && request.headers.get("origin") !== origin)
    throw Object.assign(new Error("Wrong origin"), { status: 403 });
};

// `hosts` is the list of addresses this answers at. What goes wrong becomes an
// answer too.
export const answering = (handler, headers) => async (request, hosts) => {
  try {
    return await handler(request, hosts);
  } catch (error) {
    // Never log the error itself: it could hold what someone typed.
    if (!error.status) console.error(`request failed: ${error.name}`);
    return reply(
      error.status ?? 500,
      {
        error: error.code ?? "Error",
        message: error.status ? error.message : "Something went wrong.",
        ...(error.code === "LetterChanged" && { version: error.version }),
      },
      { ...headers, ...(error.retryAfter && { "retry-after": String(error.retryAfter) }) },
    );
  }
};

// The made-up account host.
export function createHost({ host, signIn, origin }) {
  const cors = {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": "authorization, content-type",
    vary: "origin",
  };
  return answering(async (request, hosts) => {
    guard(request, hosts, origin);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    const name = url.pathname.replace(/^\/xrpc\//, "");
    const input = request.method === "POST" ? await body(request, MAX_LETTER_BODY) : Object.fromEntries(url.searchParams);
    return reply(200, host.call(signIn.caller(request), name, input), cors);
  }, cors);
}

// `read` gives what's in one of our own files. `allows` says whether we answer a
// request at all. `adminOpen` says whether Admin is open at all. If it
// isn't given, it's closed. It's only ever open to `admins`.
// `opening` gives who can use the site, for Admin: see opening.js.
// `dmAccount` is our own account, if this site sends DMs. `limits` counts
// requests by account.
export function createApp({ reminders, signIn, admins, clock, read, testRoutes = {}, hostUrl, callHost, guide = createAgentGuide(), log = console.error, allows = onlyThisComputer, adminOpen = () => false, opening, dmAccount, limits }) {
  const documents = { ...signIn.documents, ...dmAccount?.documents };
  const files = new Map([...FILES, ...Object.entries(signIn.files)]);
  // The logo from the app's page, linking home from another page.
  const brand = async () =>
    /<a class="brand"[^]*?<\/a>/.exec(new TextDecoder().decode(await read("public/index.html")))[0].replace('href="#/"', 'href="/"');
  const page = async () => pageFor(new TextDecoder().decode(await read("public/index.html")), reminders.canSend);
  // Checked on every request. Gives the admin's DID, or nothing.
  const isAdmin = (did) => adminOpen() === true && admins.has(did);
  const adminOf = (request) => {
    try {
      const did = signIn.caller(request);
      return isAdmin(did) ? did : null;
    } catch {
      return null;
    }
  };
  const routes = {
    "GET /api/settings": (did) => ({
      ...reminders.settings(did),
      paused: reminders.paused(),
      ...(isAdmin(did) && { admin: true }),
      ...(guide.online && { agentPage: true }),
    }),
    "PUT /api/delivery": (did, { on }) => reminders.setDelivery(did, on),
    // Their sign-ins end in the same step: see `deleted` in reminders.js. Ending them
    // here could end a new one.
    "DELETE /api/me": async (did) => {
      await reminders.forget(did);
      return {};
    },
    // Says only that a letter was sealed in the browser. Not which one.
    "POST /api/sealed": () => {
      reminders.countSealed("browser");
      return {};
    },
    ...(guide.online && {
      "GET /api/agents": (did) => ({ agents: reminders.agents(did) }),
      "POST /api/agents": (did, { name }) => reminders.addAgent(did, name),
      "DELETE /api/agents": async (did, { id }) => {
        await reminders.removeAgent(did, id);
        return {};
      },
    }),
    "POST /api/imported": () => {
      reminders.countImported();
      return {};
    },
    "PUT /api/reminder/read": (did, { letter }) => {
      reminders.read(did, letter);
      return {};
    },
    "PUT /api/dm": (did, { on }) => reminders.setDm(did, on),
    "PUT /api/email": (did, { email }) => reminders.setEmail(did, email),
    "DELETE /api/email": (did) => reminders.removeEmail(did),
    "GET /api/reminders": (did) => ({
      reachable: reminders.reachable(did),
      reminders: reminders.list(did),
      room: reminders.room(did),
    }),
    "PUT /api/reminder": async (did, { letter, opensOn, timeZone, version = null }) => {
      await reminders.set(did, letter, { opensOn, timeZone }, version);
      return {};
    },
    "PUT /api/reminder/on": async (did, { letter, on, opensOn, timeZone, version = null }) => {
      await reminders.turn(did, letter, { on, opensOn, timeZone }, version);
      return {};
    },
    "DELETE /api/reminder/waiting": async (did, { letter, opensOn, timeZone }) => {
      await reminders.removeWaiting(did, letter, { opensOn, timeZone });
      return {};
    },
    "DELETE /api/reminder": async (did, { letter }) => {
      await reminders.remove(did, letter);
      return {};
    },
  };
  // A request can arrive slowly. If any of these was turned off or deleted
  // meanwhile, the newer choice wins and the older request is refused.
  const undoneBy = (route, { on, letter }) => {
    const turnsOn = {
      "PUT /api/delivery": on && ["delivery"],
      "PUT /api/dm": on && ["delivery", "dm"],
      "PUT /api/email": ["email"],
      "PUT /api/reminder": [letter],
      "PUT /api/reminder/on": on && [letter],
    };
    return turnsOn[route] || [];
  };
  // What works before a deletion is finished. Signing out does too.
  const LEAVING_CAN = ["GET /api/settings", "GET /api/reminders", "DELETE /api/me"];
  const changedMeanwhile = () =>
    Object.assign(new Error("Your settings changed while this was on its way. Try again."), { status: 409 });
  // The switch for agents isn't connected to anything yet.
  const hasSwitch = (name) => name === "sending" || (name === "dms" && reminders.canSend.dm);
  const adminRoutes = {
    "GET /api/admin": async (did) => ({
      totals: reminders.totals(), tests: reminders.tests(did), pretend: reminders.pretends,
      switches: Object.fromEntries(Object.entries(await reminders.switches()).filter(([name]) => hasSwitch(name))),
      waits: reminders.waits(), unfinished: reminders.unfinished(), leaving: reminders.leaving(),
      ...(opening && { opening: opening() }),
      ...(dmAccount && { dmAccount: { did: dmAccount.did, ...dmAccount.status() } }),
    }),
    ...(dmAccount && {
      "POST /api/admin/dm-account/connect": async () => ({ url: await dmAccount.connect() }),
      "POST /api/admin/dm-account/finish": async (did, answer, stillAdmin) => {
        await dmAccount.finish(answer, stillAdmin);
        reminders.dmsConnected();
        return {};
      },
    }),
    // Turning one on needs the number the admin saw, which goes up with every
    // change. So an older "on" can't undo a newer pause, however long it took to
    // get here. Nothing waits between this and turning it on.
    "PUT /api/admin/switch": (did, { name, on, number }) => {
      if (!hasSwitch(name)) throw Object.assign(new Error("This site doesn't have that switch."), { status: 400 });
      if (on === true && number !== reminders.switchNumber(name)) throw changedMeanwhile();
      return reminders.setSwitch(name, on);
    },
    "POST /api/admin/test": async (did, { letter, timeZone }) => {
      await reminders.addTest(did, letter, timeZone);
      return {};
    },
    "DELETE /api/admin/test": async (did, { letter }) => {
      if (!reminders.removeTest(did, letter)) return null;
      return {};
    },
  };
  // No sign-in. For the first, the confirmation link is the proof.
  const open = {
    "POST /api/confirm": ({ token }) => {
      reminders.confirmEmail(token);
      return {};
    },
    ...testRoutes,
  };
  // Agents. Each request brings the token its person was given when connecting.
  const agentOwner = (request) => {
    const token = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    return token && reminders.agentOwner(token);
  };
  const mcp = async (request) => {
    const refuse = () => {
      const { status, headers, body: text } = guide.refuse(!!request.headers.get("authorization"));
      return new Response(text, { status, headers });
    };
    if (request.method !== "POST")
      return reply(405, { error: "MethodNotAllowed", message: "Use POST." }, { allow: "POST" });
    if (!agentOwner(request)) return refuse();
    const message = await body(request, MAX_LETTER_BODY);
    // Again, in case it was disconnected while the message was arriving.
    const did = agentOwner(request);
    if (!did) return refuse();
    const result = await answer(message, {
      did, reminders, log, instructions: guide.instructions, now: clock.now(), appUrl: signIn.origin ?? `http://${request.headers.get("host")}`,
      call: async (_, name, input) => callHost(did, name, input),
    });
    return result ? reply(200, result) : new Response(null, { status: 202 });
  };
  return answering(async (request, hosts) => {
    const path = new URL(request.url).pathname;
    // Mail apps send this one themselves, and a browser sends its origin as
    // "null" from that page. The link is the proof, and it can't do anything else.
    const unsubscribes = request.method === "POST" && path === UNSUBSCRIBE;
    guard(request, hosts, signIn.origin ?? `http://${request.headers.get("host")}`, unsubscribes);
    // Real sign-in only works at one address: cookies and sign-in are tied to it.
    if (signIn.origin && request.headers.get("host") !== new URL(signIn.origin).host)
      throw Object.assign(new Error("Wrong address"), { status: 403 });
    const nowhere = () => reply(404, { error: "NotFound", message: "Not found." });
    const safe = {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; manifest-src 'self'; connect-src 'self' ${signIn.connect ?? hostUrl}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'`,
    };
    // Only these exact addresses. `allows` refuses any other with a slash at the end.
    if (["GET", "HEAD"].includes(request.method) && PLAIN.has(path))
      return new Response(null, { status: 302, headers: { ...safe, location: PLAIN.get(path) } });
    if (!(await allows(request))) return nowhere();
    if (path === UNSUBSCRIBE) return answerUnsubscribe(request, { unsubscribe: reminders.unsubscribe, log });
    // Everything but our own files waits until the ledger and the database agree.
    if (/^\/(api\/|mcp$)/.test(path)) await reminders.ready();
    const route = `${request.method} ${path}`;
    if (path === "/mcp" && guide.online) return mcp(request);
    if (signIn.routes && Object.hasOwn(signIn.routes, route)) {
      const { value, headers } = await signIn.routes[route](request, await body(request));
      return reply(200, value, headers);
    }
    if (Object.hasOwn(open, route)) return reply(200, await open[route](await body(request)));
    if (Object.hasOwn(routes, route)) {
      const did = signIn.caller(request, true);
      return reply(200, await reminders.during(did, async ({ undone }) => {
        const input = await body(request);
        // Even when the site isn't open to them, nobody is stuck with reminders they
        // can't stop, or an account they can't delete.
        if (route !== "GET /api/settings" && !turnsOff(request.method, path, input)) signIn.mayUse?.(did);
        // Before checking a proof, because that asks another server.
        await limits?.account(did, request.method, path, input);
        // Someone who asked to be deleted, and it isn't done yet. That comes first.
        const isFine = LEAVING_CAN.includes(route);
        if (!isFine && (await reminders.finishLeaving(did))) {
          signIn.caller(request, true); // They're signed out now.
          throw changedMeanwhile();
        }
        await signIn.prove?.(request, did, path, input);
        if (isFine) signIn.caller(request, true); // Maybe deleted meanwhile.
        else if (undone(...undoneBy(route, input))) throw changedMeanwhile();
        return routes[route](did, input);
      }));
    }
    // Everyone else gets the same answer as for an address that doesn't exist.
    const admin = Object.hasOwn(adminRoutes, route) && adminOf(request);
    if (admin) {
      const input = await body(request);
      await limits?.account(admin, request.method, path, input);
      await signIn.prove?.(request, admin, path, input);
      // Again, in case Admin closed while that was arriving.
      const stillAdmin = () => adminOf(request) === admin;
      const value = stillAdmin() ? await adminRoutes[route](admin, input, stillAdmin) : null;
      return value ? reply(200, value) : nowhere();
    }
    if (request.method === "GET" && Object.hasOwn(documents, path)) return reply(200, documents[path]);
    if (request.method === "GET" && guide.metadata.has(path)) return reply(200, guide.metadata.get(path));
    const written = request.method === "GET" && {
      "/llms.txt": () => ["text/plain; charset=utf-8", guide.llms],
      ...(guide.online && { "/agents": async () => [TYPES[".html"], guide.page(await brand())] }),
    }[path];
    if (path === "/admin" && adminOpen() !== true) return nowhere();
    if (!written && (request.method !== "GET" || !files.has(path)))
      return nowhere();
    const file = files.get(path);
    const [type, content] = written
      ? await written()
      : [TYPES[/\.\w+$/.exec(file)[0]], await (file === "public/index.html" ? page() : read(file))];
    return new Response(content, { headers: { ...safe, "content-type": type } });
  });
}
