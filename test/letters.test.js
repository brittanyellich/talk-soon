import assert from "node:assert/strict";
import test from "node:test";
import { createFakeHost } from "../src/fake-host.js";
import { renameSaved } from "../src/rename.js";
import { lexicons } from "../src/shared/lexicons.js";
import { byOpeningDay, canShow, createLetters, isImported, isOpened, isReady, newKey, pastLetters, readable } from "../src/shared/letters.js";
import { ENVELOPE, LETTER, PREFIX, SPACE_TYPE } from "../src/shared/names.js";
import { PEOPLE } from "../src/people.js";
import { tieTo } from "../src/shared/person.js";

const NOW = Date.parse("2026-12-31T20:00:00Z");
const zone = "America/Los_Angeles";
const setup = (did = PEOPLE[0].did, host = createFakeHost({ people: PEOPLE })) => ({
  host,
  letters: createLetters({ did, call: async (_, name, input) => host.call(did, name, input) }),
});
const input = { text: "Made-up words.", opensOn: "2027-06-30", timeZone: zone, now: NOW };

test("listing never reads letter text, and the envelope gives nothing away", async () => {
  const { host, letters } = setup();
  await letters.seal(input);
  host.requests.length = 0;
  const list = await letters.list();
  assert.deepEqual(Object.keys(list[0]).sort(), ["$type", "key", "opensOn", "timeZone", "writtenAt"]);
  assert.ok(!JSON.stringify(list).includes("Made-up"));
  assert.ok(host.requests.every((r) => r.collection === ENVELOPE));
});

test("a sealed letter needs an early choice, and refusing reads no text", async () => {
  const { host, letters } = setup();
  const { key } = await letters.seal(input);
  host.requests.length = 0;
  await assert.rejects(letters.open(key, { now: NOW }), /still sealed/);
  assert.ok(!host.requests.some((r) => r.collection === LETTER));
  assert.equal((await letters.open(key, { now: NOW, early: true })).text, input.text);
  assert.ok((await letters.envelope(key)).openedAt);
});

test("a letter whose date moved asks again, unless they said yes to opening it early", async () => {
  const { host, letters } = setup();
  const { key } = await letters.seal(input);
  const day = Date.parse("2027-06-30T20:00:00Z");
  // The list they're looking at is from before the date changed somewhere else.
  assert.equal(canShow(await letters.envelope(key), { now: day }), true);
  await letters.changeDate(key, { opensOn: "2029-01-01", timeZone: zone, now: NOW });
  const moved = await letters.envelope(key);
  assert.equal(canShow(moved, { now: day }), false);
  host.requests.length = 0;
  await assert.rejects(letters.open(key, { now: day }), /still sealed/);
  assert.ok(!host.requests.some((r) => r.collection === LETTER));
  assert.equal((await letters.envelope(key)).openedAt, undefined);

  assert.equal(canShow(moved, { now: day, early: true }), true);
  await letters.open(key, { now: day, early: true });
  // Once opened, it can be read again without asking, even before its day.
  assert.equal(canShow(await letters.envelope(key), { now: day }), true);
  assert.equal((await letters.open(key, { now: day })).text, input.text);
});

test("a letter opens at the start of its day", async () => {
  const { letters } = setup();
  const { key } = await letters.seal(input);
  const start = Date.parse("2027-06-30T07:00:00Z");
  await assert.rejects(letters.open(key, { now: start - 1 }));
  assert.equal((await letters.open(key, { now: start })).text, input.text);
});

test("the two records are written and deleted together", async () => {
  const { host, letters } = setup();
  const { key } = await letters.seal(input);
  const space = `at:space/${PEOPLE[0].did}/${SPACE_TYPE}/self`;
  // The second write fails, so the first must not stay.
  assert.throws(() => host.call(PEOPLE[0].did, "com.atproto.space.applyWrites", {
    space, repo: PEOPLE[0].did, writes: [
      { $type: "x#create", collection: LETTER, rkey: "other", value: {} },
      { $type: "x#create", collection: ENVELOPE, rkey: key, value: {} },
    ] }), /RecordAlreadyExists/);
  const count = () => host.call(PEOPLE[0].did, "com.atproto.space.listRecords", { space }).records.length;
  assert.equal(count(), 2);
  await letters.remove(key);
  assert.equal(count(), 0);
});

