import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createFakeHost } from "../src/fake-host.js";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { PEOPLE } from "../src/people.js";
import { createPretendSignIn } from "../src/pretend.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";
import { startApp } from "../src/server.js";
import { localDate } from "../src/shared/dates.js";
import * as shared from "../src/shared/letters.js";

// Runs the app's own letter page with just enough of a browser to read it and
// tick its box. Our server is real, and the account host is made up.
const robin = PEOPLE[0].did;
const zone = "America/Los_Angeles";
const [june, july] = ["2027-06-30", "2027-07-31"];
const WORDS = "Made-up words";

const source = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const piece = (name) => {
  const found = new RegExp(String.raw`^(?:async )?function ${name}\([^]*?\n}\n|^const ${name} = [^]*?;\n(?=[^\s}]|\n)`, "m").exec(source);
  assert.ok(found, name);
  return found[0];
};

class Node {
  constructor(tag) { Object.assign(this, { tag, children: [], on: {}, isConnected: true }); }
  addEventListener(name, work) { this.on[name] = work; }
  setAttribute(name, value) { this[name] = value; }
  append(...more) { this.children.push(...more); }
  focus() {}
  closest() { return null; }
  get textContent() { return this.children.map((c) => c.textContent ?? c).join(""); }
  set textContent(text) { this.children = [text]; }
}
const all = (nodes) => nodes.filter((n) => n instanceof Node).flatMap((n) => [n, ...all(n.children)]);

function letterPage(person, key, now) {
  const given = {
    document: { createElement: (tag) => new Node(tag), activeElement: new Node("main") },
    main: new Node("main"), zone, now, localDate, canRemind: true,
    isReadyAt: shared.isReady, isOpened: shared.isOpened, isImported: shared.isImported, canShow: shared.canShow, askForReminder: shared.askForReminder,
    datePicker: ({ custom }) => ({ node: new Node("fieldset"), value: () => person.newDate ?? custom }),
    mayOpenEarly: async () => true, deleteLetter: async () => null, notHere: () => [],
  };
  const code = ["el", "act", "errorLine", "showDate", "written", "isReady", "envelope", "letterPage"].map(piece).join("\n");
  return new Function(...Object.keys(given), `${code}\nreturn letterPage;`)(...Object.values(given))(person, key, null);
}

async function start(t) {
  const s = { now: Date.parse("2026-12-31T20:00:00Z"), asked: [] };
  const now = () => s.now;
  const host = createFakeHost({ people: PEOPLE });
  const { ledger } = openLocalLedger({ now });
  const reminders = createReminders({ startOn: true, db: openDatabase(), now, ledger, senders: createFakeSenders({ people: PEOPLE, now }), appUrl: "http://localhost:1" });
  const server = await startApp({ reminders, signIn: createPretendSignIn(PEOPLE), admins: new Set(), clock: { now }, port: 0, hostUrl: "http://localhost:1" });
  t.after(() => { server.close(); reminders.close(); });
  s.ledger = ledger;
  s.api = async (method, path, input) => {
    const res = await fetch(`http://localhost:${server.address().port}${path}`, {
      method, headers: { authorization: `Pretend ${robin}`, "content-type": "application/json" }, body: input && JSON.stringify(input) });
    const value = await res.json();
    if (!res.ok) throw Object.assign(new Error(value.message), { code: value.error, version: value.version, status: res.status });
    return value;
  };
  s.letters = shared.createLetters({ did: robin, call: async (_, name, input) => {
    s.asked.push(JSON.stringify([name, input]));
    return host.call(robin, name, input);
  } });
  s.seal = () => s.letters.seal({ text: WORDS, opensOn: june, timeZone: zone, now: s.now });
  s.remind = (letter) => s.api("PUT", "/api/reminder", { letter: letter.key, opensOn: letter.opensOn, timeZone: letter.timeZone });
  s.have = async () => (await s.api("GET", "/api/reminders")).reminders.map(({ opensOn, done }) => (done ? "off" : opensOn));
  // Opens the page, as if it was just loaded. `api` can stand in for our server.
  s.open = async ({ key }, { api = s.api, newDate } = {}) => {
    const page = { shown: 0 };
    const answers = [];
    const person = {
      api: (...request) => { const answer = api(...request); answers.push(answer); return answer; },
      letters: s.letters, newDate, go: (...to) => (page.went = to), show: (nodes) => (page.nodes = nodes), render: async () => page.shown++,
    };
    page.nodes = (await letterPage(person, key, now)).filter(Boolean);
    page.settled = async () => { await Promise.allSettled(answers); await new Promise(setImmediate); };
    page.text = () => page.nodes.map((n) => n.textContent).join("\n");
    page.find = (tag, text = "") => all(page.nodes).find((n) => n.tag === tag && n.textContent.includes(text));
    page.box = () => page.find("input");
    page.error = () => all(page.nodes).find((n) => n.role === "alert").textContent;
    page.press = (node, name = "click") => node.on[name]({ preventDefault() {}, currentTarget: node });
    page.tick = (checked) => { page.box().checked = checked; return page.press(page.box(), "change"); };
    return page;
  };
  s.load = async (letter, how) => { const page = await s.open(letter, how); await page.settled(); return page; };
  await s.api("PUT", "/api/dm", { on: true });
  return s;
}

