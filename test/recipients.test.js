import assert from "node:assert/strict";
import test from "node:test";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { PEOPLE } from "../src/people.js";
import { createRecipients } from "../src/recipients.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";

// Before the site is open to everyone, messages can only reach people on a list.
const DAY = 24 * 60 * 60_000;
const [robin, sam] = PEOPLE.filter((p) => p.dms === "all").map((p) => p.did);
const [HERS, OTHER] = ["listed@example.com", "stranger@example.com"];
const KEY = "3kabcdefghij2";
const NINE = Date.parse("2027-06-30T16:00:00Z");
const when = { opensOn: "2027-06-30", timeZone: "America/Los_Angeles" };

function setup() {
  const s = { now: Date.parse("2026-12-31T20:00:00Z"), people: new Set([robin]), emails: HERS, during: {}, claims: 0 };
  const now = () => s.now;
  const { ledger } = openLocalLedger({ now });
  const fakes = createFakeSenders({ people: PEOPLE, now });
  // Does something once, as late as anything can: after the ledger's answer.
  const late = (channel) => ({ ...fakes[channel], send: (message) => fakes[channel].send({ ...message, async askLedger() {
    s.claims++;
    await message.askLedger();
    s.meanwhile?.(message);
  } }) });
  s.db = openDatabase();
  s.reminders = createReminders({ startOn: true, db: s.db, ledger, now, appUrl: "https://talksoon.at", keyed: (label, value) => `${label} ${value}`,
    senders: { dm: late("dm"), email: late("email") },
    canReach: (channel, to) => createRecipients(s)(channel, to) });
  s.sent = () => fakes.outbox().map((m) => `${m.channel} ${m.to}`);
  s.newest = () => fakes.outbox().at(-1).text.split("/#/confirm/")[1];
  s.status = () => s.db.all("SELECT channel, status, tries, reason FROM deliveries ORDER BY channel").map((d) => `${d.channel} ${d.status} ${d.tries} ${d.reason}`);
  return s;
}
const TESTING = { status: 409, message: /isn't open to everyone/ };
const BUSY = { status: 503, message: /can't send emails right now/ };

test("only listed addresses and people who can sign in can be reached", () => {
  const reach = createRecipients({ people: new Set([robin]), emails: ` ${HERS} ,Second@Example.com` });
  for (const to of [HERS, "LISTED@example.com", "second@example.com"]) assert.equal(reach("email", to), true, to);
  for (const to of [OTHER, `x${HERS}`, `${HERS}.example.net`, robin, "", "*", undefined, null, [HERS]]) assert.equal(reach("email", to), false, `${to}`);
  assert.deepEqual([reach("dm", robin), reach("dm", sam), reach("dm", HERS), reach("dm", undefined), reach("other", robin)], [true, false, false, false, false]);
});

test("a list that's missing, blank or has a mistake in it reaches nobody", () => {
  for (const emails of [undefined, null, "", "  ", ",", `${HERS},`, `${HERS},,${OTHER}`, `${HERS} ${OTHER}`, `${HERS};${OTHER}`, `${HERS},*`, `${HERS},@example.com`, `${HERS},bad@example..com`, `bad@.example.com,${HERS}`, `${HERS},bad@example.com.`, `${HERS},bad@example`, `${HERS},bad@-example.com`, `${HERS},bad@example-.com`, `${HERS},bad@b.c_d`, `${HERS},a..b@example.com`, `${HERS},.a@example.com`, `${HERS},a@b@example.com`, `${HERS},a@b.co@example.com`, `${HERS},a@b.co@`, `${HERS},a@exa_mple.com`, `<${HERS}>`, `"${HERS}"`, "*", "yes", [HERS], true])
    for (const to of [HERS, OTHER, "", "*", "undefined"]) assert.equal(createRecipients({ people: new Set(), emails })("email", to), false, `${emails} ${to}`);
});

test("good addresses of every shape are fine", () => {
  for (const to of ["a@b.co", "first.last+letters@mail.example.co.uk", "o'hara_1@x-y.example", "1@2.example"])
    assert.equal(createRecipients({ people: new Set(), emails: `${HERS},${to}` })("email", to), true, to);
});

test("if the list can't be checked, nothing goes out and nothing is used up", async () => {
  for (const people of [undefined, null, [robin], robin]) assert.throws(() => createRecipients({ people, emails: HERS }), /who can sign in/);
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, KEY, when);
  Object.assign(s, { now: NINE, people: undefined });
  for (let i = 0; i < 4; i++) { await s.reminders.tick(); s.now += DAY; }
  await assert.rejects(s.reminders.setEmail(robin, HERS), TESTING);
  assert.deepEqual([s.sent(), s.status()], [[], ["dm pending 0 NotOnTheList"]]);
  // It stops working while a message is on its way.
  s.people = new Set([robin]);
  s.meanwhile = () => { s.people = undefined; };
  await s.reminders.tick();
  assert.deepEqual([s.sent(), s.status()], [[], ["dm pending 0 null"]]);
  Object.assign(s, { people: new Set([robin]), meanwhile: null, now: s.now + DAY });
  await s.reminders.tick();
  assert.deepEqual([s.sent(), s.status()], [[`dm ${robin}`], ["dm sent 1 null"]]);
});

test("online, it won't start without saying who can be reached", () => {
  const start = (more) => createReminders({ db: openDatabase(), now: Date.now, ledger: openLocalLedger({ now: Date.now }).ledger, keyed: () => "made-up", ...more });
  const { dm, email } = createFakeSenders({ people: PEOPLE, now: Date.now });
  for (const senders of [{ dm }, { email }, { dm, email }]) assert.throws(() => start({ appUrl: "https://talksoon.at", senders }), /who can be reached/);
  start({ appUrl: "https://talksoon.at" }); // It can't send anything.
  start({ appUrl: "http://localhost:1", senders: { dm, email } });
});

test("an address that isn't listed is refused, and the one they have stays", async () => {
  const s = setup();
  await assert.rejects(s.reminders.setEmail(robin, OTHER), TESTING);
  await s.reminders.setEmail(robin, HERS);
  s.reminders.confirmEmail(s.newest());
  const before = s.reminders.settings(robin);
  await assert.rejects(s.reminders.setEmail(robin, OTHER), TESTING);
  assert.deepEqual([s.reminders.settings(robin), s.sent()], [before, [`email ${HERS}`]]);
});

test("a reminder for anyone else waits without using up a try, and goes once they're listed", async () => {
  const s = setup();
  s.people.add(sam);
  await s.reminders.setEmail(robin, HERS);
  s.reminders.confirmEmail(s.newest());
  for (const did of [robin, sam]) {
    await s.reminders.setDm(did, true);
    await s.reminders.set(did, KEY, when);
  }
  Object.assign(s, { now: NINE, emails: "", claims: 0 });
  s.people.delete(sam);
  for (let i = 0; i < 3; i++) { await s.reminders.tick(); s.now += DAY; }
  assert.deepEqual(s.sent(), [`email ${HERS}`, `dm ${robin}`]);
  assert.equal(s.claims, 1, "the ledger isn't asked about the others");
  assert.deepEqual(s.status(), ["dm sent 1 null", "dm pending 0 NotOnTheList", "email pending 0 NotOnTheList"]);
  assert.ok(s.reminders.nextDue() > s.now - DAY, "it doesn't try again straight away");
  s.emails = HERS;
  s.people.add(sam);
  await s.reminders.tick();
  assert.deepEqual(s.sent().slice(2).sort(), [`dm ${sam}`, `email ${HERS}`]);
});

for (const channel of ["dm", "email"])
  test(`${channel}: taking someone off the list stops a reminder that's on its way`, async () => {
    const s = setup();
    if (channel === "dm") await s.reminders.setDm(robin, true);
    else {
      await s.reminders.setEmail(robin, HERS);
      s.reminders.confirmEmail(s.newest());
    }
    await s.reminders.set(robin, KEY, when);
    const before = s.sent();
    s.now = NINE;
    s.meanwhile = () => { s.people.clear(); s.emails = ""; };
    await s.reminders.tick();
    assert.deepEqual([s.sent(), s.status()], [before, [`${channel} pending 0 null`]]);
    Object.assign(s, { now: NINE + DAY, meanwhile: null, emails: HERS });
    s.people.add(robin);
    await s.reminders.tick();
    assert.deepEqual([s.sent().slice(before.length), s.status()], [[`${channel} ${channel === "dm" ? robin : HERS}`], [`${channel} sent 1 null`]]);
  });

test("taking an address off the list stops a confirmation, and a note to an old address", async () => {
  const s = setup();
  s.emails = `${HERS},${OTHER}`;
  s.meanwhile = () => { s.emails = ""; };
  await assert.rejects(s.reminders.setEmail(robin, HERS), { status: 409 });
  assert.deepEqual(s.sent(), []);
  Object.assign(s, { emails: `${HERS},${OTHER}`, meanwhile: null });
  await s.reminders.setEmail(robin, HERS);
  s.reminders.confirmEmail(s.newest());
  // The note is on its way to the old address when that's taken off the list.
  s.meanwhile = ({ to }) => { if (to === HERS) s.emails = OTHER; };
  await s.reminders.setEmail(robin, OTHER);
  assert.deepEqual(s.sent(), [`email ${HERS}`, `email ${OTHER}`]);
  // An old address that was off the list already gets no note either.
  s.reminders.confirmEmail(s.newest());
  Object.assign(s, { emails: HERS, meanwhile: null, claims: 0, now: s.now + DAY / 2 });
  await s.reminders.setEmail(robin, HERS);
  assert.deepEqual([s.sent().slice(2), s.claims], [[`email ${HERS}`], 1]);
});

test("being on the list doesn't turn sending on", async () => {
  const s = setup();
  await s.reminders.setDm(robin, true);
  await s.reminders.set(robin, KEY, when);
  await s.reminders.setSwitch("sending", false);
  s.now = NINE;
  s.people.add(sam);
  await s.reminders.tick();
  await assert.rejects(s.reminders.setEmail(robin, HERS), { status: 503, code: "Paused" });
  assert.deepEqual([s.sent(), (await s.reminders.switches()).sending.on], [[], false]);
});