test("dates can change until the letter arrives", async () => {
  const { letters } = setup();
  const { key } = await letters.seal(input);
  await letters.changeDate(key, { opensOn: "2028-01-01", timeZone: zone, now: NOW });
  assert.equal((await letters.envelope(key)).opensOn, "2028-01-01");
  await assert.rejects(
    letters.changeDate(key, { opensOn: "2030-01-01", timeZone: zone, now: Date.parse("2028-01-02T00:00:00Z") }),
    /already arrived/);
});

test("an existing Space is used only if it's personal", async () => {
  const { host } = setup();
  const did = PEOPLE[0].did;
  host.call(did, "com.atproto.space.createSpace", {
    spaceType: SPACE_TYPE, skey: "self", policy: { $type: "com.atproto.memberspace.policy" } });
  await assert.rejects(setup(did, host).letters.seal(input), /read by other people/);
  host.clear();
  await setup(did, host).letters.seal(input);
  assert.equal((await setup(did, host).letters.list()).length, 1);
});

test("one person can't reach another's letters", async () => {
  const { host, letters } = setup();
  await letters.seal(input);
  assert.throws(() => host.call(PEOPLE[1].did, "com.atproto.space.listRecords", {
    space: `at:space/${PEOPLE[0].did}/${SPACE_TYPE}/self` }), /SpaceNotFound/);
});

