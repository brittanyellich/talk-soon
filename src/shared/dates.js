// Dates are calendar dates ("YYYY-MM-DD") in a named time zone. The exact
// moment is always worked out from those, never stored in a record.
const pad = (n, size = 2) => String(n).padStart(size, "0");

export const PRESETS = [
  { id: "3m", label: "3 months", months: 3 },
  { id: "6m", label: "6 months", months: 6 },
  { id: "1y", label: "1 year", months: 12 },
  { id: "5y", label: "5 years", months: 60 },
];
export const NUDGE_TIME = "09:00";
export const MAX_YEARS = 100;

export function isDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const at = new Date(value + "T00:00:00Z");
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value;
}

export function isTimeZone(value) {
  if (typeof value !== "string" || !value || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

// Uses the last day of the month when the day doesn't exist.
export function addMonths(date, months) {
  const [year, month, day] = date.split("-").map(Number);
  const index = year * 12 + (month - 1) + months;
  const y = Math.floor(index / 12);
  const m = index % 12;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return `${pad(y, 4)}-${pad(m + 1)}-${pad(Math.min(day, last))}`;
}

export function addDays(date, days) {
  const at = new Date(date + "T00:00:00Z");
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

const formatters = new Map();
export function localTime(ms, timeZone) {
  if (!formatters.has(timeZone))
    formatters.set(
      timeZone,
      new Intl.DateTimeFormat("en-US", {
        timeZone,
        calendar: "gregory",
        numberingSystem: "latn",
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }),
    );
  const p = {};
  for (const { type, value } of formatters.get(timeZone).formatToParts(ms))
    p[type] = value;
  return `${pad(p.year, 4)}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
export const localDate = (ms, timeZone) => localTime(ms, timeZone).slice(0, 10);

// The first minute at or after this local time. A search, not arithmetic, so
// it copes with clock changes and with days that don't start at midnight.
export function momentOf(date, time, timeZone) {
  const target = `${date}T${time}`;
  const middle = Date.parse(target + ":00Z") / 60000;
  let low = middle - 36 * 60;
  let high = middle + 36 * 60;
  while (low < high) {
    const at = Math.floor((low + high) / 2);
    if (localTime(at * 60000, timeZone) >= target) high = at;
    else low = at + 1;
  }
  return low * 60000;
}
export const opensAt = ({ opensOn, timeZone }) =>
  momentOf(opensOn, "00:00", timeZone);
export const nudgeAt = ({ opensOn, timeZone }) =>
  momentOf(opensOn, NUDGE_TIME, timeZone);

// For a letter that already arrived. Returns a message, or null if it's fine.
export function pastDateProblem({ deliveredOn, writtenOn, timeZone, now }) {
  if (!isTimeZone(timeZone)) return "That time zone isn't recognized.";
  if (!isDate(deliveredOn)) return "Enter the full date it was delivered.";
  if (deliveredOn > localDate(now, timeZone))
    return "The delivered date can't be in the future.";
  if (deliveredOn < "1900-01-01") return "Check the year it was delivered.";
  if (!writtenOn) return null;
  if (!isDate(writtenOn) || writtenOn < "1900-01-01") return "Check the date it was written.";
  if (writtenOn > deliveredOn) return "It can't be written after it was delivered.";
  return null;
}

// Returns a message for the person, or null if the date is fine.
export function dateProblem(opensOn, timeZone, now) {
  if (!isTimeZone(timeZone)) return "That time zone isn't recognized.";
  if (!isDate(opensOn)) return "Pick a full date.";
  const today = localDate(now, timeZone);
  if (opensOn <= today) return "Pick a day after today.";
  if (opensOn > addMonths(today, MAX_YEARS * 12))
    return `Pick a day within ${MAX_YEARS} years.`;
  return null;
}
