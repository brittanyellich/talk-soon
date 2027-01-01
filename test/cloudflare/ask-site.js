// Uses the whole site on Cloudflare's runtime, and prints how it went.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { pageFor } from "../../src/page.js";

const ROBIN = "did:plc:" + "a2".repeat(12);
const made = (what) => fetch(`http://127.0.0.1:4491/${what}`).then((res) => res.text());
const logins = { admin: await made("login/admin"), site: await made("login/site") };
let cookie;
async function ask(path, { login = path.includes("admin") ? "admin" : "site", method = "GET", input, proof } = {}) {
  // Not fetch: it won't say it's for another address.
  const sending = request({ host: "127.0.0.1", port: 4490, path, method, headers: {
      host: "talksoon.at", "cf-connecting-ip": "192.0.2.1", "x-person": ROBIN, origin: "https://talksoon.at",
      ...(logins[login] && { "cf-access-jwt-assertion": logins[login] }), ...(cookie && { cookie }), ...(proof && { "x-sign-in-proof": proof }),
  } });
  sending.end(input && JSON.stringify(input));
  const [res] = await once(sending, "response");
  const text = Buffer.concat(await res.toArray()).toString("utf8");
  let body;
  try { body = JSON.parse(text); } catch {}
  return { status: res.statusCode, text, body, headers: res.headers };
}
let failed = 0;
let passed = 0;
function check(name, pass, detail) {
  if (pass) return void passed++;
  failed++;
  console.log("FAILED:", name, detail ?? "");
}

// The login in front.
for (const path of ["/", "/admin", "/health", "/app.js", "/api/settings", "/api/admin"])
  check(`${path} without a login`, (await ask(path, { login: "none" })).status === 404);
check("Admin with the site's login", (await ask("/admin", { login: "site" })).status === 404);
check("the site with Admin's login", (await ask("/", { login: "admin" })).status === 404);
const metadata = await ask("/oauth/client-metadata.json", { login: "none" });
check("the sign-in file is public", metadata.status === 200 && metadata.body.client_id === "https://talksoon.at/oauth/client-metadata.json");

// Pages and files, exactly as built.
const expected = pageFor(readFileSync("public/index.html", "utf8"), { dm: false, email: false });
for (const path of ["/", "/admin"]) {
  const page = await ask(path);
  check(`${path} is the page we built`, page.status === 200 && page.text === expected, page.status);
  check(`${path} has its rules`, page.headers["content-security-policy"]?.includes("default-src 'none'"));
}
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
check("a file is the one we built", hash((await ask("/app.js")).text) === hash(readFileSync("public/app.js", "utf8")));

// Signing in.
check("nobody is signed in", (await ask("/api/settings")).status === 401);
const session = await ask("/api/session", { method: "POST", input: { token: await made("proof") } });
check("signing in", session.status === 200 && session.body.did === ROBIN, session.text);
cookie = session.headers["set-cookie"]?.[0].split(";")[0];
const settings = await ask("/api/settings");
check("settings", settings.status === 200 && settings.body.admin === true, settings.text);
check("DMs can't be turned on", (await ask("/api/dm", { method: "PUT", input: { on: true } })).status === 409);
check("delivery off", (await ask("/api/delivery", { method: "PUT", input: { on: false } })).body?.delivery === false);
check("delivery on needs proof", (await ask("/api/delivery", { method: "PUT", input: { on: true } })).status === 401);
const on = await ask("/api/delivery", { method: "PUT", input: { on: true }, proof: await made("proof") });
check("delivery on with proof", on.body?.delivery === true, on.text);

// The alarm runs the first daily job by itself.
await wait(3000);
const health = await ask("/health");
check("health", health.status === 200 && health.text === "OK", `${health.status} ${health.text}`);
const admin = await ask("/api/admin");
check("Admin", admin.status === 200 && admin.body.problems?.length === 0 && admin.body.switches?.sending.on === false && admin.body.ledger?.unconfirmed === 0, admin.text);
check("every part has the same version", JSON.stringify(admin.body?.versions) === JSON.stringify({ office: "made-up-version", ledger: "made-up-version", front: "made-up-version" }), admin.text);
check("sending on needs proof", (await ask("/api/admin/switch", { method: "PUT", input: { name: "sending", on: true } })).status === 401);
const sending = await ask("/api/admin/switch", { method: "PUT", input: { name: "sending", on: true }, proof: await made("proof") });
check("sending on with proof", sending.status === 200, sending.text);
check("a test letter", (await ask("/api/admin/test", { method: "POST", input: { letter: "3kabcdefghij2", timeZone: "UTC" } })).status === 200);
const after = (await ask("/api/admin")).body;
check("they're in Admin", after?.switches?.sending.on === true && after.tests?.length === 1);

check("ending everyone's sessions", (await ask("/api/admin/end-sessions", { method: "POST" })).status === 200);
check("they've ended", (await ask("/api/settings")).status === 401);
const tries = [];
for (let i = 0; i < 12; i++) tries.push((await ask("/api/sign-in", { method: "POST", input: { who: "nobody.example.com" } })).status);
check("too many sign-ins", tries[0] === 403 && tries.at(-1) === 429, tries.join());

console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed || !passed ? 1 : 0;