test("a host without Spaces gives a clear message", async () => {
  const refused = { code: "NoSpaces", message: /doesn't support private Spaces.*No letter was saved/ };
  const { letters } = setup(PEOPLE[2].did);
  await assert.rejects(letters.list(), refused);
  await assert.rejects(letters.seal(input), refused);

  // A plain 501 means the same.
  const plain = async () => { throw Object.assign(new Error("No"), { status: 501 }); };
  await assert.rejects(createLetters({ did: PEOPLE[0].did, call: plain }).list(), refused);

  // Some might only say so when asked to make one.
  const asked = [];
  const call = async (_, name) => {
    asked.push(name.split(".").at(-1));
    throw Object.assign(new Error("No"), { code: name.endsWith("getSpace") ? "SpaceNotFound" : "MethodNotImplemented" });
  };
  await assert.rejects(createLetters({ did: PEOPLE[0].did, call }).seal(input), refused);
  assert.deepEqual(asked, ["getSpace", "createSpace"]);

  // Or stop having them partway through a visit.
  const person = { ...PEOPLE[0] };
  const host = createFakeHost({ people: [person] });
  const visit = createLetters({ did: person.did, call: async (_, name, value) => host.call(person.did, name, value) });
  await visit.seal(input);
  person.noSpaces = true;
  await assert.rejects(visit.seal(input), refused);
  await assert.rejects(visit.list(), refused);
});

test("empty and oversized letters are refused", async () => {
  const { letters } = setup();
  await assert.rejects(letters.seal({ ...input, text: "  \n" }), /Write something/);
  await assert.rejects(letters.seal({ ...input, text: "é".repeat(60_000) }), /too long/);
});

test("lists and downloads more than one page", async () => {
  const { letters } = setup();
  for (let i = 0; i < 105; i++) await letters.seal({ ...input, text: `Made-up ${i}` });
  assert.equal((await letters.list()).length, 105);
  const all = await letters.download();
  assert.equal(new Set(all.map((l) => l.text)).size, 105);
});

test("keys are valid and unique, and every record name uses the one prefix", () => {
  const keys = Array.from({ length: 500 }, () => newKey(NOW));
  assert.equal(new Set(keys).size, 500);
  assert.ok(keys.every((k) => /^[2-7a-j][2-7a-z]{12}$/.test(k)));
  assert.ok(lexicons.every((l) => l.id.startsWith(PREFIX + ".")));
});

test("letters saved under the old name carry over, without losing newer ones", () => {
  const old = "com.example.futureletters";
  const did = PEOPLE[0].did;
  const space = (prefix, key, text) => ({
    owner: did, policy: { $type: "p" }, records: {
      [`${prefix}.letter/${key}`]: { $type: `${prefix}.letter`, text },
      [`${prefix}.envelope/${key}`]: { $type: `${prefix}.envelope`, opensOn: "2027-06-30" },
    } });
  const before = { [`at:space/${did}/${old}.space/self`]: space(old, "a", `About ${old}.letter`) };
  const alone = renameSaved(structuredClone(before));
  assert.deepEqual(alone, { [`at:space/${did}/${SPACE_TYPE}/self`]: space(PREFIX, "a", `About ${old}.letter`) });
  assert.deepEqual(renameSaved(structuredClone(alone)), alone);
  const both = renameSaved({ ...structuredClone(before), [`at:space/${did}/${SPACE_TYPE}/self`]: space(PREFIX, "b", "New") });
  assert.deepEqual(Object.keys(Object.values(both)[0].records).sort(),
    [`${ENVELOPE}/a`, `${ENVELOPE}/b`, `${LETTER}/a`, `${LETTER}/b`]);
});

test("past letters: opened only, newest opened first, early opens included", async () => {
  const { letters } = setup();
  const day = 86400_000;
  const sealed = await letters.seal({ ...input, opensOn: "2030-01-01" });
  const onTheDay = await letters.seal({ ...input, opensOn: "2027-01-10" });
  const early = await letters.seal({ ...input, opensOn: "2029-01-01" });
  const last = await letters.seal({ ...input, opensOn: "2027-01-02" });
  const past = async () => pastLetters(await letters.list()).map((l) => l.key);
  assert.deepEqual(await past(), []);
  await letters.open(early.key, { now: NOW + day, early: true });
  await letters.open(onTheDay.key, { now: NOW + 11 * day });
  await letters.open(last.key, { now: NOW + 12 * day });
  assert.deepEqual(await past(), [last.key, onTheDay.key, early.key]);
  assert.ok(!(await past()).includes(sealed.key));
});

test("rereading keeps the original opening date and order", async () => {
  const { letters } = setup();
  const day = 86400_000;
  const first = await letters.seal({ ...input, opensOn: "2027-01-02" });
  const second = await letters.seal({ ...input, opensOn: "2027-01-02" });
  await letters.open(first.key, { now: NOW + 3 * day });
  await letters.open(second.key, { now: NOW + 4 * day });
  const before = await letters.envelope(first.key);
  assert.equal((await letters.open(first.key, { now: NOW + 90 * day })).text, input.text);
  assert.deepEqual(await letters.envelope(first.key), before);
  assert.deepEqual(pastLetters(await letters.list()).map((l) => l.key), [second.key, first.key]);
});

test("past letters sort by moment, whatever offset another app wrote", () => {
  const list = [
    { key: "a", openedAt: "2027-01-01T23:00:00-08:00" },
    { key: "b", openedAt: "2027-01-02T01:00:00Z" },
    { key: "c" },
  ];
  assert.deepEqual(pastLetters(list).map((l) => l.key), ["a", "b"]);
});

test("deleting every letter reads none, and says how many are left", async () => {
  const { host } = setup();
  const did = PEOPLE[0].did;
  let refuse;
  const seen = [];
  const letters = createLetters({ did, call: async (_, name, input) => {
    if (name.endsWith("applyWrites") && input.writes[0].rkey === refuse) throw new Error("Busy");
    const result = host.call(did, name, input);
    seen.push(JSON.stringify(result));
    return result;
  } });
  refuse = (await letters.seal(input)).key;
  await letters.seal(input);
  await letters.seal(input).catch(() => {});
  seen.length = 0;
  assert.equal(await letters.removeAll(), 1);
  assert.ok(!seen.join().includes("Made-up"));
  assert.deepEqual((await letters.list()).map((l) => l.key), [refuse]);
  refuse = undefined;
  assert.equal(await letters.removeAll(), 0);
  assert.equal((await letters.download()).length, 0);
});

test("trouble reaching the account host isn't reported as missing support", async () => {
  const answers = [...["Forbidden", "InvalidToken", "Unreachable", "InternalServerError", "RateLimitExceeded", undefined].map((code) => ({ code })),
    { status: 404 }, { status: 500 }, ...[502, 503, 504].map((status) => ({ status, code: "MethodNotImplemented" }))];
  for (const answer of answers) {
    const refuse = (when) => async (_, name) => {
      throw Object.assign(new Error("No"), name.endsWith(when) ? answer : { code: "SpaceNotFound" });
    };
    await assert.rejects(createLetters({ did: PEOPLE[0].did, call: refuse("getSpace") }).list(), (error) =>
      error.code !== "NoSpaces" && /couldn't check your account host/.test(error.message));
    await assert.rejects(createLetters({ did: PEOPLE[0].did, call: refuse("createSpace") }).list(), (error) =>
      error.code !== "NoSpaces" && !/private Spaces/.test(error.message));
  }
});

test("two tabs creating the Space at once both work", async () => {
  const { host } = setup();
  const did = PEOPLE[0].did;
  const call = async (_, name, input) => host.call(did, name, input);
  await Promise.all([createLetters({ did, call }).seal(input), createLetters({ did, call }).seal(input)]);
  assert.equal((await createLetters({ did, call }).list()).length, 2);
});

test("a past letter is added as opened, with only the dates the person gave", async () => {
  const { letters } = setup();
  const past = (extra) => letters.addPast({ text: "Made-up old words", deliveredOn: "2020-05-01", timeZone: zone, now: NOW, ...extra });
  const { key } = await past();
  const envelope = await letters.envelope(key);
  assert.deepEqual(Object.keys(envelope).sort(), ["$type", "importedAt", "key", "opensOn", "timeZone"]);
  const known = await past({ writtenOn: "2019-05-01", deliveredOn: "2021-05-01" });
  assert.equal((await letters.envelope(known.key)).writtenOn, "2019-05-01");
  // Sorted by the day each was delivered or opened, not the day it was added.
  const sealed = await letters.seal({ ...input, opensOn: "2027-01-02" });
  await letters.open(sealed.key, { now: NOW, early: true });
  const older = await past({ deliveredOn: "2010-05-01" });
  assert.deepEqual(pastLetters(await letters.list()).map((l) => l.key), [sealed.key, known.key, key, older.key]);
  // Reading it changes nothing.
  assert.equal((await letters.open(key, { now: NOW })).text, "Made-up old words");
  assert.deepEqual(await letters.envelope(key), envelope);
  await assert.rejects(letters.changeDate(key, { opensOn: "2030-01-01", timeZone: zone, now: NOW }), /already arrived/);
});

test("past letters need sensible dates and some text", async () => {
  const { letters } = setup();
  const add = (extra) => letters.addPast({ text: "Made-up", deliveredOn: "2020-05-01", timeZone: zone, now: NOW, ...extra });
  await assert.rejects(add({ deliveredOn: "2027-01-01" }), /future/);
  await assert.rejects(add({ deliveredOn: "" }), /delivered/);
  await assert.rejects(add({ writtenOn: "2020-05-02" }), /after it was delivered/);
  await assert.rejects(add({ writtenOn: "incomplete" }), /written/);
  await assert.rejects(add({ text: " " }), /Paste/);
  await add({ deliveredOn: "2026-12-31" }); // Today is fine.
  assert.equal((await letters.list()).length, 1);
});

test("a letter only counts as imported if it had arrived by the day it was added", () => {
  const at = (extra) => ({ key: "a", timeZone: zone, opensOn: "2026-12-31", ...extra });
  // Late on the 31st in Los Angeles, when it's already the 1st in UTC.
  const importedAt = "2027-01-01T05:00:00.000Z";
  assert.equal(isOpened(at({ importedAt })), true, "delivered today");
  assert.equal(isOpened(at({ importedAt, opensOn: "2027-01-01" })), false, "still to come");
  assert.equal(isOpened(at({ importedAt, opensOn: "2027-01-01", openedAt: importedAt })), true);
  assert.equal(isOpened(at({})), false);
});

test("a letter added with a date still to come stays sealed", async () => {
  const { host, letters } = setup();
  const { key } = await letters.seal({ ...input, opensOn: "2028-01-02" });
  const { $type, key: _, ...envelope } = await letters.envelope(key);
  const did = PEOPLE[0].did;
  host.call(did, "com.atproto.space.applyWrites", { space: `at:space/${did}/${SPACE_TYPE}/self`, repo: did, writes: [
    { $type: "com.atproto.space.applyWrites#update", collection: ENVELOPE, rkey: key,
      value: { $type: ENVELOPE, ...envelope, importedAt: new Date(NOW).toISOString() } },
  ] });
  assert.equal(pastLetters(await letters.list()).length, 0);
  await assert.rejects(letters.open(key, { now: NOW }), /still sealed/);
});

// Signed in as Robin. Sam takes over while Robin's request number `after` is on
// its way back, or before the first one if it's 0.
function switching(host, after) {
  let isRobin = after > 0;
  const sent = [];
  const letters = createLetters({
    did: PEOPLE[0].did,
    call: tieTo(() => isRobin).call(async (_, name, input) => {
      sent.push(name);
      if (sent.length === after) isRobin = false;
      return host.call(PEOPLE[0].did, name, input);
    }),
  });
  return { letters, sent };
}

const JOBS = {
  seal: (letters) => letters.seal({ ...input, text: "Second." }),
  open: (letters, key) => letters.open(key, { now: NOW, early: true }),
  "change date": (letters, key) => letters.changeDate(key, { opensOn: "2029-01-01", timeZone: zone, now: NOW }),
  download: (letters) => letters.download(),
};
for (const [name, job] of Object.entries(JOBS))
  test(`${name}: switching person partway stops it, and nothing goes out as the next person`, async () => {
    const fresh = async () => {
      const { host, letters } = setup();
      return { host, key: (await letters.seal(input)).key };
    };
    const whole = await fresh();
    const { letters, sent } = switching(whole.host, Infinity);
    await job(letters, whole.key);
    for (let after = 0; after <= sent.length; after++) {
      const { host, key } = await fresh();
      const partway = switching(host, after);
      await assert.rejects(job(partway.letters, key), { code: "PersonChanged" });
      assert.equal(partway.sent.length, after);
    }
  });

test("a first letter stopped partway makes no Space for the next person", async () => {
  const host = createFakeHost({ people: PEOPLE });
  const { letters, sent } = switching(host, 2);
  await assert.rejects(letters.seal(input), { code: "PersonChanged" });
  assert.deepEqual(sent.map((n) => n.split(".").pop()), ["getSpace", "createSpace"]);
  const { letters: sams } = setup(PEOPLE[1].did, host);
  const uri = `at:space/${PEOPLE[1].did}/${SPACE_TYPE}/self`;
  assert.throws(() => host.call(PEOPLE[1].did, "com.atproto.space.getSpace", { space: uri }), { code: "SpaceNotFound" });
  assert.deepEqual(await sams.list(), []);
});

test("deleting every letter stops at the letters it had reached", async () => {
  const { host, letters } = setup();
  const { letters: sams } = setup(PEOPLE[1].did, host);
  for (let i = 0; i < 3; i++) await letters.seal(input);
  await sams.seal(input);
  // getSpace, the two lists, then the first delete.
  const partway = switching(host, 4);
  await assert.rejects(partway.letters.removeAll(), { code: "PersonChanged" });
  assert.equal(partway.sent.length, 4);
  assert.equal((await letters.list()).length, 2);
  assert.equal((await sams.list()).length, 1);
});

// Saves an envelope the way another app might, with anything in it.
async function odd(host, did, key, value) {
  const space = `at:space/${did}/${SPACE_TYPE}/self`;
  await host.call(did, "com.atproto.space.applyWrites", { space, repo: did, writes: [
    { $type: "com.atproto.space.applyWrites#update", collection: ENVELOPE, rkey: key, value: { $type: ENVELOPE, ...value } },
  ] });
}
const GOOD = { writtenAt: "2026-12-31T20:00:00.000Z", opensOn: "2027-06-30", timeZone: zone };
const BAD = ["yesterday", "", "2026-13-45", "2026-02-30", "+275760-09-13T00:00:00.000Z", 5, null, {}, [], true];

test("one letter with a date we can't read doesn't hide the others", async () => {
  for (const name of ["openedAt", "writtenAt", "importedAt", "writtenOn", "opensOn", "timeZone"])
    for (const bad of [...BAD, undefined]) {
      const what = `${name}: ${JSON.stringify(bad)}`;
      const { host, letters } = setup();
      const fine = await letters.seal(input);
      const { key } = await letters.seal(input);
      const saved = { ...GOOD, [name]: bad };
      await odd(host, PEOPLE[0].did, key, saved);
      const list = await letters.list();
      assert.equal(list.length, 2, what);
      // Everything the pages do with a list.
      list.sort(byOpeningDay);
      pastLetters(list);
      for (const letter of list) [isOpened, isImported, (l) => isReady(l, NOW), (l) => canShow(l, { now: NOW })].forEach((f) => f(letter));
      assert.deepEqual(await letters.envelope(fine.key), { ...fine, $type: ENVELOPE }, what);
      // It stays sealed until they choose to open it, and then it can be read.
      await assert.rejects(letters.open(key, { now: NOW }), /still sealed/, what);
      assert.equal((await letters.open(key, { now: NOW, early: true })).text, input.text, what);
      const after = await host.call(PEOPLE[0].did, "com.atproto.space.getRecord", {
        space: `at:space/${PEOPLE[0].did}/${SPACE_TYPE}/self`, repo: PEOPLE[0].did, collection: ENVELOPE, rkey: key });
      // Only opening it is saved. We don't tidy up what another app wrote.
      const { openedAt, ...rest } = after.value;
      assert.equal(openedAt, new Date(NOW).toISOString(), what);
      const { openedAt: _, ...before } = saved;
      assert.deepEqual(JSON.parse(JSON.stringify(rest)), JSON.parse(JSON.stringify({ $type: ENVELOPE, ...before })), what);
      assert.equal(pastLetters(await letters.list())[0].key, key, what);
    }
});

test("a good date in a place we can't read doesn't open the letter", async () => {
  // The day has come in UTC. We can't tell whether it has where they are.
  const later = Date.parse("2026-12-31T01:00:00Z");
  for (const bad of ["Bad/Zone", "", null, 5, undefined]) {
    const what = JSON.stringify(bad);
    const { host, letters } = setup();
    const { key } = await letters.seal(input);
    await odd(host, PEOPLE[0].did, key, { ...GOOD, opensOn: "2026-12-31", timeZone: bad });
    const letter = await letters.envelope(key);
    assert.deepEqual([letter.opensOn, letter.timeZone], [undefined, "UTC"], what);
    for (const now of [later, later + 365 * 24 * 60 * 60_000]) {
      assert.equal(isReady(letter, now), false, what);
      assert.equal(canShow(letter, { now }), false, what);
      await assert.rejects(letters.open(key, { now }), /still sealed/, what);
    }
    // Added by hand: we can't tell that it was already delivered, either.
    assert.equal(isImported(readable({ ...GOOD, opensOn: "2020-01-01", importedAt: GOOD.writtenAt, timeZone: bad })), false, what);
  }
  assert.equal(isReady(readable({ ...GOOD, opensOn: "2026-12-31" }), later), false);
  assert.equal(isReady(readable({ ...GOOD, opensOn: "2026-12-31", timeZone: "UTC" }), later), true);
});

test("a new date fixes a letter whose date can't be read", async () => {
  const { host, letters } = setup();
  const { key } = await letters.seal(input);
  await odd(host, PEOPLE[0].did, key, { ...GOOD, opensOn: "someday", timeZone: "Moon/Base" });
  assert.equal((await letters.envelope(key)).opensOn, undefined);
  await letters.changeDate(key, { opensOn: "2028-01-01", timeZone: zone, now: NOW });
  const fixed = await letters.envelope(key);
  assert.deepEqual([fixed.opensOn, fixed.timeZone, fixed.writtenAt], ["2028-01-01", zone, GOOD.writtenAt]);
});

test("a download keeps dates exactly as they were saved", async () => {
  const { host, letters } = setup();
  const { key } = await letters.seal(input);
  await odd(host, PEOPLE[0].did, key, { ...GOOD, opensOn: "someday" });
  assert.equal((await letters.download())[0].opensOn, "someday");
});

test("a record that's empty, or has a key of its own, is still a letter", () => {
  assert.deepEqual(readable(undefined), { timeZone: "UTC" });
  assert.equal(readable(GOOD).opensOn, GOOD.opensOn);
});
