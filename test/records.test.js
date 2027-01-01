import assert from "node:assert/strict";
import test from "node:test";
import { createFakeHost } from "../src/fake-host.js";
import { PEOPLE } from "../src/people.js";
import { createLetters } from "../src/shared/letters.js";
import { lexicons } from "../src/shared/lexicons.js";

const NOW = Date.parse("2026-12-31T20:00:00Z");
const DAY = 86400_000;
const zone = "America/Los_Angeles";
const did = PEOPLE[0].did;
const SPACE = `at:space/${did}/at.talksoon.space/self`;
const find = (id) => lexicons.find((l) => l.id === id).defs.main;

// Saved letters depend on this. Changing or removing
// anything here would break letters people already have. A new optional field is
// safe, but add it here too, so it's never added by accident.
const day = { type: "string", minLength: 10, maxLength: 10 };
const time = { type: "string", format: "datetime" };
const FORMAT = {
  "at.talksoon.envelope": {
    required: ["opensOn", "timeZone"],
    properties: {
      writtenAt: time, writtenOn: day, opensOn: day, timeZone: { type: "string", maxLength: 64 },
      openedAt: time, importedAt: time,
    },
  },
  "at.talksoon.letter": { required: ["text"], properties: { text: { type: "string", maxLength: 100_000 } } },
};

test("the format of saved letters hasn't changed", () => {
  assert.deepEqual(lexicons.map((l) => l.id), ["at.talksoon.space", ...Object.keys(FORMAT)]);
  const { type, key, collections } = find("at.talksoon.space");
  assert.deepEqual({ type, key, collections }, { type: "space", key: "literal:self", collections: Object.keys(FORMAT) });
  for (const [id, { required, properties }] of Object.entries(FORMAT)) {
    const { type, key, record } = find(id);
    assert.deepEqual([type, key, record.type], ["record", "any", "object"]);
    assert.deepEqual(record.required, required);
    const plain = Object.fromEntries(Object.entries(record.properties).map(([name, { description, ...rest }]) => [name, rest]));
    assert.deepEqual(plain, properties);
  }
});

const problems = (id, value) => {
  const { required, properties } = find(id).record;
  const out = required.filter((name) => !Object.hasOwn(value, name));
  if (value.$type !== id) out.push("$type");
  for (const [name, saved] of Object.entries(value)) {
    if (name === "$type") continue;
    const rule = properties[name];
    const length = typeof saved === "string" ? new TextEncoder().encode(saved).length : -1;
    if (!rule || length < (rule.minLength ?? 0) || length > (rule.maxLength ?? Infinity) ||
        (rule.format === "datetime" && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(saved))) out.push(name);
  }
  return out;
};

const setup = () => {
  const host = createFakeHost({ people: PEOPLE });
  const call = async (_, name, input) => host.call(did, name, input);
  const saved = () => host.call(did, "com.atproto.space.listRecords", { space: SPACE, limit: 100 }).records;
  return { call, saved, letters: createLetters({ did, call }) };
};

test("every record the app saves fits the format", async () => {
  const { letters, saved } = setup();
  const input = { text: "Made-up words.", opensOn: "2027-06-30", timeZone: zone, now: NOW };
  const check = (count) => {
    const records = saved();
    assert.equal(records.length, count);
    for (const { collection, rkey, value } of records) {
      assert.deepEqual(problems(collection, value), [], `${collection}/${rkey}`);
      assert.ok(records.some((r) => r.rkey === rkey && r.collection !== collection), "both records have the same key");
    }
  };
  const { key } = await letters.seal(input);
  await letters.seal({ ...input, text: "é".repeat(50_000) });
  await letters.sealOnce({ ...input, id: "made-up-id" });
  await letters.sealTest({ text: "Made-up test.", arrivesAt: NOW + DAY, timeZone: zone, now: NOW });
  await letters.addPast({ text: "Made-up past.", deliveredOn: "2020-01-02", writtenOn: "2019-01-02", timeZone: zone, now: NOW });
  await letters.addPast({ text: "Made-up past.", deliveredOn: "2020-01-02", timeZone: zone, now: NOW });
  check(12);
  await letters.changeDate(key, { opensOn: "2028-01-01", timeZone: "Asia/Tokyo", now: NOW });
  await letters.open(key, { now: NOW, early: true });
  check(12);
});

test("fields another app added are kept when a letter's date changes and when it's opened", async () => {
  const { call, letters, saved } = setup();
  const { key } = await letters.seal({ text: "Made-up words.", opensOn: "2027-06-30", timeZone: zone, now: NOW });
  const envelope = () => saved().find((r) => r.collection === "at.talksoon.envelope").value;
  await call("POST", "com.atproto.space.applyWrites", { space: SPACE, repo: did, writes: [{
    $type: "com.atproto.space.applyWrites#update", collection: "at.talksoon.envelope", rkey: key,
    value: { ...envelope(), madeUp: { kept: true } },
  }] });
  await letters.changeDate(key, { opensOn: "2028-01-01", timeZone: zone, now: NOW });
  assert.deepEqual([envelope().opensOn, envelope().madeUp], ["2028-01-01", { kept: true }]);
  await letters.open(key, { now: NOW, early: true });
  assert.ok(envelope().openedAt);
  assert.deepEqual(envelope().madeUp, { kept: true });
});
