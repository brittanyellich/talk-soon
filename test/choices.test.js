import assert from "node:assert/strict";
import test from "node:test";
import { saveChoices, sealWithout } from "../src/shared/choices.js";

// A made-up server with one person's settings. `broken` has the requests that fail.
function setup({ dm = false, email = null, chosen = true, can = { dm: true, email: true }, broken = [], paused = {}, after = [], refused = [] } = {}) {
  // `after` has the requests that do their work, and then fail.
  const s = { server: { chosen, delivery: true, dm, email, emailConfirmed: !!email }, asked: [] };
  const api = async (method, path, input) => {
    const name = `${method} ${path}${input?.on === undefined ? "" : input.on ? " on" : " off"}`;
    s.asked.push(name);
    if (broken.includes(name)) throw Object.assign(new Error("Made-up problem."), { status: 503 });
    if (refused.includes(input?.email)) throw Object.assign(new Error("Made-up problem."), { status: 503 });
    if (input?.email === "typo") throw Object.assign(new Error("That doesn't look like an email address."), { status: 400 });
    if (paused[name]) throw Object.assign(new Error(paused[name]), { code: "Paused" });
    if (path === "/api/dm") Object.assign(s.server, { dm: input.on, chosen: true });
    if (path === "/api/email") Object.assign(s.server, { email: input?.email ?? null, emailConfirmed: false, chosen: true });
    if (after.includes(name)) throw Object.assign(new Error("We're not sure it was sent."), { status: 503 });
    return { ...s.server };
  };
  const page = s.page = { ...s.server };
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
  const instead = sealWithout;
  const s = setup({ paused: { "PUT /api/dm on": text, "PUT /api/email": text } });
  assert.equal((await s.save({ dm: true, email: ADDRESS }, { instead })).problem, `${text} Untick Bluesky DM and Email to seal this letter without a reminder.`);
  assert.equal((await s.save({ dm: true, email: false })).problem, `${text} Try again later.`);
  assert.equal((await s.save({ dm: true, email: false }, { instead })).problem, `${text} Untick Bluesky DM to seal this letter without a reminder.`);
  assert.equal((await s.save({ dm: false, email: ADDRESS }, { instead })).problem, `${text} Untick Email to seal this letter without a reminder.`);
  // With no reminder, nothing is in the way.
  assert.equal((await s.save({ dm: false, email: false }, { instead })).problem, null);
  // Other problems are still named, and what was saved is too.
  const dms = setup({ paused: { "PUT /api/dm on": "Bluesky DMs are paused right now." } });
  assert.equal((await dms.save({ dm: true, email: ADDRESS }, { instead })).problem, `Your email address is saved. Bluesky DMs are paused right now. Untick Bluesky DM to seal this letter without a DM.`);
  const both = setup({ broken: ["PUT /api/email"], paused: { "PUT /api/dm on": text } });
  assert.equal((await both.save({ dm: true, email: ADDRESS })).problem, `We couldn't save your email address. Made-up problem. ${text} Try again later.`);
});

test("if DMs can't be turned on for any other reason, it says how to seal the letter anyway", async () => {
  const s = setup({ broken: ["PUT /api/dm on"] });
  assert.equal((await s.save({ dm: true, email: false }, { instead: sealWithout })).problem,
    "We couldn't turn DMs on. Made-up problem. Untick Bluesky DM to seal this letter without a reminder.");
  assert.equal((await s.save({ dm: true, email: false })).problem, "We couldn't turn DMs on. Made-up problem.");
  // A typo is for them to fix.
  assert.equal((await setup().save({ dm: false, email: "typo" }, { instead: sealWithout })).problem,
    "We couldn't save your email address. That doesn't look like an email address.");
});

