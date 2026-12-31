import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createAgentGuide } from "./agent-guide.js";
import { answer } from "./mcp.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TYPES = {
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};
const FILES = new Map([
  ...["ernest.webp", "ernest-wave.webp", "ernest-smile.webp", "post.webp", "preview.png", "favicon.ico", "site.webmanifest",
    ...[16, 32, 48, 180, 192, 512].map((size) => `icon-${size}.png`)].map((n) => [
    `/${n}`,
    `public/${n}`,
  ]),
  ["/", "public/index.html"],
  ["/style.css", "public/style.css"],
  ["/start.js", "public/start.js"],
  ["/home.css", "public/home.css"],
  ["/home.js", "public/home.js"],
  ["/app.js", "public/app.js"],
  ["/agents.js", "public/agents.js"],
  ...["names", "dates", "letters", "person", "agent-words"].map((n) => [
    `/shared/${n}.js`,
    `src/shared/${n}.js`,
  ]),
]);

// The logo from the app's page, linking home from another page.
const brand = async () =>
  /<a class="brand"[^]*?<\/a>/.exec(await readFile(join(ROOT, "public/index.html"), "utf8"))[0]
    .replace('href="#/"', 'href="/"');

const MAX_BODY = 1_000_000;
async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    // Read a little past the limit without keeping it, so the answer gets
    // through. Hang up on anything far bigger.
    if (size > 10 * MAX_BODY) break;
    if (size <= MAX_BODY) chunks.push(chunk);
  }
  if (size > MAX_BODY) throw Object.assign(new Error("Too large"), { status: 413 });
  // Joined first: a character can be split between two chunks.
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Bad request"), { status: 400 });
  }
}

const reply = (res, status, value, headers = {}) => {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(JSON.stringify(value));
};

// Refuse other hostnames and other sites, so a web page can't drive this.
const guard = (req, port, origin) => {
  if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host))
    throw Object.assign(new Error("Wrong address"), { status: 403 });
  if (req.headers.origin && req.headers.origin !== origin)
    throw Object.assign(new Error("Wrong origin"), { status: 403 });
};

const listen = (handler, port) =>
  new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      try {
        await handler(req, res, server.address().port);
      } catch (error) {
        // Never log the error itself: it could hold what someone typed.
        if (!error.status) console.error(`request failed: ${error.name}`);
        reply(
          res,
          error.status ?? 500,
          {
            error: error.code ?? "Error",
            message: error.status ? error.message : "Something went wrong.",
          },
          handler.headers,
        );
      }
    });
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });

export async function startHost({ host, signIn, port, origin }) {
  const cors = {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": "authorization, content-type",
    vary: "origin",
  };
  const handler = async (req, res, actual) => {
    guard(req, actual, origin);
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      return res.end();
    }
    const url = new URL(req.url, "http://localhost");
    const name = url.pathname.replace(/^\/xrpc\//, "");
    const input =
      req.method === "POST" ? await body(req) : Object.fromEntries(url.searchParams);
    reply(res, 200, host.call(signIn.caller(req), name, input), cors);
  };
  handler.headers = cors;
  return listen(handler, port);
}

