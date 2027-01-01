import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { checkHealth } from "../src/health.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const now = Date.parse("2027-02-01T12:00:00Z");
const fine = { now, office: 40, ledger: 40, alarm: now + HOUR, tidied: now - HOUR, oldestWaiting: null, restoring: false };
const ok = (changes) => assert.deepEqual(checkHealth({ ...fine, ...changes }), { status: 200, text: "OK", reasons: [] });
const late = (changes, ...reasons) =>
  assert.deepEqual(checkHealth({ ...fine, ...changes }), { status: 503, text: "running late", reasons });

test("it's OK when everything is on time", () => ok({}));

test("the office and the ledger have 5 seconds to answer", () => {
  for (const [key, reason] of [
    ["office", "The office didn't answer within 5 seconds."],
    ["ledger", "The ledger didn't answer within 5 seconds."],
  ]) {
    ok({ [key]: 5 * SECOND });
    for (const took of [5 * SECOND + 1, undefined, null, NaN, -1]) late({ [key]: took }, reason);
  }
});

test("an alarm is set or running, and at most 10 minutes late", () => {
  ok({ alarm: now - 10 * MINUTE });
  late({ alarm: now - 10 * MINUTE - 1 }, "The alarm is more than 10 minutes late.");
  late({ alarm: null }, "No alarm is set.");
});

test("the daily tidy finished in the last 26 hours", () => {
  ok({ tidied: now - 26 * HOUR });
  late({ tidied: now - 26 * HOUR - 1 }, "The daily tidy hasn't finished in the last 26 hours.");
  late({ tidied: null }, "The daily tidy has never finished.");
});

test("no reminder is more than 30 minutes late", () => {
  ok({ oldestWaiting: now + HOUR });
  ok({ oldestWaiting: now - 30 * MINUTE });
  late({ oldestWaiting: now - 30 * MINUTE - 1 }, "A reminder is more than 30 minutes late.");
});

test("while sending is paused, late reminders are fine for a day", () => {
  const DAY = 24 * HOUR;
  const text = "OK, but sending is paused";
  const reason = "A reminder is more than 30 minutes late.";
  const paused = (changes) => assert.deepEqual(checkHealth({ ...fine, ...changes }), { status: 200, text, reasons: [] });
  paused({ paused: now });
  paused({ paused: now - DAY, oldestWaiting: now - DAY });
  paused({ paused: now - 9 * DAY });
  late({ paused: now - DAY - 1, oldestWaiting: now - HOUR }, reason);
  for (const value of [null, undefined, NaN, 0]) late({ paused: value, oldestWaiting: now - HOUR }, reason);
  // Anything else still counts.
  late({ paused: now, alarm: null }, "No alarm is set.");
  late({ paused: now, oldestWaiting: undefined }, "We couldn't check for late reminders.");
});

test("no restore is unfinished", () => late({ restoring: true }, "A restore is unfinished."));

test("Admin sees every reason at once", () => {
  late({ alarm: null, oldestWaiting: now - HOUR, restoring: true },
    "No alarm is set.", "A reminder is more than 30 minutes late.", "A restore is unfinished.");
});

test("anything we couldn't check counts as a problem", () => {
  for (const [key, what] of [
    ["alarm", "the alarm"],
    ["tidied", "the daily tidy"],
    ["oldestWaiting", "for late reminders"],
    ["restoring", "for an unfinished restore"],
  ])
    for (const value of [undefined, NaN, "", "soon", 0]) late({ [key]: value }, `We couldn't check ${what}.`);
  for (const value of [undefined, null, NaN]) late({ now: value }, "We couldn't check the time.");
  assert.equal(checkHealth({}).status, 503);
});

test("if the office doesn't answer, that's the only reason given for what's missing", () => {
  assert.deepEqual(checkHealth({ now, ledger: 40 }).reasons, ["The office didn't answer within 5 seconds."]);
  // What we do know is still there.
  assert.deepEqual(checkHealth({ now, ledger: 40, restoring: true }).reasons,
    ["The office didn't answer within 5 seconds.", "A restore is unfinished."]);
});

test("health.js doesn't need Node", async () => {
  const code = await readFile(new URL("../src/health.js", import.meta.url), "utf8");
  assert.ok(!/^\s*import\b|require\(|\bprocess\.|\bBuffer\b/m.test(code));
});
