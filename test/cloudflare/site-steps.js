// Uses the whole site on Cloudflare's runtime, and prints how it went. Each step
// is a fresh start of the runtime with the same databases:
//
//   starts   only that a new site starts and answers
//   first    everything from a new site up to a pause, with one DM partway
//   paused   still paused, and nothing goes out
//   forced   with FORCE_OFF=sending
//   after    without it again. Off until it's turned on, then the rest goes out
//
// "first" takes more than five minutes, because that's how long a test letter
// takes to arrive.
import "./by-hand.js";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { FILES } from "../../src/handler.js";
import { ROBIN, SAM, US } from "../made-up/internet.js";

const step = process.argv[2];
const made = (what) => fetch(`http://127.0.0.1:4491/${what}`).then((res) => res.text());
const sent = async () => (await made("sent")).split("\n").filter(Boolean).sort().join();
let cookie;
async function ask(method, path, input, { proof = false, headers } = {}) {
  // Not fetch: it won't say it's for another address.
  const sending = request({ host: "127.0.0.1", port: 4490, path, method, headers: {
    host: "talksoon.at", "cf-connecting-ip": "192.0.2.1", "x-person": ROBIN, origin: "https://talksoon.at",
    ...(cookie && { cookie }), ...(proof && { "x-sign-in-proof": await made("proof") }), ...headers,
  } });
  sending.end(input && JSON.stringify(input));
  const [res] = await once(sending, "response");
  const bytes = Buffer.concat(await res.toArray());
  const text = bytes.toString("utf8");
  let body;
  try { body = JSON.parse(text); } catch {}
  return { status: res.statusCode, text, bytes, body, headers: res.headers };
}
let failed = 0;
let passed = 0;
function check(name, pass, detail = "") {
  if (pass) return void passed++;
  failed++;
  console.log("FAILED:", name, typeof detail === "string" ? detail.slice(0, 600) : detail);
}
const fine = async (name, answer) => { const got = await answer; check(name, got.status === 200, `${got.status} ${got.text}`); return got.body; };
const switches = async () => (await ask("GET", "/api/admin")).body?.switches;
const turn = async (name, on) => ask("PUT", "/api/admin/switch", { name, on, number: (await switches())[name].number });
async function signIn() {
  const session = await ask("POST", "/api/session", { token: await made("proof") });
  check("signing in", session.status === 200 && session.body.did === ROBIN, session.text);
  cookie = session.headers["set-cookie"]?.[0].split(";")[0];
}
// Waits until it's true, for up to that many seconds.
async function until(seconds, is) {
  for (let i = 0; i < seconds; i++) {
    if (await is()) return true;
    await wait(1000);
  }
  return false;
}
const isPaused = (s) => s?.sending.on === false && s.sending.saved === true;
// A minute of trying to make it send.
async function nothingGoesOut(name, before) {
  for (let i = 0; i < 20; i++) {
    await ask("GET", "/");
    await wait(1000);
  }
  check(`${name}: nothing goes out`, (await sent()) === before, await sent());
}
// One DM was partway, and one confirmation email was asked for.
const BEFORE = "dm,email";