test("an address another tab added is removed even if we can't ask what's saved", async () => {
  for (const emailConfirmed of [false, true]) {
    const s = setup({ dm: true, broken: ["GET /api/settings"] });
    Object.assign(s.server, { email: ADDRESS, emailConfirmed });
    const { problem, settings } = await s.save({ dm: true, email: false });
    assert.deepEqual([problem, settings.email, s.server.email], [null, null, null]);
    assert.ok(s.asked.indexOf("DELETE /api/email") < s.asked.indexOf("PUT /api/dm on") || !s.asked.includes("PUT /api/dm on"));
  }
  // If that fails too, they hear about it, and the letter isn't sealed.
  const s = setup({ dm: true, broken: ["GET /api/settings", "DELETE /api/email"] });
  s.server.email = ADDRESS;
  assert.match((await s.save({ dm: true, email: false })).problem, /We couldn't remove your email address\./);
});

test("leaving the address blank still turns DMs off, and keeps the address there was", async () => {
  for (const email of [null, ADDRESS]) {
    const s = setup({ dm: true, email });
    const { problem } = await s.save({ dm: false, email: "" });
    assert.equal(problem, `DMs are off. ${email ? `Put your email address back (${ADDRESS}), or untick Email to remove it for every letter.` : "Add an email address, or untick Email."}`);
    assert.deepEqual([s.server.dm, s.server.email], [false, email]);
    assert.deepEqual(s.asked.filter((name) => name.endsWith("/api/email")), []);
  }
});

test("an address that's saved without its link being sent isn't called unsaved", async () => {
  const other = "sam@example.com";
  for (const email of [null, ADDRESS, other]) {
    const s = setup({ email, after: ["PUT /api/email"] });
    s.server.emailConfirmed = email === ADDRESS;
    const unsent = new Set();
    const { problem, settings } = await s.save({ dm: false, email: other }, { resend: true, unsent, instead: sealWithout });
    assert.equal(problem, "Your email address is saved, but it isn't confirmed yet. We're not sure it was sent. Untick Email to seal this letter without a reminder.");
    assert.deepEqual([settings.email, settings.emailConfirmed, [...unsent]], [other, false, [other]]);
  }
  // It was confirmed in another tab meanwhile, so nothing is left to do.
  const done = setup({ email: other, broken: ["PUT /api/email"] });
  assert.deepEqual([(await done.save({ dm: false, email: other }, { resend: true })).problem], [null]);
});

test("if we can't tell whether an address was saved, it says so", async () => {
  const s = setup({ email: ADDRESS, after: ["PUT /api/email"], broken: ["GET /api/settings"] });
  const { problem } = await s.save({ dm: false, email: "sam@example.com" });
  assert.equal(problem, "We're not sure we saved your email address. We're not sure it was sent.");
});

test("an address whose link may not have been sent gets a new one before the letter is sealed", async () => {
  const other = "sam@example.com";
  const links = (s) => s.asked.filter((name) => name === "PUT /api/email").length;
  for (const broken of [[], ["GET /api/settings"]]) {
    const after = ["PUT /api/email"], refused = [], unsent = new Set();
    const s = setup({ broken, after, refused });
    const save = async (email) => {
      const { settings, problem } = await s.save({ dm: false, email }, { now: s.last ?? s.page, unsent, instead: sealWithout });
      s.last = settings;
      return problem;
    };
    assert.notEqual(await save(ADDRESS), null);
    // It keeps failing, so the letter still isn't sealed.
    assert.notEqual(await save(ADDRESS), null);
    assert.equal(links(s), 2);
    // They try another address, which is refused, and then go back to the first.
    after.length = broken.length = 0;
    refused.push(other);
    assert.notEqual(await save(other), null);
    assert.equal(await save(ADDRESS), null);
    assert.equal(links(s), 4);
    // Now it's been sent, so it isn't sent again.
    assert.equal(await save(ADDRESS), null);
    assert.equal(links(s), 4);
  }
});

test("someone who can't change their address is told to put it back, not to turn email off", async () => {
  const text = "Reminders are paused right now.";
  const s = setup({ email: ADDRESS, paused: { "PUT /api/dm on": text, "PUT /api/email": text } });
  const save = (want) => s.save(want, { instead: sealWithout });
  assert.equal((await save({ dm: false, email: "sam@example.com" })).problem, `${text} To seal this letter, change your email address back to ${ADDRESS}.`);
  assert.equal((await save({ dm: true, email: "sam@example.com" })).problem, `${text} To seal this letter, untick Bluesky DM and change your email address back to ${ADDRESS}.`);
  // Then it seals, and they still have it for their other letters.
  assert.equal((await save({ dm: false, email: ADDRESS })).problem, null);
  assert.equal(s.server.email, ADDRESS);
});