test("a sealed letter's reminder can be turned off and on, without opening it", async (t) => {
  const s = await start(t);
  const letter = await s.seal();
  await s.remind(letter);
  s.asked.length = 0;
  let page = await s.load(letter);
  assert.ok(page.find("h1", "Still sealed"));
  assert.ok(page.find("label", "Still remind me on June 30, 2027"));
  assert.equal(page.box().checked, true);
  for (const [on, have] of [[false, "off"], [true, june], [false, "off"]]) {
    await page.tick(on);
    assert.equal(page.error(), "");
    assert.deepEqual(await s.have(), [have]);
    page = await s.load(letter);
    assert.equal(page.box().checked, on, "and after reloading");
  }
  assert.doesNotMatch(page.text(), new RegExp(WORDS));
  assert.ok(!s.asked.some((call) => call.includes("at.talksoon.letter")), "the words aren't read");
  assert.equal(shared.isOpened(await s.letters.envelope(letter.key)), false);
});

test("the box is only ticked when a reminder is waiting", async (t) => {
  const s = await start(t);
  const letter = await s.seal();
  let page = await s.load(letter);
  assert.equal(page.box().checked, false);
  await page.tick(true);
  assert.deepEqual(await s.have(), [june]);
  assert.equal((await s.load(letter)).box().checked, true);
});

test("a reminder that's off stays off when the date changes", async (t) => {
  const s = await start(t);
  const letter = await s.seal();
  await s.remind(letter);
  let page = await s.load(letter, { newDate: july });
  await page.tick(false);
  await page.press(page.find("form"), "submit");
  assert.match(page.went[1], /It opens July 31, 2027\.$/);
  assert.deepEqual(await s.have(), ["off"]);
  page = await s.load(letter);
  assert.ok(page.find("label", "Still remind me on July 31, 2027"));
  assert.equal(page.box().checked, false);
  await page.tick(true);
  assert.deepEqual(await s.have(), [july]);
});

test("the box isn't there when no reminder could come, or the letter is ready", async (t) => {
  const s = await start(t);
  const letter = await s.seal();
  await s.remind(letter);
  // Sending is paused for everyone, but this reminder is still waiting.
  await s.ledger.setSwitch("sending", false);
  assert.equal((await s.load(letter)).box().checked, true);
  await s.api("PUT", "/api/delivery", { on: false });
  assert.equal((await s.load(letter)).box(), undefined, "delivery is off");
  await s.api("PUT", "/api/delivery", { on: true });
  await s.api("PUT", "/api/dm", { on: false });
  assert.equal((await s.load(letter)).box(), undefined, "no DMs or email");
  await s.api("PUT", "/api/dm", { on: true });
  assert.ok((await s.load(letter)).box());
  s.now = Date.parse("2027-07-01T20:00:00Z");
  const page = await s.load(letter);
  assert.ok(page.find("button", "Open your letter"));
  assert.equal(page.box(), undefined, "it's ready");
});

test("the sealed page opens when our server is slow or doesn't answer", { timeout: 5000 }, async (t) => {
  const s = await start(t);
  const letter = await s.seal();
  await s.remind(letter);
  let answer;
  const slow = new Promise((resolve) => (answer = resolve));
  const page = await s.open(letter, { api: async (...request) => { await slow; return s.api(...request); } });
  assert.ok(page.find("button", "Open early"));
  assert.equal(page.box(), undefined);
  answer();
  await page.settled();
  assert.equal(page.box().checked, true);
  const failed = await s.load(letter, { api: async () => { throw new Error("No answer"); } });
  assert.ok(failed.find("button", "Open early"));
  assert.equal(failed.box(), undefined);
  assert.equal(failed.error(), "");
});

test("if a change isn't saved, the box goes back and says why", async (t) => {
  const s = await start(t);
  const letter = await s.seal();
  await s.remind(letter);
  const page = await s.load(letter, { api: async (method, ...rest) => {
    if (method === "PUT") throw new Error("We couldn't save that.");
    return s.api(method, ...rest);
  } });
  const saving = page.tick(false);
  assert.equal(page.box().disabled, true, "one change at a time");
  await saving;
  assert.equal(page.box().disabled, false);
  assert.equal(page.box().checked, true);
  assert.equal(page.error(), "We couldn't save that.");
  assert.deepEqual(await s.have(), [june]);
});