const steps = {
  // Only that it starts and answers. This runs for every pull request.
  async starts() {
    const page = await ask("GET", "/");
    check("the page is the one we built", page.status === 200 && page.text === readFileSync("public/index.html", "utf8"), `${page.status} ${page.text}`);
    const plain = await ask("GET", "/privacy/?next=https://example.com");
    check("a page's plain address goes to it", plain.status === 302 && plain.headers.location === "/#/privacy", `${plain.status} ${plain.headers.location}`);
    for (const path of ["//example.com", "/privacy//example.com", "/%70rivacy"]) check(`${path} is nothing`, (await ask("GET", path)).status === 404);
    check("the sign-in details", (await ask("GET", "/api/sign-in")).body?.service, "missing");
    check("anyone can sign in", (await ask("POST", "/api/sign-in", { who: SAM })).status === 200);
    // The deploy looks for these two as well.
    check("the page for Admin is there, and Admin isn't", (await ask("GET", "/admin")).status === 200 && (await ask("GET", "/api/admin")).status === 404);
    await signIn();
    await fine("settings", ask("GET", "/api/settings"));
    await fine("turning DMs off", ask("PUT", "/api/dm", { on: false }));
    const isWell = async () => (await ask("GET", "/health")).status === 200;
    check("health", await until(90, isWell));
  },
  async first() {
    const page = await ask("GET", "/");
    check("the page is the one we built", page.status === 200 && page.text === readFileSync("public/index.html", "utf8"));
    check("it has its rules", page.headers["content-security-policy"]?.includes("default-src 'none'"));
    // The page for each of these can change, so it's checked above.
    for (const [path, file] of [...FILES].filter(([, file]) => file !== "public/index.html")) check(`${path} is the one we built`, (await ask("GET", path)).bytes.equals(readFileSync(file)));
    check("the sign-in script is there", (await ask("GET", "/session.js")).bytes.length > 100_000);
    for (const path of ["/health/", "/%61dmin", "//admin", "/Admin", "/nothing"]) check(`${path} is nothing`, (await ask("GET", path)).status === 404);
    check("another address", (await ask("GET", "/", null, { headers: { host: "elsewhere.example.com" } })).status === 403);
    for (const path of ["/oauth-client-metadata.json", "/oauth/dm-client-metadata.json"]) check(`${path} is public`, (await ask("GET", path)).body?.client_id === `https://talksoon.at${path}`);
    check("the old address for it is nothing", (await ask("GET", "/oauth/client-metadata.json")).status === 404);
    check("nobody is signed in", (await ask("GET", "/api/settings")).status === 401);
    check("anyone can sign in", (await ask("POST", "/api/sign-in", { who: SAM })).status === 200);
    // The deploy looks for these two as well.
    check("the page for Admin is there, and Admin isn't", (await ask("GET", "/admin")).status === 200 && (await ask("GET", "/api/admin")).status === 404);

    await signIn();
    check("they're an admin", (await ask("GET", "/api/settings")).body?.admin === true);
    const start = await switches();
    check("everything starts off", start?.sending.on === false && start.dms.on === false, JSON.stringify(start));
    check("turning on needs the newest number", (await ask("PUT", "/api/admin/switch", { name: "sending", on: true })).status === 409);
    await fine("asking to connect", ask("POST", "/api/admin/dm-account/connect", {}, { proof: true }));
    await fine("connecting", ask("POST", "/api/admin/dm-account/finish", JSON.parse(await made("yes")), { proof: true }));
    const admin = (await ask("GET", "/api/admin")).body;
    check("it's connected", admin?.dmAccount?.connected === true && admin.dmAccount.did === US, JSON.stringify(admin));
    for (const name of ["sending", "dms"]) check(`turning on ${name}`, (await turn(name, true)).body?.on === true);
    await fine("DMs on", ask("PUT", "/api/dm", { on: true }));
    await fine("adding an address", ask("PUT", "/api/email", { email: "robin@example.com" }, { proof: true }));
    const email = JSON.parse(await made("email"));
    check("the confirmation email", email.to === "robin@example.com" && email.from.email === "hello@talksoon.at", JSON.stringify(email));
    await fine("confirming it", ask("POST", "/api/confirm", { token: /#\/confirm\/([\w-]+)/.exec(email.text)?.[1] }));
    await made("hold");
    for (const letter of ["3kabcdefghij2", "3kabcdefghij3"]) await fine("a test letter", ask("POST", "/api/admin/test", { letter, timeZone: "UTC" }));
    const health = await ask("GET", "/health");
    check("health", health.status === 200 && health.text === "OK", `${health.status} ${health.text}`);

    check("the alarm starts the first DM", await until(330, async () => (await sent()) === BEFORE), await sent());
    const paused = await turn("sending", false);
    check("pausing while it's partway", paused.body?.on === false && paused.body.saved === true, paused.text);
  },
  async paused() {
    await nothingGoesOut("after a restart", BEFORE);
    await signIn();
    const now = await switches();
    check("still paused", isPaused(now) && now.dms.on === true, JSON.stringify(now));
    await nothingGoesOut("after looking", BEFORE);
  },
  async forced() {
    await signIn();
    const now = await switches();
    check("forced off", isPaused(now) && now.sending.forced === true, JSON.stringify(now));
    check("it can't be turned on", (await turn("sending", true)).body?.on === false);
    await nothingGoesOut("while it's forced", BEFORE);
  },
  async after() {
    await nothingGoesOut("without it", BEFORE);
    await signIn();
    const now = await switches();
    check("still off", isPaused(now) && now.sending.forced === false, JSON.stringify(now));
    check("turning it on", (await turn("sending", true)).body?.on === true);
    // The DM that was partway isn't sent again: it may have gone out.
    const all = "dm,dm,email,email,email";
    check("the rest goes out", await until(30, async () => (await sent()) === all), await sent());
    await wait(5000);
    check("only once", (await sent()) === all, await sent());
    const tries = [];
    for (let i = 0; i < 32; i++) tries.push((await ask("POST", "/api/sign-in", { who: "nobody.example.com" })).status);
    check("too many sign-ins", tries[0] === 404 && tries.at(-1) === 429, tries.join());
    check("but not from another address", (await ask("POST", "/api/sign-in", { who: "nobody.example.com" }, { headers: { "cf-connecting-ip": "192.0.2.2" } })).status === 404);
  },
};
await steps[step]();
console.log(`${step}: ${passed} passed, ${failed} failed`);
process.exitCode = failed || !passed ? 1 : 0;
