import assert from "node:assert/strict";
import test from "node:test";
import { saveChoices } from "../src/shared/choices.js";

// A made-up server with one person's settings. `broken` has the requests that fail.
function setup({ dm = false, email = null, chosen = true, can = { dm: true, email: true }, broken = [], paused = {} } = {}) {
  const s = { server: { chosen, delivery: true, dm, email, emailConfirmed: !!email }, asked: [] };
  const api = async (method, path, input) => {
    const name = `${method} ${path}${input?.on === undefined ? "" : input.on ? " on" : " off"}`;
    s.asked.push(name);
    if (broken.includes(name)) throw new Error("Made-up problem.");
    if (paused[name]) throw Object.assign(new Error(paused[name]), { code: "Paused" });
    if (path === "/api/dm") Object.assign(s.server, { dm: input.on, chosen: true });
    if (path === "/api/email") Object.assign(s.server, { email: input?.email ?? null, chosen: true });
    return { ...s.server };
  };
  const page = { ...s.server };
  s.save = (want, more) => saveChoices({ api, can, now: page, want, ...more });
  return s;
}
const ADDRESS = "robin@example.com";

test("an address is removed even if Bluesky can't be asked about DMs", async () => {
  // DMs stay as they were, so nobody is asked about them.
  const same = setup({ dm: true, email: ADDRESS, broken: ["PUT /api/dm on"] });
  assert.equal((await same.save({ dm: true, email: false })).problem, null);
  assert.deepEqual([same.server.email, same.asked], [null, ["DELETE /api/email"]]);

  // They're turning DMs on too, and that fails.
  const both = setup({ email: ADDRESS, broken: ["PUT /api/dm on"] });
  const { settings, problem } = await both.save({ dm: true, email: false });
  assert.deepEqual([settings.email, settings.dm], [null, false]);
  assert.equal(problem, "Your email address is removed. We couldn't turn DMs on. Made-up problem.");
  assert.deepEqual(both.asked, ["DELETE /api/email", "PUT /api/dm on"]);
});

test("an address is saved even if DMs can't be turned on", async () => {
  const s = setup({ broken: ["PUT /api/dm on"] });
  const { problem } = await s.save({ dm: true, email: ADDRESS });
  assert.equal(s.server.email, ADDRESS);
  assert.equal(problem, "Your email address is saved. We couldn't turn DMs on. Made-up problem.");
});

test("each thing is turned off even if the other can't be", async () => {
  for (const [broken, left, problem] of [
    ["PUT /api/dm off", { dm: true, email: null }, "Your email address is removed. We couldn't turn DMs off. Made-up problem."],
    ["DELETE /api/email", { dm: false, email: ADDRESS }, "DMs are off. We couldn't remove your email address. Made-up problem."],
  ]) {
    const s = setup({ dm: true, email: ADDRESS, broken: [broken] });
    const saved = await s.save({ dm: false, email: false });
    assert.equal(saved.problem, problem);
    assert.deepEqual({ dm: s.server.dm, email: s.server.email }, left);
    assert.deepEqual({ dm: saved.settings.dm, email: saved.settings.email }, left);
  }
});

test("turning off goes first, and DMs are last", async () => {
  const s = setup({ dm: true });
  await s.save({ dm: false, email: ADDRESS });
  assert.deepEqual(s.asked, ["PUT /api/dm off", "PUT /api/email"]);
  const other = setup({ email: ADDRESS });
  await other.save({ dm: true, email: "sam@example.com" });
  assert.deepEqual(other.asked, ["GET /api/settings", "PUT /api/email", "PUT /api/dm on"]);
});

test("DMs are asked about for someone who hasn't chosen yet", async () => {
  const s = setup({ chosen: false });
  assert.equal((await s.save({ dm: true, email: false })).settings.dm, true);
  assert.deepEqual(s.asked, ["GET /api/settings", "PUT /api/dm on"]);
});

test("what another tab changed doesn't count as what they chose here", async () => {
  // It turned DMs off and added an address. This page shows DMs on and no address.
  const s = setup({ dm: true });
  Object.assign(s.server, { dm: false, email: ADDRESS });
  const { settings } = await s.save({ dm: true, email: false });
  assert.deepEqual([settings.dm, settings.email], [true, null]);
});

test("without an answer about what's saved, it still saves", async () => {
  const s = setup({ dm: true, broken: ["GET /api/settings"] });
  s.server.dm = false;
  assert.deepEqual([(await s.save({ dm: true, email: false })).problem, s.server.dm], [null, true]);
});

test("an unconfirmed address only gets a new link when asked for", async () => {
  const s = setup({ email: ADDRESS });
  await s.save({ dm: false, email: ADDRESS });
  assert.deepEqual(s.asked, ["PUT /api/dm off"]);
  await s.save({ dm: false, email: ADDRESS }, { resend: true });
  assert.equal(s.asked.at(-1), "PUT /api/email");
});

test("a choice this site can't send is kept", async () => {
  const s = setup({ dm: true, email: ADDRESS, can: {} });
  await s.save({ dm: false, email: false });
  assert.deepEqual([s.server.dm, s.server.email], [true, ADDRESS]);
});

test("while reminders are paused, it says so once, and what they can do", async () => {
  const text = "Reminders are paused right now.";
  const ifPaused = "You can seal this letter without one.";
  const s = setup({ paused: { "PUT /api/dm on": text, "PUT /api/email": text } });
  assert.equal((await s.save({ dm: true, email: ADDRESS }, { ifPaused })).problem, `${text} ${ifPaused}`);
  assert.equal((await s.save({ dm: true, email: false })).problem, `${text} Try again later.`);
  // With no reminder, nothing is in the way.
  assert.equal((await s.save({ dm: false, email: false }, { ifPaused })).problem, null);
  // Other problems are still named, and what was saved is too.
  const dms = setup({ paused: { "PUT /api/dm on": "Bluesky DMs are paused right now." } });
  assert.equal((await dms.save({ dm: true, email: ADDRESS }, { ifPaused })).problem, `Your email address is saved. Bluesky DMs are paused right now. ${ifPaused}`);
  const both = setup({ broken: ["PUT /api/email"], paused: { "PUT /api/dm on": text } });
  assert.equal((await both.save({ dm: true, email: ADDRESS })).problem, `We couldn't save your email address. Made-up problem. ${text} Try again later.`);
});
