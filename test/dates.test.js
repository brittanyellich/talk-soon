import assert from "node:assert/strict";
import test from "node:test";
import { addMonths, dateProblem, isDate, localTime, momentOf, nudgeAt, opensAt } from "../src/shared/dates.js";

const iso = (ms) => new Date(ms).toISOString();

test("month ends use the last day of the month", () => {
  assert.equal(addMonths("2026-08-31", 6), "2027-02-28");
  assert.equal(addMonths("2027-08-31", 6), "2028-02-29");
  assert.equal(addMonths("2028-02-29", 12), "2029-02-28");
  assert.equal(addMonths("2028-02-29", 60), "2033-02-28");
  assert.equal(addMonths("2026-12-31", 3), "2027-03-31");
  assert.equal(addMonths("2026-11-30", 3), "2027-02-28");
});

test("opening and nudge times follow the time zone", () => {
  const la = { opensOn: "2027-07-01", timeZone: "America/Los_Angeles" };
  assert.equal(iso(opensAt(la)), "2027-07-01T07:00:00.000Z");
  assert.equal(iso(nudgeAt(la)), "2027-07-01T16:00:00.000Z");
  const winter = { ...la, opensOn: "2027-01-01" };
  assert.equal(iso(opensAt(winter)), "2027-01-01T08:00:00.000Z");
  assert.equal(iso(opensAt({ opensOn: "2027-01-01", timeZone: "Pacific/Kiritimati" })), "2026-12-31T10:00:00.000Z");
  assert.equal(iso(opensAt({ opensOn: "2027-01-01", timeZone: "Asia/Kathmandu" })), "2026-12-31T18:15:00.000Z");
});

test("a day whose midnight is skipped opens at its first minute", () => {
  // Clocks in Beirut went from 00:00 to 01:00 on this day.
  const at = momentOf("2022-03-27", "00:00", "Asia/Beirut");
  assert.equal(localTime(at, "Asia/Beirut"), "2022-03-27T01:00");
  assert.ok(localTime(at - 60000, "Asia/Beirut") < "2022-03-27");
});

test("a date missing from the calendar opens on the next one", () => {
  const at = momentOf("2011-12-30", "00:00", "Pacific/Apia");
  assert.equal(localTime(at, "Pacific/Apia"), "2011-12-31T00:00");
});

test("bad dates are refused", () => {
  const now = Date.parse("2026-12-31T20:00:00Z");
  const zone = "America/Los_Angeles";
  assert.ok(!isDate("2027-02-30"));
  assert.ok(dateProblem("2026-12-31", zone, now));
  assert.ok(dateProblem("2020-01-01", zone, now));
  assert.ok(dateProblem("2127-01-01", zone, now));
  assert.ok(dateProblem("2027-01-01", "Mars/Base", now));
  assert.ok(dateProblem("", zone, now));
  assert.equal(dateProblem("2027-01-01", zone, now), null);
  // Already January 1 in Auckland, so that's today there.
  assert.ok(dateProblem("2027-01-01", "Pacific/Auckland", now));
});