export async function startApp({ reminders, signIn, admins, clock, testRoutes = {}, port, hostUrl, callHost, guide = createAgentGuide(), log = console.error }) {
  const files = new Map([...FILES, ...Object.entries(signIn.files)]);
  // Checked on every request. Gives the admin's DID, or nothing.
  const adminOf = (req) => {
    try {
      const did = signIn.caller(req);
      return admins.has(did) ? did : null;
    } catch {
      return null;
    }
  };
  const routes = {
    "GET /api/settings": (did) => ({
      ...reminders.settings(did),
      ...(admins.has(did) && { admin: true }),
      ...(guide.online && { agentPage: true }),
    }),
    "PUT /api/delivery": (did, { on }) => reminders.setDelivery(did, on),
    "DELETE /api/me": (did) => {
      reminders.forget(did);
      signIn.forget?.(did);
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
      "DELETE /api/agents": (did, { id }) => {
        reminders.removeAgent(did, id);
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
    }),
    "PUT /api/reminder": (did, { letter, opensOn, timeZone }) => {
      reminders.set(did, letter, { opensOn, timeZone });
      return {};
    },
    "PUT /api/reminder/on": (did, { letter, on, opensOn, timeZone }) => {
      reminders.turn(did, letter, { on, opensOn, timeZone });
      return {};
    },
    "DELETE /api/reminder/waiting": (did, { letter, opensOn, timeZone }) => {
      reminders.removeWaiting(did, letter, { opensOn, timeZone });
      return {};
    },
    "DELETE /api/reminder": (did, { letter }) => {
      reminders.remove(did, letter);
      return {};
    },
  };
  // A request can arrive slowly. If any of these was turned off or deleted
  // meanwhile, the newer choice wins and the older request is refused.
  const undoneBy = (route, { on, letter }) => {
    if (route === "DELETE /api/me") return [];
    const turnsOn = {
      "PUT /api/delivery": on && ["delivery"],
      "PUT /api/dm": on && ["delivery", "dm"],
      "PUT /api/email": ["email"],
      "PUT /api/reminder": [letter],
      "PUT /api/reminder/on": on && [letter],
    };
    return ["account", ...(turnsOn[route] || [])];
  };
  const adminRoutes = {
    "GET /api/admin": (did) => ({ totals: reminders.totals(), tests: reminders.tests(did) }),
    "POST /api/admin/test": (did, { letter, timeZone }) => {
      reminders.addTest(did, letter, timeZone);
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
  const agentOwner = (req) => {
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    return token && reminders.agentOwner(token);
  };
  const mcp = async (req, res) => {
    const refuse = () => {
      const { status, headers, body: text } = guide.refuse(!!req.headers.authorization);
      res.writeHead(status, headers);
      res.end(text);
    };
    if (req.method !== "POST")
      return reply(res, 405, { error: "MethodNotAllowed", message: "Use POST." }, { allow: "POST" });
    if (!agentOwner(req)) return refuse();
    const message = await body(req);
    // Again, in case it was disconnected while the message was arriving.
    const did = agentOwner(req);
    if (!did) return refuse();
    const result = await answer(message, {
      did, reminders, log, instructions: guide.instructions, now: clock.now(), appUrl: `http://${req.headers.host}`,
      call: async (_, name, input) => callHost(did, name, input),
    });
    if (result) return reply(res, 200, result);
    res.writeHead(202);
    res.end();
  };
  const handler = async (req, res, actual) => {
    guard(req, actual, signIn.origin ?? `http://${req.headers.host}`);
    // Real sign-in only works at one address: cookies and sign-in are tied to it.
    if (signIn.origin && req.headers.host !== new URL(signIn.origin).host)
      throw Object.assign(new Error("Wrong address"), { status: 403 });
    const path = new URL(req.url, "http://localhost").pathname;
    const route = `${req.method} ${path}`;
    if (path === "/mcp" && guide.online) return mcp(req, res);
    if (signIn.routes && Object.hasOwn(signIn.routes, route)) {
      const { value, headers } = await signIn.routes[route](req, await body(req));
      return reply(res, 200, value, headers);
    }
    if (Object.hasOwn(open, route)) return reply(res, 200, await open[route](await body(req)));
    if (Object.hasOwn(routes, route)) {
      const did = signIn.caller(req);
      return reply(res, 200, await reminders.during(did, async (request) => {
        const input = await body(req);
        await signIn.prove?.(req, did, path, input);
        if (undoneBy(route, input).some((what) => request.stopped.has(what)))
          throw Object.assign(new Error("Your settings changed while this was on its way. Try again."), { status: 409 });
        return routes[route](did, input);
      }));
    }
    // Everyone else gets the same answer as for an address that doesn't exist.
    const admin = Object.hasOwn(adminRoutes, route) && adminOf(req);
    if (admin) return reply(res, 200, await adminRoutes[route](admin, await body(req)));
    if (req.method === "GET" && signIn.documents && Object.hasOwn(signIn.documents, path)) return reply(res, 200, signIn.documents[path]);
    if (req.method === "GET" && guide.metadata.has(path)) return reply(res, 200, guide.metadata.get(path));
    const written = req.method === "GET" && {
      "/llms.txt": () => ["text/plain; charset=utf-8", guide.llms],
      ...(guide.online && { "/agents": async () => [TYPES[".html"], guide.page(await brand())] }),
    }[path];
    if (!written && (req.method !== "GET" || !files.has(path)))
      return reply(res, 404, { error: "NotFound", message: "Not found." });
    const file = files.get(path);
    const [type, content] = written
      ? await written()
      : [TYPES[extname(file)], await readFile(join(ROOT, file))];
    res.writeHead(200, {
      "content-type": type,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; manifest-src 'self'; connect-src 'self' ${signIn.connect ?? hostUrl}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'`,
    });
    res.end(content);
  };
  return listen(handler, port);
}
